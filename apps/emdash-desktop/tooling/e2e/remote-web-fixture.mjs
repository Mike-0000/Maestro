// A real loopback path: Chromium → fault injector → the development Maestro host. Both legs
// use the actual WebSocket transport. Never replace WebSocket or synthesize a Wire response.
import { spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { acceptWebSocket, connectWebSocket, WebSocketHandshakeError } from '@emdash/wire/node';
import { build } from 'vite';

// Resolve the same Playwright as the app's browser project, including with isolated pnpm links.
const provider = createRequire(import.meta.resolve('@vitest/browser-playwright'));
const entry = pathToFileURL(provider.resolve('playwright')).href;
// oxlint-disable-next-line emdash/no-dynamic-imports -- Playwright is a peer of the provider.
const { default: playwright } = await import(entry);

export async function launchPwa(t) {
  const cwd = await mkdtemp(join(tmpdir(), 'maestro-pwa-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  // Use the production worker and manifest, without depending on or overwriting out/.
  await build({
    configFile: resolve('remote-web.vite.config.ts'),
    build: { outDir: join(cwd, 'out/remote-web') },
    logLevel: 'error',
  });
  const browser = await playwright.chromium.launch({
    channel: process.env.PLAYWRIGHT_CHANNEL,
    args: ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'],
  });
  t.after(() => browser.close());
  return { cwd, browser };
}

async function startHost(resources, cwd) {
  const child = spawn(
    process.execPath,
    [
      '--conditions=development',
      '--import',
      import.meta.resolve('tsx'),
      resolve('src/remote-web/dev/fake-host.ts'),
    ],
    {
      cwd,
      env: { ...process.env, FAKE_HOST_STATIC: '1', FAKE_HOST_PORT: '0', FAKE_HOST_EMPTY: '0' },
      stdio: ['ignore', 'pipe', 'inherit'],
      windowsHide: true,
    }
  );
  const ready = Promise.withResolvers();
  child.once('error', ready.reject);
  child.once('exit', (code) => ready.reject(new Error(`Development host exited: ${code}`)));
  resources.defer(async () => {
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      const exit = once(child, 'exit');
      child.kill();
      await exit;
    }
  });
  createInterface({ input: child.stdout }).on('line', (line) => {
    const address = /http:\/\/127\.0\.0\.1:\d+/.exec(line);
    if (address) ready.resolve(new URL(address[0]));
  });
  return ready.promise;
}

/** Each direction is FIFO. Rate-limit the JSON payload, including overhead and live updates.
 * A lost segment on TCP stalls everything behind it until retransmission, not just one key.
 * Actual destructive loss is injected separately by cutting the socket before delivery. */
function lane(target, timers, link) {
  let tail = 0;
  let sequence = 0;
  return (message) => {
    if (!link.slow) {
      target.post(message);
      return;
    }
    const now = performance.now();
    const serialization = (Buffer.byteLength(JSON.stringify(message)) * 1000) / 8192;
    const retransmission = ++sequence % 4 === 0 ? 90 : 0;
    tail = Math.max(tail, now + 200) + serialization + retransmission;
    const timer = setTimeout(
      () => {
        timers.delete(timer);
        target.post(message);
      },
      Math.ceil(tail - now)
    );
    timers.add(timer);
  };
}

class Link extends EventEmitter {
  slow = false;
  blocked = false;
  losePromptAck = false;
  sockets = new Set();
  calls = [];

  cut() {
    for (const disconnect of this.sockets) disconnect();
  }

  async upgrade(host, req, socket, head) {
    if (this.blocked) {
      socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
      this.emit('refused');
      return;
    }
    let upstream;
    try {
      upstream = await connectWebSocket({
        url: new URL('/wire', host).href,
        headers: { cookie: req.headers.cookie, origin: req.headers.origin },
      });
    } catch (error) {
      if (!(error instanceof WebSocketHandshakeError)) throw error;
      socket.end(`HTTP/1.1 ${error.statusCode} Rejected\r\nConnection: close\r\n\r\n`);
      return;
    }
    const browser = acceptWebSocket(req, socket, head);
    const timers = new Set();
    const disconnect = () => {
      if (!this.sockets.delete(disconnect)) return;
      for (const timer of timers) clearTimeout(timer);
      socket.destroy();
      browser.close();
      upstream.close();
    };
    this.sockets.add(disconnect);
    browser.onDisconnect(disconnect);
    upstream.onDisconnect(disconnect);
    const up = lane(upstream, timers, this);
    const down = lane(browser, timers, this);
    let promptId;
    browser.onMessage((message) => {
      if (message.kind === 'call') {
        this.calls.push(message);
        if (message.path === 'remote.submitPrompt') promptId = message.id;
      }
      up(message);
    });
    upstream.onMessage((message) => {
      if (this.losePromptAck && message.kind === 'result' && message.id === promptId) {
        this.losePromptAck = false;
        disconnect();
        this.emit('lostAck', message);
        return;
      }
      down(message);
    });
  }
}

export async function pairedBrowser(t, { browser, cwd }, device = {}) {
  // Shut the browser and proxy down before their upstream host, even on a failed assertion.
  const resources = new AsyncDisposableStack();
  t.after(() => resources.disposeAsync());
  const host = await startHost(resources, cwd);
  const link = new Link();
  const server = createServer((req, res) => {
    const options = { method: req.method, path: req.url, headers: req.headers };
    const upstream = request(host, options, (reply) => {
      res.writeHead(reply.statusCode, reply.headers);
      reply.pipe(res);
    });
    upstream.on('error', (error) => res.destroy(error));
    req.pipe(upstream);
  });
  server.on('upgrade', (req, socket, head) => link.upgrade(host, req, socket, head));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  resources.use(server);
  const baseURL = `http://127.0.0.1:${server.address().port}`;
  const context = await browser.newContext({ baseURL, reducedMotion: 'reduce', ...device });
  const errors = [];
  context.on('weberror', (event) => errors.push(event.error()));
  resources.defer(async () => {
    await context.close();
    link.cut();
    if (errors.length) throw new AggregateError(errors, 'PWA raised an uncaught error');
  });
  context.setDefaultTimeout(10_000);
  const page = await context.newPage();
  await page.goto('/');
  await page.getByLabel(/Pairing code/).fill('ABCD-EFGH');
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
  await page.getByRole('link', { name: /Bump Terraform providers/ }).click();
  const terminal = page.locator('.xterm-rows');
  await terminal.filter({ hasText: 'history 40' }).waitFor();
  // Stop the scripted task, leaving a running terminal at an idle, echoing prompt.
  await page.getByRole('button', { name: 'Control C, interrupt' }).click();
  const lines = page.locator('.xterm-rows > div');
  await lines.filter({ hasText: /^>\s*$/ }).waitFor();
  const agent = page.getByRole('region', { name: 'Bump Terraform providers' });
  await agent.getByText('Idle').waitFor();
  return { context, page, host, link };
}
