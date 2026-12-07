import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connectWebSocketPipe, WebSocketHandshakeError } from '@emdash/wire/node';
import { client, connect, WireError, type Controller } from '@emdash/wire/rpc';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BuildIdentity } from '@core/features/client-mode/api/build-identity';
import { ownerHostWireContract } from '@core/features/client-mode/api/owner-contract';
import { structuredMessageTransport } from '@core/features/web-client/api/structured-transport';
import {
  WEB_CLIENT_COOKIE,
  WEB_CLIENT_PATHS,
  type WebClientStatus,
} from '@core/features/web-client/api/web-client-paths';
import { RemoteDeviceStore } from '../device-store';
import { createRemoteAccessHttpServer, type RemoteAccessHttpServer } from '../http-server';
import { PairingCodes } from '../pairing';
import { createOwnerAccess, type OwnerAccess } from './owner-access';
import {
  appContentSecurityPolicy,
  inlineScriptHashes,
  injectWebClientBoot,
  isLoopbackHostHeader,
  TURNED_OFF_PAGE,
} from './web-client-routes';

const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
const BUILD: BuildIdentity = { version: '2.0.0', commit: 'c0ffee1', dev: false };
const RENDERER_PAGE = [
  '<!doctype html><html><head><meta charset="UTF-8" />',
  '<meta name="viewport" content="width=device-width, initial-scale=1.0" />',
  '<script>window.__theme = 1;</script>',
  '<script type="module" crossorigin src="./assets/index-abc.js"></script>',
  '</head><body><div id="root"></div></body></html>',
].join('');

type Reply = {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
};

describe('web client routes', () => {
  let directory: string;
  let store: RemoteDeviceStore;
  let owner: OwnerAccess;
  let http: RemoteAccessHttpServer;
  let host: string;
  let desktop: Controller;
  let dropDevice: ReturnType<typeof vi.fn<(deviceId: string) => void>>;
  const openLinks: Array<{ close(): void }> = [];

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'maestro-web-client-'));
    const rendererRoot = join(directory, 'renderer');
    const bootRoot = join(directory, 'web-client');
    await mkdir(join(rendererRoot, 'assets'), { recursive: true });
    await mkdir(bootRoot, { recursive: true });
    await writeFile(join(rendererRoot, 'index.html'), RENDERER_PAGE);
    await writeFile(join(rendererRoot, 'assets', 'index-abc.js'), 'console.log(1);');
    await writeFile(join(bootRoot, 'web-boot.js'), 'console.log("boot");');
    store = new RemoteDeviceStore(join(directory, 'remote-access.json'));
    await store.load();
    desktop = {
      call: vi.fn(async (path: string) => {
        if (path === 'host.getPlatform') return 'linux';
        if (path === 'projects.echo') return { bytes: new Uint8Array([1, 2]), none: undefined };
        throw new WireError('UNKNOWN_PROCEDURE', path);
      }),
      resolveLive: () => null,
      acquireLive: () => null,
    };
    dropDevice = vi.fn();
    owner = createOwnerAccess({
      store,
      dataDirectory: directory,
      hostInfo: () => ({
        id: store.current().hostId,
        name: 'studio',
        platform: 'linux',
        arch: 'x64',
        homeDir: '/home/me',
      }),
      hostBuild: async () => BUILD,
      skipBuildCheck: false,
      desktopController: desktop,
      notifications: { registerSink: () => () => {}, emitDelivery: vi.fn() },
      createSystemSink: () => ({ id: 'system', deliver: vi.fn() }),
      defaultOpener: vi.fn(async () => {}),
      setExternalOpener: vi.fn(),
      viewers: {
        headless: false,
        viewerOfConnection: () => null,
        activeOwnerViewer: () => null,
        hostWindowViewerId: () => null,
        activeViewerId: () => null,
        connectionClosed: () => {},
        dropDevice,
        dropAllOwners: vi.fn(),
      },
      onChanged: () => {},
      logger: logger as never,
      webClient: { rendererRoot, bootRoot },
    });
    http = createRemoteAccessHttpServer({
      store,
      pairing: new PairingCodes(),
      staticRoot: join(directory, 'remote-web'),
      hostInfo: () => ({ hostId: 'host-1', hostName: 'studio', protocolVersion: '1' }),
      openSession: () => {
        throw new Error('no ordinary sessions in this test');
      },
      onDevicesChanged: () => {},
      routes: owner.routes,
      upgradeRoutes: owner.upgradeRoutes,
      logger: logger as never,
    });
    await new Promise<void>((resolve) => http.server.listen(0, '127.0.0.1', resolve));
    host = `127.0.0.1:${(http.server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    for (const link of openLinks.splice(0)) link.close();
    await owner.dispose();
    await http.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    vi.clearAllMocks();
  });

  const origin = () => `http://${host}`;

  function send(
    method: string,
    path: string,
    options: { headers?: Record<string, string>; body?: unknown } = {}
  ): Promise<Reply> {
    return new Promise((resolve, reject) => {
      const payload = options.body === undefined ? undefined : JSON.stringify(options.body);
      const req = httpRequest(
        `http://${host}${path}`,
        {
          method,
          headers: {
            ...(payload ? { 'Content-Type': 'application/json' } : {}),
            ...options.headers,
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () =>
            resolve({
              status: res.statusCode ?? 0,
              headers: res.headers,
              body: Buffer.concat(chunks).toString('utf8'),
            })
          );
        }
      );
      req.on('error', reject);
      req.end(payload);
    });
  }

  async function enable(patch: { tailscaleOnly?: boolean; webClients?: boolean } = {}) {
    const result = await owner.operations.setOwnerAccess({
      enabled: true,
      webClients: true,
      ...patch,
    });
    expect(result.success).toBe(true);
  }

  async function code(): Promise<string> {
    const issued = await owner.operations.createOwnerPairingCode();
    if (!issued.success) throw new Error('no code');
    return issued.data.code;
  }

  /** Pairs as a page would and returns the `Cookie` header value it would send from then on. */
  async function pairBrowser(headers: Record<string, string> = {}): Promise<string> {
    const reply = await send('POST', WEB_CLIENT_PATHS.pair, {
      headers: { Origin: origin(), ...headers },
      body: { code: await code(), deviceName: 'iPad (Safari, web)' },
    });
    expect(reply.status).toBe(200);
    const setCookie = String(reply.headers['set-cookie']);
    expect(setCookie).toContain(`${WEB_CLIENT_COOKIE}=`);
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Strict');
    // The page never sees the credential.
    expect(reply.body).not.toContain(setCookie.split(';')[0]!.split('=')[1]!);
    return setCookie.split(';')[0]!;
  }

  async function upgradeStatus(headers: Record<string, string>): Promise<number> {
    const error = await connectWebSocketPipe({
      url: `http://${host}${WEB_CLIENT_PATHS.wire}`,
      headers,
    }).then(
      (pipe) => {
        pipe.close();
        return undefined;
      },
      (caught: unknown) => caught
    );
    if (error === undefined) return 101;
    expect(error).toBeInstanceOf(WebSocketHandshakeError);
    return (error as WebSocketHandshakeError).statusCode ?? 0;
  }

  async function openWebLink(cookie: string) {
    const pipe = await connectWebSocketPipe({
      url: `http://${host}${WEB_CLIENT_PATHS.wire}`,
      headers: { Origin: origin(), Cookie: cookie },
    });
    const transport = structuredMessageTransport(pipe);
    openLinks.push({ close: () => transport.close?.() });
    const disconnected = vi.fn();
    transport.onDisconnect(disconnected);
    const connection = connect(transport, { callTimeoutMs: 0 });
    return { api: client(ownerHostWireContract, connection), connection, disconnected };
  }

  it('says it is turned off, and is otherwise absent, while owner access or web clients are off', async () => {
    const expectTurnedOff = async (path: string) => {
      const reply = await send('GET', path);
      expect(reply.status).toBe(503);
      expect(reply.headers['content-type']).toContain('text/html');
      expect(reply.headers['cache-control']).toBe('no-store');
      expect(reply.headers['content-security-policy']).toContain("default-src 'none'");
      expect(reply.body).toBe(TURNED_OFF_PAGE);
      expect(reply.body).not.toContain('<script');
    };
    await expectTurnedOff('/app/');
    await expectTurnedOff('/app');
    await owner.operations.setOwnerAccess({ enabled: true });
    await expectTurnedOff('/app/');
    await expectTurnedOff('/app/assets/index.js');
    // Only page loads get the page; other methods fall through to the listener as before.
    const post = await send('POST', '/app/');
    expect(post.status).not.toBe(503);
    expect(post.body).not.toBe(TURNED_OFF_PAGE);
    const head = await send('HEAD', '/app/');
    expect(head.status).toBe(503);
    expect(head.body).toBe('');
    const status = JSON.parse((await send('GET', WEB_CLIENT_PATHS.status)).body) as WebClientStatus;
    expect(status.refusal).toBe('disabled');
    expect(status.paired).toBe(false);
    const pair = await send('POST', WEB_CLIENT_PATHS.pair, {
      headers: { Origin: origin() },
      body: { code: 'X', deviceName: 'a' },
    });
    expect(pair.status).toBe(404);
    expect(await upgradeStatus({ Origin: origin() })).toBe(404);
  });

  it('serves the desktop renderer with the boot script ahead of it', async () => {
    await enable();
    const redirect = await send('GET', '/app');
    expect(redirect.status).toBe(308);
    expect(redirect.headers.location).toBe('/app/');

    const page = await send('GET', '/app/');
    expect(page.status).toBe(200);
    const boot = page.body.indexOf('/app/web-boot/web-boot.js');
    const renderer = page.body.indexOf('./assets/index-abc.js');
    expect(boot).toBeGreaterThan(-1);
    expect(boot).toBeLessThan(renderer);
    expect(page.body).toContain('viewport-fit=cover');
    const csp = String(page.headers['content-security-policy']);
    expect(csp).toContain(inlineScriptHashes(RENDERER_PAGE)[0]!);
    expect(csp).toContain("'wasm-unsafe-eval'");
    expect(csp).not.toContain("'unsafe-inline' 'self'");
    expect(String(page.headers['cache-control'])).toBe('no-cache');

    const asset = await send('GET', '/app/assets/index-abc.js');
    expect(asset.status).toBe(200);
    expect(String(asset.headers['cache-control'])).toContain('immutable');
    const bootScript = await send('GET', '/app/web-boot/web-boot.js');
    expect(bootScript.status).toBe(200);
    expect(bootScript.body).toContain('boot');
    expect((await send('GET', '/app/assets/missing.js')).status).toBe(404);
    expect((await send('GET', '/app/../remote-access.json')).status).not.toBe(200);

    // Its own installed-app manifest, scoped to /app/ apart from the remote web app's /.
    const manifest = await send('GET', '/app/manifest.webmanifest');
    expect(manifest.status).toBe(200);
    expect(manifest.headers['content-type']).toContain('application/manifest+json');
    const parsed = JSON.parse(manifest.body) as { id: string; start_url: string; scope: string };
    expect(parsed).toMatchObject({ id: '/app/', start_url: '/app/', scope: '/app/' });
  });

  it('pairs only from its own page, with an owner code, into an HttpOnly cookie', async () => {
    await enable();
    const noOrigin = await send('POST', WEB_CLIENT_PATHS.pair, {
      body: { code: await code(), deviceName: 'x' },
    });
    expect(noOrigin.status).toBe(403);
    const foreign = await send('POST', WEB_CLIENT_PATHS.pair, {
      headers: { Origin: 'https://evil.example' },
      body: { code: await code(), deviceName: 'x' },
    });
    expect(foreign.status).toBe(403);
    const wrong = await send('POST', WEB_CLIENT_PATHS.pair, {
      headers: { Origin: origin() },
      body: { code: 'WRONG123', deviceName: 'x' },
    });
    expect(wrong.status).toBe(401);

    const cookie = await pairBrowser();
    const status = JSON.parse(
      (await send('GET', WEB_CLIENT_PATHS.status, { headers: { Cookie: cookie } })).body
    ) as WebClientStatus;
    expect(status).toMatchObject({ refusal: null, paired: true, build: BUILD });
    expect(store.current().ownerDevices).toHaveLength(1);
  });

  it('refuses a loopback request addressed to another name (DNS rebinding)', async () => {
    await enable();
    const port = host.split(':')[1];
    const rebound = await send('POST', WEB_CLIENT_PATHS.pair, {
      headers: { Host: `evil.example:${port}`, Origin: `http://evil.example:${port}` },
      body: { code: await code(), deviceName: 'x' },
    });
    expect(rebound.status).toBe(403);
    expect(
      await upgradeStatus({ Host: `evil.example:${port}`, Origin: `http://evil.example:${port}` })
    ).toBe(403);
  });

  it('applies the owner network rule', async () => {
    await enable({ tailscaleOnly: true });
    const relayed = await send('POST', WEB_CLIENT_PATHS.pair, {
      headers: { Origin: origin(), 'X-Forwarded-For': '203.0.113.7' },
      body: { code: await code(), deviceName: 'x' },
    });
    expect(relayed.status).toBe(403);
    const status = JSON.parse(
      (
        await send('GET', WEB_CLIENT_PATHS.status, {
          headers: { 'X-Forwarded-For': '203.0.113.7' },
        })
      ).body
    ) as WebClientStatus;
    expect(status.refusal).toBe('tailscale-required');
    // Through `tailscale serve` for a tailnet user it is admitted.
    await pairBrowser({
      'Tailscale-User-Login': 'me@example.com',
      'X-Forwarded-For': '100.90.1.2',
      'X-Forwarded-Proto': 'https',
    });
  });

  it('upgrades only a same-origin request with a web credential', async () => {
    await enable();
    const cookie = await pairBrowser();
    expect(await upgradeStatus({ Cookie: cookie })).toBe(403);
    expect(await upgradeStatus({ Origin: 'https://evil.example', Cookie: cookie })).toBe(403);
    expect(await upgradeStatus({ Origin: origin() })).toBe(401);
    expect(
      await upgradeStatus({ Origin: origin(), Cookie: `${WEB_CLIENT_COOKIE}=nope.nope` })
    ).toBe(401);
    expect(await upgradeStatus({ Origin: origin(), Cookie: cookie })).toBe(101);
  });

  it('attaches as the owner and carries structured-clone values', async () => {
    await enable();
    const cookie = await pairBrowser();
    const { api, connection } = await openWebLink(cookie);
    const attached = await api.session.attach({
      build: BUILD,
      clientName: 'iPad (Safari, web)',
      clientPlatform: 'web',
      takeover: false,
    });
    expect(attached.success).toBe(true);
    expect(owner.status().attachedClients).toEqual([
      expect.objectContaining({ clientName: 'iPad (Safari, web)', client: 'web' }),
    ]);
    expect(await api.desktop.host.getPlatform(undefined)).toBe('linux');
    const echoed = (await connection.call('desktop.projects.echo', undefined)) as {
      bytes: Uint8Array;
      none: undefined;
    };
    expect([...echoed.bytes]).toEqual([1, 2]);
    expect(Object.hasOwn(echoed, 'none')).toBe(true);
  });

  it('serves two browsers with their own cookies on two live sockets', async () => {
    await enable();
    const first = await openWebLink(await pairBrowser());
    const second = await openWebLink(await pairBrowser());
    const attach = (clientName: string) => ({
      build: BUILD,
      clientName,
      clientPlatform: 'web',
      takeover: false,
    });
    expect((await first.api.session.attach(attach('iPad'))).success).toBe(true);
    expect((await second.api.session.attach(attach('Laptop'))).success).toBe(true);
    expect(await first.api.desktop.host.getPlatform(undefined)).toBe('linux');
    expect(await second.api.desktop.host.getPlatform(undefined)).toBe('linux');
    expect(first.disconnected).not.toHaveBeenCalled();
    expect(owner.status().attachedClients.map((client) => client.clientName)).toEqual([
      'iPad',
      'Laptop',
    ]);
    expect(new Set(owner.status().attachedClients.map((client) => client.deviceId)).size).toBe(2);
  });

  it('closes web links when browsers are turned off, and on sign-out', async () => {
    await enable();
    const cookie = await pairBrowser();
    const first = await openWebLink(cookie);
    await first.api.session.attach({
      build: BUILD,
      clientName: 'iPad',
      clientPlatform: 'web',
      takeover: false,
    });
    await owner.operations.setOwnerAccess({ webClients: false });
    await vi.waitFor(() => expect(first.disconnected).toHaveBeenCalled());
    // The browser's viewers go at once.
    expect(dropDevice).toHaveBeenCalledTimes(1);
    const browserDevice = dropDevice.mock.calls[0]![0];

    await owner.operations.setOwnerAccess({ webClients: true });
    const second = await openWebLink(cookie);
    const signout = await send('POST', WEB_CLIENT_PATHS.signout, {
      headers: { Origin: origin(), Cookie: cookie },
    });
    expect(signout.status).toBe(204);
    expect(String(signout.headers['set-cookie'])).toContain('Max-Age=0');
    await vi.waitFor(() => expect(second.disconnected).toHaveBeenCalled());
    // Signing out drops the device's viewers too.
    expect(dropDevice).toHaveBeenLastCalledWith(browserDevice);
    expect(store.current().ownerDevices).toHaveLength(0);
    expect(await upgradeStatus({ Origin: origin(), Cookie: cookie })).toBe(401);
  });
});

describe('isLoopbackHostHeader', () => {
  it('accepts loopback names only', () => {
    expect(isLoopbackHostHeader('127.0.0.1:7462')).toBe(true);
    expect(isLoopbackHostHeader('localhost:7462')).toBe(true);
    expect(isLoopbackHostHeader('[::1]:7462')).toBe(true);
    expect(isLoopbackHostHeader('evil.example:7462')).toBe(false);
    expect(isLoopbackHostHeader('127.0.0.1.evil.example')).toBe(false);
    expect(isLoopbackHostHeader(undefined)).toBe(false);
  });
});

describe('injectWebClientBoot', () => {
  it('puts the boot module before the first module script and adds tablet tags', () => {
    const page = injectWebClientBoot(RENDERER_PAGE);
    expect(page.indexOf('web-boot.js')).toBeLessThan(page.indexOf('index-abc.js'));
    expect(page).toContain('apple-mobile-web-app-capable');
    expect(page).toContain('width=device-width, initial-scale=1.0, viewport-fit=cover');
    expect(page).toContain('<link rel="manifest" href="/app/manifest.webmanifest" />');
  });

  it('builds a policy without inline script beyond the listed hashes', () => {
    const csp = appContentSecurityPolicy(["'sha256-abc'"]);
    // blob: is for the voice recorders' AudioWorklet modules.
    expect(csp).toMatch(/script-src 'self' 'wasm-unsafe-eval' blob: 'sha256-abc'(;|$)/);
    expect(csp).toContain("frame-ancestors 'none'");
  });
});
