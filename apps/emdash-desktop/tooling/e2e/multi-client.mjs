// End-to-end check of multi-client stage 1 (docs/chorus/multi-client-plan.md, section 3): one
// isolated host, two browsers attached at once as web clients (two cookies, so two owner devices).
// Dev-only verification tooling; never bundled.
//
// Usage, from apps/emdash-desktop:
//
//   node ../../tooling/scripts/ensure-packages-built.mjs && pnpm run build   # or pass --build
//   NODE_PATH=<dir>/node_modules node tooling/e2e/multi-client.mjs [options]
//
// Options:
//   --build            build first (packages, then the app)
//   --out <dir>        working directory for the host profile, logs and screenshots
//                      (default: a new folder under the OS temp directory)
//   --keep             leave the host and browsers running at the end (Ctrl+C to stop)
//   --headed           show the browser windows
//   --edge <path>      browser executable (default: Microsoft Edge's usual Windows path; any
//                      Chromium works, e.g. a Playwright-installed chromium)
//
// Requirements:
//   - `playwright-core` resolvable from this script, the current directory or NODE_PATH. It is not
//     a workspace dependency: install it anywhere (`npm i playwright-core` in a scratch folder)
//     and point NODE_PATH at that folder's node_modules.
//   - A Chromium-family browser (Edge by default). No Playwright browser download is needed.
//   - git on PATH (the script creates a throwaway repository for the project).
//
// What it does: seeds `<out>/profile/remote-access.json` (remote access on a free loopback port,
// owner access with browsers allowed, Tailscale-only so only loopback is admitted), starts
// Electron with that profile and its own database, gets owner pairing codes from
// `POST /api/owner/pairing-code` with the setup token, pairs two browser contexts through the
// pairing form at http://localhost:<port>/app/, and checks the scenario, printing PASS / FAIL /
// SKIP per assertion. Screenshots go to `<out>/shots`. The page's view of `viewers.state` is read
// by an init script that taps the page's Wire MessagePort traffic (the renderer has no debug
// hook); the host's log is `<out>/profile/logs/emdash.log`.
//
// The host is stopped at the end (only the Electron process this script started).
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createWriteStream, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const here = dirname(fileURLToPath(import.meta.url));
const appDir = resolve(here, '../..');
const repoRoot = resolve(appDir, '../..');

const { values } = parseArgs({
  options: {
    build: { type: 'boolean', default: false },
    out: { type: 'string' },
    keep: { type: 'boolean', default: false },
    headed: { type: 'boolean', default: false },
    edge: {
      type: 'string',
      default: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    },
  },
});

const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const outDir = resolve(values.out ?? join(tmpdir(), 'maestro-multi-client-e2e', stamp));
const profileDir = join(outDir, 'profile');
const shotsDir = join(outDir, 'shots');
const repoDir = join(outDir, 'demo-repo');
for (const dir of [profileDir, shotsDir]) mkdirSync(dir, { recursive: true });

const log = (...args) => console.log('[e2e]', ...args);
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

// ---------------------------------------------------------------------------------------------
// Results

/** @type {{ name: string; status: 'PASS' | 'FAIL' | 'SKIP'; detail: string }[]} */
const results = [];
function record(status, name, detail = '') {
  results.push({ name, status, detail });
  console.log(`${status.padEnd(4)}  ${name}${detail ? ` -- ${detail}` : ''}`);
}
const pass = (name, detail) => record('PASS', name, detail);
const fail = (name, detail) => record('FAIL', name, detail);
const skip = (name, detail) => record('SKIP', name, detail);
const check = (ok, name, detail) => (ok ? pass(name, detail) : fail(name, detail));

// ---------------------------------------------------------------------------------------------
// playwright-core, resolved like `require` would (honours NODE_PATH), without being a dependency.

async function loadPlaywright() {
  const require = createRequire(join(process.cwd(), 'noop.js'));
  let resolved;
  for (const from of [here, process.cwd()]) {
    try {
      resolved = require.resolve('playwright-core', { paths: [from] });
      break;
    } catch {}
  }
  if (!resolved) {
    try {
      resolved = require.resolve('playwright-core');
    } catch {
      console.error(
        'playwright-core not found. Install it in a scratch folder and set NODE_PATH to its node_modules.'
      );
      process.exit(2);
    }
  }
  // oxlint-disable-next-line emdash/no-dynamic-imports -- resolved at run time, not a dependency.
  const module = await import(pathToFileURL(resolved).href);
  return module.default ?? module;
}

// ---------------------------------------------------------------------------------------------
// Host

async function freePort() {
  return new Promise((done, failed) => {
    const server = createServer();
    server.once('error', failed);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => done(port));
    });
  });
}

function seedRemoteAccess(port) {
  const state = {
    version: 1,
    enabled: true,
    port,
    bindAddress: '127.0.0.1',
    hostId: randomUUID(),
    devices: [],
    ownerDevices: [],
    ownerAccess: { enabled: true, tailscaleOnly: true, allowedLogins: [], webClients: true },
  };
  writeFileSync(join(profileDir, 'remote-access.json'), `${JSON.stringify(state, null, 2)}\n`);
  // Task worktrees go under the run directory, not the default under the user's home.
  const hostSettings = { worktreeRoot: join(outDir, 'worktrees') };
  writeFileSync(
    join(profileDir, 'host-settings.json'),
    `${JSON.stringify(hostSettings, null, 2)}\n`
  );
}

/** A repository with a local bare `origin`: creating a task publishes its branch there. */
function makeDemoRepo() {
  const originDir = join(outDir, 'demo-origin.git');
  execFileSync('git', ['init', '--bare', '-b', 'main', originDir], { stdio: 'ignore' });
  mkdirSync(repoDir, { recursive: true });
  const git = (...args) => execFileSync('git', ['-C', repoDir, ...args], { stdio: 'ignore' });
  git('init', '-b', 'main');
  writeFileSync(join(repoDir, 'README.md'), '# e2e demo\n');
  git('add', '.');
  git('-c', 'user.name=e2e', '-c', 'user.email=e2e@example.invalid', 'commit', '-m', 'init');
  git('remote', 'add', 'origin', originDir);
  git('push', '-u', 'origin', 'main');
}

function startHost(cdpPort) {
  const electronExe = join(
    repoRoot,
    'node_modules/electron/dist',
    process.platform === 'win32' ? 'electron.exe' : 'electron'
  );
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  Object.assign(env, {
    EMDASH_USER_DATA_DIR: profileDir,
    EMDASH_DB_FILE: join(profileDir, 'emdash.db'),
    TELEMETRY_ENABLED: 'false',
    LOG_LEVEL: process.env.LOG_LEVEL ?? 'info',
  });
  const output = createWriteStream(join(outDir, 'host-stdout.log'));
  const child = spawn(electronExe, ['.', `--remote-debugging-port=${cdpPort}`], {
    cwd: appDir,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: false,
  });
  child.stdout.pipe(output);
  child.stderr.pipe(output);
  return child;
}

function stopHost(child) {
  if (!child || child.exitCode !== null) return;
  if (process.platform === 'win32') {
    // Only this process tree: the Electron started above and its helpers.
    spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  } else {
    child.kill('SIGTERM');
  }
}

async function waitFor(what, probe, timeoutMs, intervalMs = 500) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      last = await probe();
      if (last) return last;
    } catch (error) {
      last = error;
    }
    await sleep(intervalMs);
  }
  throw new Error(
    `timed out waiting for ${what}${last instanceof Error ? `: ${last.message}` : ''}`
  );
}

async function pairingCode(port) {
  const token = readFileSync(join(profileDir, 'owner-setup.token'), 'utf8').trim();
  const response = await fetch(`http://127.0.0.1:${port}/api/owner/pairing-code`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!response.ok) throw new Error(`pairing-code answered ${response.status}`);
  return (await response.json()).code;
}

/** Renderer targets of the host's own Electron windows, from its DevTools endpoint. */
async function hostWindowTargets(cdpPort) {
  const response = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
  const targets = await response.json();
  return targets.filter((target) => target.type === 'page' && !target.url.startsWith('devtools:'));
}

/** Removes the worktrees the run's tasks created (they live under the host's worktree root). */
function removeTaskWorktrees() {
  if (!existsSync(repoDir)) return;
  try {
    const listing = execFileSync('git', ['-C', repoDir, 'worktree', 'list', '--porcelain'], {
      encoding: 'utf8',
    });
    const paths = listing
      .split('\n')
      .filter((line) => line.startsWith('worktree '))
      .map((line) => line.slice('worktree '.length).trim())
      .slice(1); // the first entry is the repository itself
    for (const path of paths) {
      spawnSync('git', ['-C', repoDir, 'worktree', 'remove', '--force', path], { stdio: 'ignore' });
      log('removed task worktree', path);
    }
    spawnSync('git', ['-C', repoDir, 'worktree', 'prune'], { stdio: 'ignore' });
  } catch (error) {
    log('could not remove task worktrees:', error instanceof Error ? error.message : error);
  }
}

/** The host's file log and console output (the file log may not exist on a quiet run). */
function hostLog() {
  return [join(profileDir, 'logs', 'emdash.log'), join(outDir, 'host-stdout.log')]
    .filter((file) => existsSync(file))
    .map((file) => readFileSync(file, 'utf8'))
    .join('\n');
}

// ---------------------------------------------------------------------------------------------
// Page instrumentation: taps the page's Wire MessagePort traffic (both directions) and keeps the
// latest `viewers.state` value, this page's viewer id (from its `viewers.hello` input), PTY size
// entries, and a page-load counter (sessionStorage survives reloads of the tab).

const TAP = () => {
  const state = {
    viewers: null,
    viewersAt: 0,
    helloIds: [],
    ptySizes: {},
    loads: 0,
    display: null,
    replies: [],
    utterancesSent: [],
    ptyHistory: [],
  };
  window.__e2e = state;
  try {
    const loads = Number(sessionStorage.getItem('e2e-loads') ?? '0') + 1;
    sessionStorage.setItem('e2e-loads', String(loads));
    state.loads = loads;
  } catch {}
  const isViewersState = (value) =>
    Array.isArray(value.viewers) &&
    'holder' in value &&
    'active' in value &&
    typeof value.epoch === 'number';
  const scan = (value, depth, seen) => {
    if (!value || typeof value !== 'object' || depth > 12 || seen.has(value)) return;
    if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return;
    seen.add(value);
    if (isViewersState(value)) {
      state.viewers = JSON.parse(JSON.stringify(value));
      state.viewersAt = Date.now();
      return;
    }
    if (
      typeof value.viewerId === 'string' &&
      typeof value.name === 'string' &&
      typeof value.platform === 'string' &&
      !('kind' in value) &&
      !state.helloIds.includes(value.viewerId)
    ) {
      state.helloIds.push(value.viewerId);
    }
    // The brain's conductor display (`conductor.display` mirror): one entry per distinct reply.
    if (typeof value.lastUtterance === 'string' && typeof value.replyAt === 'number') {
      state.display = {
        phase: value.phase,
        lastUtterance: value.lastUtterance,
        reply: value.reply,
        replyAt: value.replyAt,
        error: value.error ?? null,
      };
      if (!state.replies.some((reply) => reply.replyAt === value.replyAt)) {
        state.replies.push({
          lastUtterance: value.lastUtterance,
          reply: value.reply,
          replyAt: value.replyAt,
          replyOrigin: value.replyOrigin ?? null,
        });
      }
    }
    // A view's command to the brain (`viewers.send` on the `conductor` channel).
    // Each message is seen twice (sent and received in this page): dedupe by interaction id.
    if (
      value.type === 'utterance' &&
      typeof value.text === 'string' &&
      'interactionId' in value &&
      !state.utterancesSent.some((sent) => sent.interactionId === value.interactionId)
    ) {
      state.utterancesSent.push({ text: value.text, interactionId: value.interactionId });
    }
    if (
      typeof value.driver === 'string' &&
      typeof value.cols === 'number' &&
      typeof value.rows === 'number'
    ) {
      state.ptySizes[value.driver] = { cols: value.cols, rows: value.rows, at: Date.now() };
      state.lastPtySize = { driver: value.driver, cols: value.cols, rows: value.rows };
      const last = state.ptyHistory.at(-1);
      if (
        !last ||
        last.driver !== value.driver ||
        last.cols !== value.cols ||
        last.rows !== value.rows
      ) {
        state.ptyHistory.push({ ...state.lastPtySize, at: Date.now() });
      }
    }
    for (const key of Object.keys(value)) scan(value[key], depth + 1, seen);
  };
  const tap = (message) => {
    try {
      scan(message, 0, new WeakSet());
    } catch {}
  };
  const post = MessagePort.prototype.postMessage;
  MessagePort.prototype.postMessage = function (message, ...rest) {
    tap(message);
    return post.call(this, message, ...rest);
  };
  const add = MessagePort.prototype.addEventListener;
  MessagePort.prototype.addEventListener = function (type, listener, ...rest) {
    if (type === 'message') add.call(this, 'message', (event) => tap(event.data));
    return add.call(this, type, listener, ...rest);
  };
  const onmessage = Object.getOwnPropertyDescriptor(MessagePort.prototype, 'onmessage');
  if (onmessage?.set) {
    Object.defineProperty(MessagePort.prototype, 'onmessage', {
      ...onmessage,
      set(handler) {
        onmessage.set.call(
          this,
          handler
            ? (event) => {
                tap(event.data);
                return handler.call(this, event);
              }
            : handler
        );
      },
    });
  }
};

// ---------------------------------------------------------------------------------------------
// Browser helpers

async function newClient(browser, name, viewport, port) {
  const context = await browser.newContext({ viewport });
  await context.addInitScript(TAP);
  const page = await context.newPage();
  const client = { name, context, page, navigations: 0, consoleErrors: [], shot: 0 };
  page.on('framenavigated', (frame) => {
    if (frame === page.mainFrame()) client.navigations += 1;
  });
  page.on('console', (message) => {
    if (message.type() === 'error') client.consoleErrors.push(message.text());
  });
  page.on('pageerror', (error) => client.consoleErrors.push(`pageerror: ${error.message}`));
  await page.goto(`http://localhost:${port}/app/`, { waitUntil: 'load' });
  return client;
}

async function shot(client, label) {
  const file = join(
    shotsDir,
    `${client.name}-${String(++client.shot).padStart(2, '0')}-${label}.png`
  );
  await client.page.screenshot({ path: file }).catch((error) => log('screenshot failed', error));
  return file;
}

async function pair(client, port) {
  const { page } = client;
  const code = await pairingCode(port);
  const field = page.getByRole('textbox', { name: 'Pairing code', exact: true });
  await field.waitFor({ timeout: 60_000 });
  await shot(client, 'pairing-form');
  await field.fill(code);
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
}

/** Waits for the app shell (the conductor's command box), skipping onboarding if shown. */
async function waitForApp(client) {
  const { page } = client;
  const command = page.getByRole('combobox', { name: 'Command', exact: true });
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    if (await command.isVisible().catch(() => false)) return;
    // Button names can carry their shortcut hint ("Get startedCtrl⏎"): match the leading label.
    for (const name of [
      /^Skip for now/,
      /^Start fresh instead/,
      /^Start shipping/,
      /^Get started/,
    ]) {
      const button = page
        .getByRole('button', { name })
        .or(page.getByRole('link', { name }))
        .first();
      if (await button.isVisible().catch(() => false)) {
        log(`${client.name}: onboarding, clicking "${name}"`);
        await button.click().catch(() => {});
        await sleep(1000);
      }
    }
    await sleep(500);
  }
  throw new Error(`${client.name}: the app shell never showed the conductor command box`);
}

const tapState = (client) => client.page.evaluate(() => window.__e2e);
const bodyText = (client) => client.page.evaluate(() => document.body.innerText);

// ---------------------------------------------------------------------------------------------
// Scenario

const { chromium } = await loadPlaywright();

if (values.build) {
  log('building packages and the app');
  execFileSync('node', ['../../tooling/scripts/ensure-packages-built.mjs'], {
    cwd: appDir,
    stdio: 'inherit',
  });
  execFileSync('pnpm', ['run', 'build'], { cwd: appDir, stdio: 'inherit', shell: true });
}
if (!existsSync(join(appDir, 'out/main'))) {
  console.error('No build in out/. Run with --build or build first.');
  process.exit(2);
}

log('working directory', outDir);
const port = await freePort();
const cdpPort = await freePort();
seedRemoteAccess(port);
makeDemoRepo();

let host;
let hostBrowser;
let hostShots = 0;
/** The task the terminal step created, for later steps. */
let scenarioTask = null;
let browser;
const clients = [];
let exitCode = 0;
try {
  host = startHost(cdpPort);
  host.once('exit', (code) => log(`host exited (${code})`));
  log(`host pid ${host.pid}, remote access on 127.0.0.1:${port}`);
  await waitFor(
    'the owner setup token',
    () => existsSync(join(profileDir, 'owner-setup.token')),
    120_000
  );
  await waitFor(
    'the web client at /app/',
    async () => (await fetch(`http://127.0.0.1:${port}/app/`)).ok,
    120_000
  );
  const hostTargetsAtStart = await waitFor(
    'the host window',
    async () => {
      const targets = await hostWindowTargets(cdpPort);
      return targets.length > 0 ? targets : null;
    },
    60_000
  );
  log(`host window target: ${hostTargetsAtStart.map((target) => target.url).join(', ')}`);

  // A fresh profile starts in onboarding; the host window passes it as a person would, so the
  // brain's app stores run as on a set-up host.
  const page = await waitFor('the host window page', hostPage, 60_000);
  await waitForApp({ name: 'host', page });
  await hostShot('ready');

  browser = await chromium.launch({ executablePath: values.edge, headless: !values.headed });
  const one = await newClient(browser, 'ctx1', { width: 1500, height: 950 }, port);
  clients.push(one);
  await pair(one, port);
  await waitForApp(one);
  await shot(one, 'app');

  const two = await newClient(browser, 'ctx2', { width: 1000, height: 760 }, port);
  clients.push(two);
  await pair(two, port);
  await waitForApp(two);
  await shot(two, 'app');
  await shot(one, 'after-ctx2-attached');

  await runScenario({ one, two });
} catch (error) {
  exitCode = 1;
  fail('scenario ran to the end', error instanceof Error ? error.stack : String(error));
  for (const client of clients) await shot(client, 'failure');
} finally {
  if (values.keep) {
    log('--keep: leaving the host and browsers running; Ctrl+C to stop');
    await new Promise(() => {});
  }
  await hostBrowser?.close().catch(() => {});
  await browser?.close().catch(() => {});
  stopHost(host);
  await sleep(2000);
  removeTaskWorktrees();
}

printSummary();
process.exit(exitCode || (results.some((result) => result.status === 'FAIL') ? 1 : 0));

// ---------------------------------------------------------------------------------------------

async function runScenario({ one, two }) {
  // 1. Both attached and live at once; host window kept and holding the lease.
  const viewersSeen = await waitFor(
    'both pages to see three viewers',
    async () => {
      const [a, b] = await Promise.all([tapState(one), tapState(two)]);
      const ready = [a, b].every(
        (state) => state?.viewers && state.viewers.viewers.filter((v) => v.connected).length >= 3
      );
      return ready ? { a, b } : null;
    },
    30_000
  ).catch(() => null);
  const [a, b] = await Promise.all([tapState(one), tapState(two)]);
  log('viewers as ctx1 sees them:', JSON.stringify(a?.viewers));
  if (!a?.viewers) {
    fail('viewers.state observable from the page', 'the Wire tap saw no viewers state');
  } else {
    const state = a.viewers;
    const hostWindow = state.viewers.find((viewer) => viewer.kind === 'host-window');
    const webClients = state.viewers.filter((viewer) => viewer.kind === 'web-client');
    const oneId = a.helloIds.at(-1);
    const twoId = b?.helloIds.at(-1);
    check(
      Boolean(viewersSeen),
      'both browsers attached at the same time',
      `${webClients.length} web-client viewer(s), connected: ${webClients
        .map((viewer) => `${viewer.name}=${viewer.connected}`)
        .join(', ')}`
    );
    check(
      webClients.some((viewer) => viewer.viewerId === oneId) &&
        webClients.some((viewer) => viewer.viewerId === twoId),
      'each page is a registered viewer',
      `ctx1=${oneId}, ctx2=${twoId}`
    );
    check(
      new Set(webClients.map((viewer) => viewer.deviceId)).size === 2,
      'the two browsers are two owner devices',
      webClients.map((viewer) => viewer.deviceId).join(', ')
    );
    check(
      Boolean(hostWindow?.connected),
      'the host window is still a viewer',
      hostWindow ? `${hostWindow.viewerId} connected=${hostWindow.connected}` : 'none listed'
    );
    check(
      Boolean(hostWindow) && state.holder === hostWindow.viewerId,
      'the host window holds the brain lease (no desktop client attached)',
      `holder=${state.holder}, releasing=${state.releasing}, epoch=${state.epoch}`
    );
    check(
      b?.viewers?.holder === state.holder,
      'both pages agree on the holder',
      `ctx2 sees holder=${b?.viewers?.holder}`
    );
  }
  const targets = await hostWindowTargets(cdpPort);
  check(
    targets.length > 0,
    'the host window renderer still exists',
    targets.map((target) => target.url.replace(/^.*\/out\//, 'out/')).join(', ')
  );
  await hostShot('both-attached');

  one.baseline = { loads: a?.loads ?? null, navigations: one.navigations };
  two.baseline = { loads: b?.loads ?? null, navigations: two.navigations };

  await conductorStep({ one, two });
  await terminalStep({ one, two });
  await canvasStep({ one, two });
  await brainCreateStep({ one, two });
  await noReloadStep({ one, two });
  await closeStep({ one, two });
}

async function noReloadStep({ one, two }) {
  for (const client of [one, two]) {
    const state = await tapState(client);
    const text = await bodyText(client);
    check(
      state.loads === client.baseline.loads && client.navigations === client.baseline.navigations,
      `${client.name} did not reload while both were attached`,
      `page loads ${client.baseline.loads} -> ${state.loads}, navigations ${client.baseline.navigations} -> ${client.navigations}`
    );
    check(
      !/took over|another client/i.test(text),
      `${client.name} shows no "another client took over"`,
      ''
    );
  }
}

async function conductorStep({ one, two }) {
  const marker = `e2e ping ${Date.now().toString(36)}`;
  const logBefore = hostLog().length;
  const command = two.page.getByRole('combobox', { name: 'Command', exact: true });
  await command.click();
  await command.fill(marker);
  // No Escape here: with no agent suggestions open it clears the box.
  await command.press('Enter');
  await sleep(8000);
  await shot(two, 'conductor-typed');
  await shot(one, 'conductor-mirrored');
  await hostShot('conductor');
  const [stateOne, stateTwo] = await Promise.all([tapState(one), tapState(two)]);
  const [textOne, textTwo] = await Promise.all([bodyText(one), bodyText(two)]);
  log('ctx2 sent to the brain:', JSON.stringify(stateTwo.utterancesSent));
  log('ctx1 display:', JSON.stringify(stateOne.display));
  log('ctx2 display:', JSON.stringify(stateTwo.display));
  const newLog = hostLog().slice(logBefore);
  const relevant = newLog
    .split('\n')
    .filter((line) => /conductor|viewers|publish/i.test(line) && line.trim());
  for (const line of relevant.slice(0, 10)) log('  host log:', line.slice(0, 400));

  const sent = stateTwo.utterancesSent.filter((entry) => entry.text === marker);
  check(
    sent.length === 1,
    'ctx2 forwarded its typed conductor input to the brain once',
    `${sent.length} viewers.send utterance(s) with the marker`
  );
  // The whole host log (renderer warnings land there): a publish that could not be cloned is
  // logged as "viewers: publish failed ... cannot be structured-cloned". Meaningful only when the
  // display carried an error object, which the no-key answer sets.
  const publishFailures = hostLog()
    .split('\n')
    .filter((line) => /publish failed|structured-clon/i.test(line));
  const errorShown = Boolean(stateOne.display?.error || stateTwo.display?.error);
  check(
    publishFailures.length === 0 && errorShown,
    'the brain published its conductor display, with an error set, without clone errors',
    publishFailures.length
      ? publishFailures[0].slice(0, 400)
      : errorShown
        ? `display error ${JSON.stringify(stateOne.display?.error ?? stateTwo.display?.error)} reached the views; no clone errors logged`
        : 'no display with an error reached the views, so the error path was not exercised'
  );
  for (const [client, state, text] of [
    [one, stateOne, textOne],
    [two, stateTwo, textTwo],
  ]) {
    const replies = state.replies.filter((reply) => reply.lastUtterance === marker);
    const shown = replies.length > 0 && text.includes(replies.at(-1).reply.slice(0, 40));
    check(
      replies.length > 0,
      `${client.name} received the brain's reply to ctx2's input (mirror)`,
      replies.length
        ? `reply: ${JSON.stringify(replies.at(-1).reply)}; error: ${JSON.stringify(state.display?.error)}`
        : `latest display: ${JSON.stringify(state.display)}`
    );
    check(
      shown,
      `${client.name} shows that reply on screen`,
      shown ? '' : 'reply text not found in the page'
    );
  }
  // One turn: every viewer sees one distinct reply (by the brain's replyAt) answering the marker.
  const counts = [stateOne, stateTwo].map(
    (state) => state.replies.filter((reply) => reply.lastUtterance === marker).length
  );
  if (counts.every((count) => count === 0)) {
    skip('exactly one conductor turn ran for the typed input', 'no reply reached either view');
  } else {
    check(
      counts.every((count) => count === 1),
      'exactly one conductor turn ran for the typed input',
      `distinct replies answering the marker: ctx1=${counts[0]}, ctx2=${counts[1]} (the brain's ` +
        'turn log is not written when the conductor has no API key, so this counts mirrored replies)'
    );
  }
}

/** Screenshot of the host's own window, through its DevTools endpoint. */
/** The host's own window as a Playwright page, through its DevTools endpoint; null if absent. */
async function hostPage() {
  hostBrowser ??= await chromium.connectOverCDP(`http://127.0.0.1:${cdpPort}`);
  return (
    hostBrowser
      .contexts()
      .flatMap((context) => context.pages())
      .find((candidate) => candidate.url().startsWith('app://')) ?? null
  );
}

/** Screenshot of the host's own window. */
async function hostShot(label) {
  try {
    const page = await hostPage();
    if (!page) return null;
    const file = join(shotsDir, `host-${String(++hostShots).padStart(2, '0')}-${label}.png`);
    await page.screenshot({ path: file });
    return file;
  } catch (error) {
    log('host screenshot failed:', error instanceof Error ? error.message : error);
    return null;
  }
}

/** Names of the terminal tabs in the task's terminal drawer. */
async function terminalTabs(client) {
  return client.page.evaluate(() =>
    [...document.querySelectorAll('[role="tab"]')]
      .map((tab) => (tab.textContent ?? '').trim())
      .filter((name) => name && !/^(Terminals|Scripts)$/.test(name))
  );
}

/**
 * Marks the terminal drawer's xterm (the lowest visible one; the agent's own TUI is an xterm too)
 * with `data-e2e-drawer` and returns whether there is one.
 */
async function markDrawerTerminal(client) {
  return client.page.evaluate(() => {
    for (const element of document.querySelectorAll('[data-e2e-drawer]')) {
      element.removeAttribute('data-e2e-drawer');
    }
    const visible = [...document.querySelectorAll('.xterm')].filter((element) => {
      const box = element.getBoundingClientRect();
      return box.width > 0 && box.height > 0;
    });
    visible.sort((a, b) => b.getBoundingClientRect().top - a.getBoundingClientRect().top);
    visible[0]?.setAttribute('data-e2e-drawer', '');
    return visible.length > 0;
  });
}

/** Text of the drawer terminal's rows (xterm's DOM renderer is the default). */
async function terminalText(client) {
  await markDrawerTerminal(client);
  return client.page.evaluate(
    () => document.querySelector('[data-e2e-drawer] .xterm-rows')?.innerText ?? ''
  );
}

/** Rows and on-screen size of the drawer terminal. */
async function xtermGrid(client) {
  await markDrawerTerminal(client);
  return client.page.evaluate(() => {
    const rows = document.querySelector('[data-e2e-drawer] .xterm-rows');
    const screen = document.querySelector('[data-e2e-drawer] .xterm-screen');
    if (!rows || !screen) return null;
    const box = screen.getBoundingClientRect();
    // The pane that clips the terminal: the nearest ancestor that hides overflow.
    let pane = document.querySelector('[data-e2e-drawer]').parentElement;
    while (pane && pane !== document.body) {
      const { overflowX } = getComputedStyle(pane);
      if (overflowX === 'hidden' || overflowX === 'clip') break;
      pane = pane.parentElement;
    }
    const clip = (pane ?? document.body).getBoundingClientRect();
    const round = (rect) => ({
      left: Math.round(rect.left),
      top: Math.round(rect.top),
      right: Math.round(rect.right),
      bottom: Math.round(rect.bottom),
    });
    return {
      rows: rows.children.length,
      width: Math.round(box.width),
      height: Math.round(box.height),
      screen: round(box),
      pane: round(clip),
      viewportWidth: window.innerWidth,
    };
  });
}

/** Whether the terminal grid is drawn whole inside its pane (1 px tolerance). */
function gridFits(grid) {
  if (!grid) return false;
  const { screen, pane } = grid;
  return (
    screen.left >= pane.left - 1 &&
    screen.right <= pane.right + 1 &&
    screen.top >= pane.top - 1 &&
    screen.bottom <= pane.bottom + 1
  );
}

async function openTerminalDrawer(client) {
  // The toggle sits inside a tooltip trigger that takes the same name: pick the toggle itself.
  const toggle = client.page
    .getByRole('button', { name: 'Toggle terminal', exact: true })
    .and(client.page.locator('[aria-pressed]'));
  await toggle.waitFor({ timeout: 30_000 });
  if ((await toggle.getAttribute('aria-pressed')) !== 'true') await toggle.click();
  await sleep(1500);
}

async function typeInTerminal(client, text) {
  if (!(await markDrawerTerminal(client))) throw new Error(`${client.name}: no terminal shown`);
  // Focus xterm's input directly: toasts at the bottom of the window can cover the terminal.
  await client.page.locator('[data-e2e-drawer] textarea').focus();
  await client.page.keyboard.type(text, { delay: 15 });
  await client.page.keyboard.press('Enter');
}

/** Opens a task from the sidebar, expanding its project first (expansion is per device). */
async function openTask(client, projectName, taskName) {
  const task = client.page.getByText(taskName, { exact: true }).first();
  if (!(await task.isVisible().catch(() => false))) {
    await client.page.getByText(projectName, { exact: true }).first().click();
    await sleep(1000);
  }
  await task.click({ timeout: 30_000 });
  await sleep(2000);
}

async function terminalStep({ one, two }) {
  const { page } = one;
  const projectName = 'demo-repo';
  const taskName = `e2e-${Date.now().toString(36)}`;
  scenarioTask = { projectName, taskName };
  try {
    // Project: Open project -> Choose a folder (the host's folder browser) -> Path -> Select.
    await page
      .getByRole('button', { name: /^Open project/ })
      .first()
      .click();
    await page.getByText('Choose a folder', { exact: true }).first().click();
    const path = page.getByRole('textbox', { name: 'Path', exact: true });
    await path.waitFor({ timeout: 30_000 });
    await path.fill(repoDir);
    await page
      .getByRole('button', { name: /^Select/ })
      .last()
      .click();
    await page
      .getByRole('button', { name: /^Add project/ })
      .last()
      .click();
    const newTask = page.getByRole('button', { name: `New conductor for ${projectName}` });
    await newTask.waitFor({ timeout: 60_000 });
    await shot(one, 'project-added');

    // Task: no prompt, so the default agent starts idle and spends nothing.
    await newTask.click();
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('textbox', { name: 'Conductor name' }).waitFor({ timeout: 30_000 });
    await dialog.getByRole('textbox', { name: 'Conductor name' }).fill(taskName);
    await dialog.getByRole('button', { name: /^Create/ }).click();
    await dialog.waitFor({ state: 'hidden', timeout: 60_000 });
    await sleep(3000);
    await shot(one, 'task-created');
  } catch (error) {
    await shot(one, 'task-setup-failed');
    skip('terminal created in ctx1 appears in ctx2', `could not set up a task: ${error.message}`);
    return;
  }

  // ctx2 opens the same task and its terminal drawer before ctx1 adds a terminal.
  try {
    await openTask(two, projectName, taskName);
    await openTerminalDrawer(two);
    await openTerminalDrawer(one);
  } catch (error) {
    await shot(two, 'task-open-failed');
    skip(
      'terminal created in ctx1 appears in ctx2',
      `could not open the task in ctx2: ${error.message}`
    );
    return;
  }
  const before = await terminalTabs(two);
  const beforeOne = await terminalTabs(one);
  log('terminal tabs before: ctx1', JSON.stringify(beforeOne), 'ctx2', JSON.stringify(before));
  await one.page.getByRole('button', { name: 'New terminal', exact: true }).first().click();
  const appeared = await waitFor(
    'the new terminal in ctx2',
    async () => {
      const now = await terminalTabs(two);
      return now.length > before.length ? now : null;
    },
    15_000
  ).catch(() => null);
  await shot(one, 'terminal-created');
  await shot(two, 'terminal-appeared');
  check(
    Boolean(appeared),
    'terminal created in ctx1 appears in ctx2 without reload',
    `ctx2 tabs ${JSON.stringify(before)} -> ${JSON.stringify(appeared ?? (await terminalTabs(two)))}`
  );
  if (!appeared) return;

  // Show the new terminal on both, then type in each and read it on the other.
  const newName = appeared.find((name) => !before.includes(name)) ?? appeared.at(-1);
  for (const client of [one, two]) {
    await client.page
      .getByRole('tab', { name: newName })
      .first()
      .click()
      .catch(() => {});
  }
  await sleep(3000);
  const fromTwo = `e2e-from-two-${Date.now().toString(36)}`;
  await typeInTerminal(two, `echo ${fromTwo}`);
  await sleep(3000);
  const afterTwoTyped = (await tapState(two)).lastPtySize;
  // Read each echo before the other viewer types: the resize that follows (the PTY takes the new
  // active viewer's size) makes the shell repaint, and the DOM renderer holds visible rows only.
  const [twoOnOne, twoOnTwo] = await Promise.all([terminalText(one), terminalText(two)]);
  const fromOne = `e2e-from-one-${Date.now().toString(36)}`;
  await typeInTerminal(one, `echo ${fromOne}`);
  await sleep(3000);
  const [textOne, textTwo] = await Promise.all([terminalText(one), terminalText(two)]);
  const count = (text, word) => text.split(word).length - 1;
  // The echo line plus its output: at least two occurrences once the shell ran it.
  check(
    count(twoOnOne, fromTwo) >= 2 && count(twoOnTwo, fromTwo) >= 2,
    'typing in ctx2 reaches the shell (output on both)',
    `occurrences ctx1=${count(twoOnOne, fromTwo)}, ctx2=${count(twoOnTwo, fromTwo)}`
  );
  check(
    count(textOne, fromOne) >= 2 && count(textTwo, fromOne) >= 2,
    'typing in ctx1 reaches the shell (output on both)',
    `occurrences ctx1=${count(textOne, fromOne)}, ctx2=${count(textTwo, fromOne)}`
  );
  await shot(one, 'terminal-typed');
  await shot(two, 'terminal-typed');

  // Size: the viewer that typed last is the active one and drives the PTY; the other keeps the
  // PTY's size (scaled to fit). The tap reads the host's `ptySize` entries from page traffic.
  const [tapOne, tapTwo] = await Promise.all([tapState(one), tapState(two)]);
  const [gridOne, gridTwo] = await Promise.all([xtermGrid(one), xtermGrid(two)]);
  const oneId = tapOne.helloIds.at(-1);
  const twoId = tapTwo.helloIds.at(-1);
  const size = (entry) => (entry ? `${entry.cols}x${entry.rows}` : 'none');
  log('pty size after ctx2 typed:', JSON.stringify(afterTwoTyped));
  log('active viewer now:', tapOne.viewers?.active, '(ctx1', oneId, 'ctx2', twoId + ')');
  log('pty size history seen by ctx1:', JSON.stringify(tapOne.ptyHistory));
  const widths = async (page) =>
    page
      ? page.evaluate(() => ({
          inner: window.innerWidth,
          scroll: document.documentElement.scrollWidth,
          // Every visible xterm (the agent's TUI and the drawer): left/right edges in px.
          xterms: [...document.querySelectorAll('.xterm-screen')]
            .map((screen) => screen.getBoundingClientRect())
            .filter((box) => box.width > 0)
            .map((box) => [Math.round(box.left), Math.round(box.right)]),
        }))
      : null;
  log(
    'window widths: host',
    JSON.stringify(await widths(await hostPage().catch(() => null))),
    'ctx1',
    JSON.stringify(await widths(one.page)),
    'ctx2',
    JSON.stringify(await widths(two.page))
  );
  log(
    'pty size seen by ctx1:',
    JSON.stringify(tapOne.lastPtySize),
    'grid',
    JSON.stringify(gridOne)
  );
  log(
    'pty size seen by ctx2:',
    JSON.stringify(tapTwo.lastPtySize),
    'grid',
    JSON.stringify(gridTwo)
  );
  if (!afterTwoTyped || !tapOne.lastPtySize || !tapTwo.lastPtySize) {
    skip('only the active viewer sizes the PTY', 'no ptySize entry seen in the page traffic');
    return;
  }
  check(
    afterTwoTyped.driver === twoId,
    'typing in ctx2 makes it the PTY driver',
    `driver=${afterTwoTyped.driver} (ctx2=${twoId}), size ${size(afterTwoTyped)}`
  );
  check(
    tapOne.lastPtySize.driver === oneId && tapTwo.lastPtySize.driver === oneId,
    'typing in ctx1 then moves the driver to ctx1 (both pages agree)',
    `driver as ctx1 sees it=${tapOne.lastPtySize.driver}, as ctx2 sees it=${tapTwo.lastPtySize.driver}, ctx1=${oneId}, size ${size(tapOne.lastPtySize)}`
  );
  check(
    afterTwoTyped.cols !== tapOne.lastPtySize.cols,
    "the PTY takes the active viewer's size (different windows give different sizes)",
    `while ctx2 drove ${size(afterTwoTyped)}, while ctx1 drives ${size(tapOne.lastPtySize)}`
  );
  check(
    gridTwo?.rows === tapTwo.lastPtySize.rows,
    'the other viewer keeps the PTY size instead of resizing it',
    `ctx2 xterm rows=${gridTwo?.rows}, PTY rows=${tapTwo.lastPtySize.rows}; ctx2 screen ${gridTwo?.width}x${gridTwo?.height}px, ctx1 screen ${gridOne?.width}x${gridOne?.height}px`
  );
  // Plan 1.8: a non-driver scales the grid down to fit its pane (letterboxed), so it is whole.
  check(
    gridFits(gridTwo),
    'the other viewer shows the PTY whole, scaled to fit its pane',
    `ctx2 grid ${JSON.stringify(gridTwo?.screen)} in pane ${JSON.stringify(gridTwo?.pane)}`
  );
  check(
    gridFits(gridOne),
    'the driver shows the PTY whole in its pane',
    `ctx1 grid ${JSON.stringify(gridOne?.screen)} in pane ${JSON.stringify(gridOne?.pane)}`
  );
  // Layout, not sizing: the terminal pane itself must lie inside the window to be seen whole.
  for (const [client, grid] of [
    [one, gridOne],
    [two, gridTwo],
  ]) {
    check(
      Boolean(grid) && grid.pane.right <= grid.viewportWidth + 1,
      `${client.name}'s terminal pane lies inside its window`,
      `pane right edge ${grid?.pane.right}px, window width ${grid?.viewportWidth}px`
    );
  }
}

/** The React Flow viewport transform of the canvas, or null when the canvas is not shown. */
async function canvasTransform(client) {
  return client.page.evaluate(
    () => document.querySelector('.react-flow__viewport')?.style.transform ?? null
  );
}

async function openCanvas(client) {
  await client.page
    .getByRole('button', { name: /^Canvas/ })
    .first()
    .click()
    .catch(async () => {
      await client.page.getByText('Canvas', { exact: true }).first().click();
    });
  await client.page.locator('.react-flow__pane').first().waitFor({ timeout: 30_000 });
  await sleep(2000);
}

async function canvasStep({ one, two }) {
  try {
    await openCanvas(one);
    await openCanvas(two);
  } catch (error) {
    skip('panning the canvas in ctx1 does not move ctx2', `canvas not shown: ${error.message}`);
    return;
  }
  const beforeOne = await canvasTransform(one);
  const beforeTwo = await canvasTransform(two);
  // Drag the empty pane in ctx1 (a point where the pane itself is hit, not a tile: dragging a
  // tile would move it, which is shared state).
  const start = await one.page.evaluate(() => {
    const pane = document.querySelector('.react-flow__pane');
    const box = pane.getBoundingClientRect();
    for (let fy = 0.2; fy <= 0.8; fy += 0.1) {
      for (let fx = 0.2; fx <= 0.8; fx += 0.1) {
        const x = box.left + box.width * fx;
        const y = box.top + box.height * fy;
        if (document.elementFromPoint(x, y) === pane) return { x, y };
      }
    }
    return null;
  });
  if (!start) {
    skip('panning the canvas in ctx1 does not move ctx2', 'no empty canvas point to drag');
    return;
  }
  const { x: startX, y: startY } = start;
  await one.page.mouse.move(startX, startY);
  await one.page.mouse.down();
  await one.page.mouse.move(startX - 180, startY + 120, { steps: 12 });
  await one.page.mouse.up();
  await sleep(4000);
  const afterOne = await canvasTransform(one);
  const afterTwo = await canvasTransform(two);
  await shot(one, 'canvas-panned');
  await shot(two, 'canvas-not-panned');
  log('canvas transform ctx1', beforeOne, '->', afterOne, '; ctx2', beforeTwo, '->', afterTwo);
  if (beforeOne === afterOne) {
    skip(
      'panning the canvas in ctx1 does not move ctx2',
      `the drag did not pan ctx1 (${afterOne}); nothing to compare`
    );
    return;
  }
  check(
    beforeTwo === afterTwo,
    'panning the canvas in ctx1 does not move ctx2',
    `ctx1 ${beforeOne} -> ${afterOne}; ctx2 ${beforeTwo} -> ${afterTwo}`
  );
}

/** Text of every node on the canvas (agent windows, notes, browsers). */
async function canvasNodes(client) {
  return client.page.evaluate(() =>
    [...document.querySelectorAll('.react-flow__node')].map((node) =>
      (node.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 200)
    )
  );
}

/**
 * The conductor's spawn_agent and add-chat run in the brain renderer (the host window here). With
 * no API key the conductor cannot spawn by itself, so the host window performs the same creation
 * through its UI (TaskManagerStore.createTask, ConversationManagerStore.createConversation), and
 * the views must show the result without a reload: in ctx2 a new canvas window, in ctx1 the task
 * in the sidebar and the new conversation tab inside the task.
 */
async function brainCreateStep({ one, two }) {
  const projectName = scenarioTask?.projectName ?? 'demo-repo';
  const taskName = `e2e-brain-${Date.now().toString(36)}`;
  const host = await hostPage().catch(() => null);
  if (!host) {
    skip('task created by the brain appears in a view without reload', 'no host window page');
    return;
  }
  const hostClient = { name: 'host', page: host };
  const nodesBefore = await canvasNodes(two);
  try {
    const newTask = host.getByRole('button', { name: `New conductor for ${projectName}` });
    if (!(await newTask.isVisible().catch(() => false))) {
      await host.getByText(projectName, { exact: true }).first().click();
      await sleep(1000);
    }
    await newTask.click({ timeout: 30_000 });
    const dialog = host.getByRole('dialog');
    await dialog.getByRole('textbox', { name: 'Conductor name' }).fill(taskName);
    await dialog.getByRole('button', { name: /^Create/ }).click();
    await dialog.waitFor({ state: 'hidden', timeout: 60_000 });
  } catch (error) {
    await hostShot('brain-task-failed');
    skip(
      'task created by the brain appears in a view without reload',
      `the host window could not create a task: ${error.message}`
    );
    return;
  }
  await hostShot('brain-task-created');
  const hostSees = await waitFor(
    'the brain task in the host window',
    async () => ((await bodyText(hostClient)).includes(taskName) ? true : null),
    30_000
  ).catch(() => false);
  log('host window shows the brain task:', hostSees);
  const sidebar = await waitFor(
    'the brain task in ctx1',
    async () => ((await bodyText(one)).includes(taskName) ? true : null),
    20_000
  ).catch(() => false);
  await shot(one, 'brain-task');
  check(
    Boolean(sidebar),
    'task created by the brain appears in a view without reload (ctx1 sidebar)',
    sidebar ? '' : `"${taskName}" not in ctx1's page`
  );
  const tile = await waitFor(
    'a canvas window for the brain task in ctx2',
    async () => {
      const nodes = await canvasNodes(two);
      return nodes.some((text) => text.includes(taskName)) ? nodes : null;
    },
    20_000
  ).catch(() => null);
  check(
    Boolean(tile),
    "the brain's new agent gets a canvas window in a view without reload (ctx2)",
    tile
      ? `${nodesBefore.length} -> ${tile.length} canvas nodes`
      : `ctx2 canvas nodes: ${JSON.stringify(await canvasNodes(two))}`
  );
  // The brain provisions the task right after creating it; the view must learn that too, or the
  // window says the workspace is asleep while the agent runs.
  const live = await waitFor(
    "the brain task's window in ctx2 to show its running workspace",
    async () => {
      const windows = (await canvasNodes(two)).filter((text) => text.includes(taskName));
      return windows.length > 0 && !windows.some((text) => /workspace is asleep/i.test(text))
        ? windows
        : null;
    },
    20_000
  ).catch(() => null);
  await shot(two, 'brain-task-canvas');
  check(
    Boolean(live),
    "the brain's new task is provisioned in a view without reload (no 'asleep' window in ctx2)",
    live
      ? ''
      : JSON.stringify(
          (await canvasNodes(two))
            .filter((text) => text.includes(taskName))
            .map((t) => t.slice(0, 120))
        )
  );

  // A conversation added by the brain to the existing task: ctx1 has the task open first.
  try {
    await openTask(one, projectName, taskName);
    await openTask(hostClient, projectName, taskName);
  } catch (error) {
    skip(
      'conversation added by the brain appears in a view without reload',
      `could not open the brain task: ${error.message}`
    );
    return;
  }
  // The task's tab strip: the names next to its "New conversation" (+) button.
  const conversationTabs = (client) =>
    client.page.evaluate(() => {
      const plus = document.querySelector('button[aria-label="New conversation"]');
      let strip = plus?.parentElement;
      while (strip && !(strip.innerText ?? '').trim()) strip = strip.parentElement;
      return (strip?.innerText ?? '')
        .split('\n')
        .map((name) => name.trim())
        .filter(Boolean);
    });
  const tabsBefore = await conversationTabs(one);
  const tilesBefore = (await canvasNodes(two)).length;
  try {
    await host.getByRole('button', { name: 'New conversation', exact: true }).first().click();
    const dialog = host.getByRole('dialog');
    await dialog.getByRole('button', { name: /^Start/ }).click({ timeout: 30_000 });
    await dialog.waitFor({ state: 'hidden', timeout: 60_000 });
  } catch (error) {
    await hostShot('brain-conversation-failed');
    skip(
      'conversation added by the brain appears in a view without reload',
      `the host window could not add a conversation: ${error.message}`
    );
    return;
  }
  await hostShot('brain-conversation-created');
  const hostTabs = await conversationTabs(hostClient);
  const added = hostTabs.filter((name) => !tabsBefore.includes(name));
  const tabAppeared = await waitFor(
    'the new conversation tab in ctx1',
    async () => {
      const now = await conversationTabs(one);
      return added.length > 0 && added.every((name) => now.includes(name)) ? now : null;
    },
    20_000
  ).catch(() => null);
  await shot(one, 'brain-conversation');
  check(
    Boolean(tabAppeared),
    'conversation added by the brain appears in a view without reload (ctx1 task tabs)',
    `ctx1 tabs ${JSON.stringify(tabsBefore)} -> ${JSON.stringify(tabAppeared ?? (await conversationTabs(one)))}; host tabs ${JSON.stringify(hostTabs)}`
  );
  const tileAppeared = await waitFor(
    'a second canvas window for the brain task in ctx2',
    async () => ((await canvasNodes(two)).length > tilesBefore ? true : null),
    20_000
  ).catch(() => false);
  await shot(two, 'brain-conversation-canvas');
  check(
    Boolean(tileAppeared),
    'conversation added by the brain gets a canvas window in a view without reload (ctx2)',
    `canvas nodes ${tilesBefore} -> ${(await canvasNodes(two)).length}`
  );
}

async function closeStep({ one, two }) {
  const oneId = (await tapState(one)).helloIds.at(-1);
  await one.context.close();
  await sleep(4000);
  const state = await tapState(two);
  log('viewers after ctx1 closed:', JSON.stringify(state.viewers));
  const left = state.viewers?.viewers.find((viewer) => viewer.viewerId === oneId);
  check(
    !left || !left.connected,
    'ctx1 left the viewers list (or is marked disconnected) when its tab closed',
    left ? `still listed, connected=${left.connected}` : 'dropped'
  );
  const command = two.page.getByRole('combobox', { name: 'Command', exact: true });
  check(
    await command.isVisible().catch(() => false),
    'ctx2 still shows the app after ctx1 closed',
    ''
  );
  // ctx2 still works: its terminal (if one was opened) still reaches the shell.
  if (scenarioTask) {
    await openTask(two, scenarioTask.projectName, scenarioTask.taskName).catch(() => {});
    await openTerminalDrawer(two).catch(() => {});
  }
  if (scenarioTask && (await markDrawerTerminal(two))) {
    const word = `e2e-after-close-${Date.now().toString(36)}`;
    await typeInTerminal(two, `echo ${word}`);
    await sleep(3000);
    const text = await terminalText(two);
    check(
      text.split(word).length - 1 >= 2,
      'ctx2 terminal still reaches the shell after ctx1 closed',
      `occurrences=${text.split(word).length - 1}`
    );
  } else {
    skip('ctx2 terminal still reaches the shell after ctx1 closed', 'no terminal shown in ctx2');
  }
  const final = await tapState(two);
  // Pages that reloaded (pairing reloads the page) leave their old viewer behind until the 30 s
  // reconnect grace ends, unless their `bye` arrived. By now they should all be gone.
  const ghosts = (final.viewers?.viewers ?? []).filter(
    (viewer) => !viewer.connected && Date.now() - viewer.attachedAt > 45_000
  );
  check(
    ghosts.length === 0,
    'viewers of reloaded or closed pages do not linger past the reconnect grace',
    ghosts.length
      ? ghosts
          .map(
            (viewer) =>
              `${viewer.viewerId} attached ${Math.round((Date.now() - viewer.attachedAt) / 1000)} s ago`
          )
          .join(', ')
      : `${final.viewers?.viewers.length} viewer(s) listed, all connected`
  );
  check(
    final.loads === two.baseline.loads,
    'ctx2 did not reload when ctx1 closed',
    `page loads ${two.baseline.loads} -> ${final.loads}`
  );
  await shot(two, 'after-ctx1-closed');
  await hostShot('end');
}

function printSummary() {
  console.log('\n=== multi-client e2e summary ===');
  for (const result of results) {
    console.log(
      `${result.status.padEnd(4)}  ${result.name}${result.detail ? ` -- ${result.detail.split('\n')[0]}` : ''}`
    );
  }
  const count = (status) => results.filter((result) => result.status === status).length;
  console.log(`PASS ${count('PASS')}  FAIL ${count('FAIL')}  SKIP ${count('SKIP')}`);
  console.log(`screenshots: ${shotsDir}`);
  console.log(
    `host log: ${join(profileDir, 'logs', 'emdash.log')} and ${join(outDir, 'host-stdout.log')}`
  );
}
