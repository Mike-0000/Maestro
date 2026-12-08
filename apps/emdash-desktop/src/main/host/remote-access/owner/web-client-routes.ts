import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname } from 'node:path';
import type { Duplex } from 'node:stream';
import type { Logger } from '@emdash/shared/logger';
import { acceptWebSocketPipe, isWebSocketUpgrade } from '@emdash/wire/node';
import type { WireTransport } from '@emdash/wire/rpc';
import type { BuildIdentity } from '@core/features/client-mode/api/build-identity';
import { structuredMessageTransport } from '@core/features/web-client/api/structured-transport';
import {
  WEB_CLIENT_COOKIE,
  WEB_CLIENT_PATHS,
  webClientPairRequestSchema,
  type WebClientRefusal,
  type WebClientStatus,
} from '@core/features/web-client/api/web-client-paths';
import type { RemoteDevice, RemoteDeviceStore, RemoteOwnerAccessSettings } from '../device-store';
import {
  CONTENT_TYPES,
  readJsonBody,
  resolveStaticFile,
  sameOrigin,
  sendJson,
  type RemoteAccessRoute,
  type RemoteAccessUpgradeRoute,
} from '../http-server';
import type { PairingCodes } from '../pairing';
import { classifyOwnerRequest, evaluateOwnerPolicy, type OwnerRequestContext } from './owner-auth';
import { rejectUpgrade, type AuthorizedOwnerUpgrade } from './owner-upgrade';

// The web client: the host's own desktop UI, served to a browser that drives this app as a
// full-access (owner) client, the way a client-mode Maestro does. It answers nothing (404) unless
// owner access and its `webClients` setting are both on.
//
// The owner tier refuses every request that carries an `Origin`, because a page must never reach
// it through a credential the browser attaches on its own. This tier is the deliberate exception,
// with the same network rule plus what makes a cookie safe to accept:
//
// - The credential is an owner device's, set by `POST /api/owner/web/pair` (an owner-only pairing
//   code) as an HttpOnly, `SameSite=Strict` cookie: the page never sees it.
// - Every state-changing request and the WebSocket upgrade must carry an `Origin` naming the host
//   the request was addressed to, so another site cannot ride the cookie.
// - The network rule (`tailscaleOnly`, `allowedLogins`) applies exactly as for an owner client.
//
// A connection is handed to the same owner sessions as a Maestro client's, tagged as a browser.
// Any number of owners may be attached at once (desktop clients and browser tabs, two tabs of one
// browser included) alongside the host's own window, which is never closed for them. Exactly one
// renderer runs the conductor, chosen by the viewers domain's brain lease. Revoking the device or
// signing out closes its sockets and drops its viewers.

export type WebClientRoutesOptions = {
  store: RemoteDeviceStore;
  /** The owner-only code book shared with Maestro clients. */
  pairing: PairingCodes;
  settings(): RemoteOwnerAccessSettings;
  hostInfo(): { hostId: string; hostName: string };
  hostBuild(): Promise<BuildIdentity>;
  /** Built desktop renderer (`out/renderer`). */
  rendererRoot: string;
  /** Built web client boot bundle (`out/web-client`). */
  bootRoot: string;
  onPaired(device: RemoteDevice): void;
  /** Hands an authorized connection to the owner sessions. */
  onConnection(upgrade: AuthorizedOwnerUpgrade, transport: WireTransport): void;
  /** A device signed out from its browser. */
  onSignedOut(deviceId: string): void;
  logger: Logger;
};

export type WebClientRoutes = {
  readonly route: RemoteAccessRoute;
  readonly upgradeRoute: RemoteAccessUpgradeRoute;
  /** Live web links. */
  connectionCount(): number;
  /** Closes every web link (web clients were turned off). */
  closeAll(): void;
};

const COOKIE_MAX_AGE_SECONDS = 365 * 24 * 60 * 60;
const BOOT_SCRIPT = `${WEB_CLIENT_PATHS.boot}web-boot.js`;
const WEB_CLIENT_MANIFEST = `${WEB_CLIENT_PATHS.app}manifest.webmanifest`;

/**
 * The installed-app manifest for the full UI. Its id and scope are `/app/`, apart from the remote
 * web app's `/`, so a browser installs the two as separate apps. Icons are the remote web app's.
 */
export const WEB_CLIENT_APP_MANIFEST = {
  name: 'Maestro',
  short_name: 'Maestro',
  description: 'The full Maestro app, connected to your computer.',
  id: WEB_CLIENT_PATHS.app,
  start_url: WEB_CLIENT_PATHS.app,
  scope: WEB_CLIENT_PATHS.app,
  display: 'standalone',
  orientation: 'any',
  background_color: '#0d1316',
  theme_color: '#0d1316',
  categories: ['developer', 'productivity'],
  icons: [
    { src: '/icons/icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' },
    { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
    { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
    {
      src: '/icons/icon-maskable-192.png',
      sizes: '192x192',
      type: 'image/png',
      purpose: 'maskable',
    },
    {
      src: '/icons/icon-maskable-512.png',
      sizes: '512x512',
      type: 'image/png',
      purpose: 'maskable',
    },
  ],
} as const;

export function createWebClientRoutes(options: WebClientRoutesOptions): WebClientRoutes {
  const links = new Set<WireTransport>();
  const enabled = (): boolean => {
    const settings = options.settings();
    return settings.enabled && settings.webClients;
  };

  /** Whether the network rule admits the request; `null` when it does. */
  const networkRefusal = (
    request: IncomingMessage
  ):
    | { refusal: WebClientRefusal; context: null }
    | { refusal: null; context: OwnerRequestContext } => {
    const context = classifyOwnerRequest(request);
    // DNS rebinding: a page on another site whose name now resolves to 127.0.0.1 sends a matching
    // Origin and Host. A direct loopback connection must therefore be addressed to a loopback name.
    // (Through `tailscale serve` the name is the host's own: TLS would fail for any other.)
    if (context.via === 'loopback' && !isLoopbackHostHeader(request.headers.host)) {
      return { refusal: 'cross-origin', context: null };
    }
    const refused = evaluateOwnerPolicy(context, options.settings());
    if (!refused) return { refusal: null, context };
    return { refusal: refused === 'origin-forbidden' ? 'cross-origin' : refused, context: null };
  };

  const authenticate = (request: IncomingMessage): RemoteDevice | undefined => {
    const device = options.store.authenticate(readCookie(request, WEB_CLIENT_COOKIE));
    return device?.kind === 'owner' ? device : undefined;
  };

  const route: RemoteAccessRoute = async (request, response, url) => {
    const path = url.pathname;
    const isApi =
      path === WEB_CLIENT_PATHS.status ||
      path === WEB_CLIENT_PATHS.pair ||
      path === WEB_CLIENT_PATHS.signout;
    const isApp = path === '/app' || path.startsWith(WEB_CLIENT_PATHS.app);
    if (!isApi && !isApp) return false;
    if (path === WEB_CLIENT_PATHS.status && request.method === 'GET') {
      // Answered even while off, so the page can say why it cannot connect.
      sendJson(response, 200, await status(request));
      return true;
    }
    if (!enabled()) {
      // A page load says the feature is off instead of falling through to the remote web app's
      // own page, which would look like the full UI had not changed. Everything else stays absent.
      if (!isApp || (request.method !== 'GET' && request.method !== 'HEAD')) return false;
      sendTurnedOffPage(request, response);
      return true;
    }
    if (isApp) {
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        sendJson(response, 405, { error: 'method-not-allowed' });
        return true;
      }
      await serveApp(path, request, response);
      return true;
    }
    if (request.method !== 'POST') {
      sendJson(response, 405, { error: 'method-not-allowed' });
      return true;
    }
    if (!sameOrigin(request)) {
      sendJson(response, 403, { error: 'cross-origin' });
      return true;
    }
    if (path === WEB_CLIENT_PATHS.pair) await handlePair(request, response);
    else await handleSignOut(request, response);
    return true;
  };

  async function status(request: IncomingMessage): Promise<WebClientStatus> {
    const info = options.hostInfo();
    const network = networkRefusal(request);
    const refusal: WebClientRefusal | null = !enabled() ? 'disabled' : network.refusal;
    const device = refusal ? undefined : authenticate(request);
    return {
      hostId: info.hostId,
      hostName: info.hostName,
      refusal,
      paired: device !== undefined,
      device: device ? { id: device.id, name: device.name } : null,
      build: device ? await options.hostBuild() : null,
    };
  }

  async function handlePair(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const network = networkRefusal(request);
    if (network.refusal) {
      options.logger.warn('Web client pairing refused', { reason: network.refusal });
      sendJson(response, 403, { error: network.refusal });
      return;
    }
    const body = webClientPairRequestSchema.safeParse(await readJsonBody(request));
    if (!body.success) {
      sendJson(response, 400, { error: 'invalid-request' });
      return;
    }
    const attempt = options.pairing.redeem(body.data.code);
    if (attempt === 'rate-limited') {
      options.logger.warn('Web client pairing rate limited');
      sendJson(response, 429, { error: 'rate-limited' });
      return;
    }
    if (attempt === 'invalid') {
      options.logger.warn('Web client pairing code rejected', { via: network.context.via });
      sendJson(response, 401, { error: 'invalid-code' });
      return;
    }
    const { device, credential } = await options.store.addDevice({
      name: body.data.deviceName,
      kind: 'owner',
    });
    options.logger.info('Web client paired', {
      deviceId: device.id,
      deviceName: device.name,
      via: network.context.via,
      login: network.context.login,
    });
    options.onPaired(device);
    const info = options.hostInfo();
    response.setHeader('Set-Cookie', webClientCookie(credential, request));
    sendJson(response, 200, { deviceId: device.id, hostId: info.hostId, hostName: info.hostName });
  }

  async function handleSignOut(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const device = authenticate(request);
    if (device) {
      await options.store.removeDevice(device.id);
      options.onSignedOut(device.id);
      options.logger.info('Web client signed out', { deviceId: device.id });
    }
    response.setHeader('Set-Cookie', webClientCookie('', request, 0));
    response.statusCode = 204;
    response.setHeader('Cache-Control', 'no-store');
    response.end();
  }

  async function serveApp(
    path: string,
    request: IncomingMessage,
    response: ServerResponse
  ): Promise<void> {
    if (path === '/app') {
      response.statusCode = 308;
      response.setHeader('Location', WEB_CLIENT_PATHS.app);
      response.end();
      return;
    }
    if (path === WEB_CLIENT_MANIFEST) {
      response.statusCode = 200;
      response.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
      response.setHeader('Cache-Control', 'no-cache');
      response.setHeader('X-Content-Type-Options', 'nosniff');
      response.end(request.method === 'HEAD' ? undefined : JSON.stringify(WEB_CLIENT_APP_MANIFEST));
      return;
    }
    const isBoot = path.startsWith(WEB_CLIENT_PATHS.boot);
    const root = isBoot ? options.bootRoot : options.rendererRoot;
    const relative = path.slice((isBoot ? WEB_CLIENT_PATHS.boot : WEB_CLIENT_PATHS.app).length);
    const resolved = await resolveStaticFile(root, `/${relative}`);
    if (resolved.kind !== 'file') {
      response.statusCode = resolved.kind === 'missing' ? 404 : 503;
      response.setHeader('Content-Type', 'text/plain; charset=utf-8');
      response.end(
        resolved.kind === 'missing' ? 'Not found' : 'The Maestro web client is not in this build.'
      );
      return;
    }
    const shell = !isBoot && resolved.path.endsWith('index.html') && extname(relative) === '';
    let body: Buffer = await readFile(resolved.path);
    let csp: string;
    if (shell || (!isBoot && relative === 'index.html')) {
      const page = injectWebClientBoot(body.toString('utf8'));
      body = Buffer.from(page, 'utf8');
      csp = appContentSecurityPolicy(inlineScriptHashes(page));
    } else {
      csp = appContentSecurityPolicy([]);
    }
    const hashed = !isBoot && relative.startsWith('assets/');
    response.statusCode = 200;
    response.setHeader(
      'Content-Type',
      CONTENT_TYPES[extname(resolved.path).toLowerCase()] ?? 'application/octet-stream'
    );
    response.setHeader(
      'Cache-Control',
      hashed ? 'public, max-age=31536000, immutable' : 'no-cache'
    );
    response.setHeader('Content-Security-Policy', csp);
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('X-Frame-Options', 'DENY');
    response.end(request.method === 'HEAD' ? undefined : body);
  }

  const upgradeRoute: RemoteAccessUpgradeRoute = (request, socket, head, url) => {
    if (url.pathname !== WEB_CLIENT_PATHS.wire) return false;
    if (!enabled()) return false;
    const upgrade = authorizeUpgrade(request, socket);
    if (!upgrade) return true;
    const transport = structuredMessageTransport(acceptWebSocketPipe(request, socket, head));
    links.add(transport);
    transport.onDisconnect(() => links.delete(transport));
    options.onConnection(upgrade, transport);
    return true;
  };

  function authorizeUpgrade(
    request: IncomingMessage,
    socket: Duplex
  ): AuthorizedOwnerUpgrade | undefined {
    if (!isWebSocketUpgrade(request)) {
      rejectUpgrade(socket, 400, 'Bad Request');
      return undefined;
    }
    if (!sameOrigin(request)) {
      options.logger.warn('Web client connection refused', { reason: 'cross-origin' });
      rejectUpgrade(socket, 403, 'Forbidden');
      return undefined;
    }
    const network = networkRefusal(request);
    if (network.refusal) {
      options.logger.warn('Web client connection refused', { reason: network.refusal });
      rejectUpgrade(socket, 403, 'Forbidden');
      return undefined;
    }
    const device = authenticate(request);
    if (!device) {
      options.logger.warn('Web client connection refused: unknown credential', {
        via: network.context.via,
      });
      rejectUpgrade(socket, 401, 'Unauthorized');
      return undefined;
    }
    return { device, context: network.context };
  }

  return {
    route,
    upgradeRoute,
    connectionCount: () => links.size,
    closeAll() {
      for (const link of [...links]) {
        try {
          link.close?.();
        } catch {
          // Already closed.
        }
      }
      links.clear();
    },
  };
}

/**
 * The renderer's page with the web client's boot script ahead of the renderer's own module, so
 * the page has its Electron stand-in before any renderer code runs, plus the tags a tablet needs
 * to open it as a full-screen app.
 */
export function injectWebClientBoot(page: string): string {
  const boot = `<script type="module" crossorigin src="${BOOT_SCRIPT}"></script>`;
  const meta = [
    '<meta name="apple-mobile-web-app-capable" content="yes" />',
    '<meta name="mobile-web-app-capable" content="yes" />',
    '<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />',
    '<meta name="apple-mobile-web-app-title" content="Maestro" />',
    // The remote web app's icons, served by the same listener at its root.
    '<link rel="icon" type="image/svg+xml" href="/icons/icon.svg" />',
    '<link rel="apple-touch-icon" href="/icons/apple-touch-icon.png" />',
    // Its own manifest, so installing it as an app installs this page and not the remote web app.
    `<link rel="manifest" href="${WEB_CLIENT_MANIFEST}" />`,
  ].join('');
  const firstModule = page.search(/<script\b[^>]*type="module"/i);
  const withBoot =
    firstModule === -1
      ? page.replace(/<\/head>/i, `${boot}</head>`)
      : `${page.slice(0, firstModule)}${boot}${page.slice(firstModule)}`;
  return withBoot
    .replace(/<head>/i, `<head>${meta}`)
    .replace(
      /<meta name="viewport" content="([^"]*)"/i,
      (_match, content: string) =>
        `<meta name="viewport" content="${content.includes('viewport-fit') ? content : `${content}, viewport-fit=cover`}"`
    );
}

/** `'sha256-…'` sources for every inline script, so the page's own boot snippets may run. */
export function inlineScriptHashes(page: string): string[] {
  const hashes: string[] = [];
  for (const match of page.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)) {
    const source = match[1] ?? '';
    if (!source.trim()) continue;
    hashes.push(`'sha256-${createHash('sha256').update(source, 'utf8').digest('base64')}'`);
  }
  return hashes;
}

/**
 * The desktop renderer needs what the remote web app does, plus WebAssembly and media. `blob:` in
 * script-src is for the voice recorders' AudioWorklets, which the renderer builds as blob modules
 * (`mic-recorder.ts`, `line-audio.ts`); only the page's own scripts can mint a blob URL.
 */
export function appContentSecurityPolicy(scriptHashes: readonly string[]): string {
  return [
    "default-src 'self'",
    ["script-src 'self'", "'wasm-unsafe-eval'", 'blob:', ...scriptHashes].join(' '),
    "connect-src 'self' ws: wss: data: blob:",
    "img-src 'self' data: blob: https:",
    "media-src 'self' data: blob:",
    "style-src 'self' 'unsafe-inline'",
    "font-src 'self' data:",
    "worker-src 'self' blob:",
    "frame-src 'self' blob: data:",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'none'",
  ].join('; ');
}

/** `Host` names this computer's loopback: `localhost`, `127.x.x.x` or `[::1]`, with any port. */
export function isLoopbackHostHeader(host: string | undefined): boolean {
  if (!host) return false;
  let hostname: string;
  try {
    hostname = new URL(`http://${host}`).hostname.toLowerCase();
  } catch {
    return false;
  }
  if (hostname === 'localhost' || hostname.endsWith('.localhost')) return true;
  if (hostname === '[::1]') return true;
  return /^127(\.\d{1,3}){3}$/u.test(hostname);
}

/** The page `/app/` shows while owner access or its browser setting is off. Static, no script. */
export const TURNED_OFF_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Maestro: turned off on this host</title>
<link rel="icon" type="image/svg+xml" href="/icons/icon.svg" />
<style>
  :root { color-scheme: light dark; font-family: system-ui, -apple-system, "Segoe UI", sans-serif; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px;
    box-sizing: border-box; background: Canvas; color: CanvasText; }
  main { max-width: 440px; line-height: 1.5; }
  h1 { font-size: 1.25rem; margin: 0 0 12px; }
  p { margin: 0 0 12px; opacity: 0.85; }
  ol { margin: 0 0 16px; padding-left: 20px; }
  a { color: LinkText; }
</style>
</head>
<body>
<main>
  <h1>The full Maestro app is turned off on this host</h1>
  <p>To use it from this browser, on the computer running Maestro:</p>
  <ol>
    <li>Open Settings, then Remote access.</li>
    <li>Turn on full access, then Also allow browsers.</li>
    <li>Issue a full-access pairing code, then reload this page.</li>
  </ol>
  <p><a href="/">Open the Maestro web app instead</a></p>
</main>
</body>
</html>
`;

function sendTurnedOffPage(request: IncomingMessage, response: ServerResponse): void {
  response.statusCode = 503;
  response.setHeader('Content-Type', 'text/html; charset=utf-8');
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader(
    'Content-Security-Policy',
    "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"
  );
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Referrer-Policy', 'no-referrer');
  response.setHeader('X-Frame-Options', 'DENY');
  response.end(request.method === 'HEAD' ? undefined : TURNED_OFF_PAGE);
}

function readCookie(request: IncomingMessage, name: string): string | undefined {
  for (const part of (request.headers.cookie ?? '').split(';')) {
    const separator = part.indexOf('=');
    if (separator > 0 && part.slice(0, separator).trim() === name) {
      try {
        return decodeURIComponent(part.slice(separator + 1).trim());
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

function webClientCookie(
  credential: string,
  request: IncomingMessage,
  maxAgeSeconds = COOKIE_MAX_AGE_SECONDS
): string {
  const attributes = [
    `${WEB_CLIENT_COOKIE}=${encodeURIComponent(credential)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
    `Max-Age=${maxAgeSeconds}`,
  ];
  const forwarded = request.headers['x-forwarded-proto'];
  const protocol = (Array.isArray(forwarded) ? forwarded[0] : forwarded)?.split(',')[0]?.trim();
  if (protocol === 'https') attributes.push('Secure');
  return attributes.join('; ');
}
