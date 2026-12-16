// From apps/emdash-desktop:
//   pnpm exec node --conditions=development --import tsx --test tooling/e2e/remote-web-network.test.mjs
// PLAYWRIGHT_CHANNEL=msedge selects installed Edge instead of Playwright Chromium.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { launchPwa, pairedBrowser } from './remote-web-fixture.mjs';

const echo = '.xterm-screen .maestro-terminal-echo';
const rows = '.xterm-rows > div';
const task = 'Bump Terraform providers';
const draft = 'private unsent migration notes';

// Measure independently of the app's marks: start at the trusted keydown and sample the
// composited terminal on animation frames. A hidden textarea or an off-screen echo cannot pass.
async function observeKey(page) {
  return page.evaluateHandle((selector) => {
    const result = {};
    const viewport = document.querySelector('.terminal-viewport');
    const visible = (element, box) => {
      const clip = viewport.getBoundingClientRect();
      const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
      if (
        viewport.contains(hit) &&
        element.checkVisibility({ opacityProperty: true, visibilityProperty: true }) &&
        box.width > 0 &&
        box.height > 0 &&
        box.left >= Math.max(0, clip.left) &&
        box.right <= Math.min(innerWidth, clip.right) &&
        box.top >= Math.max(0, clip.top) &&
        box.bottom <= Math.min(innerHeight, clip.bottom)
      ) {
        return true;
      }
      result.clipped ??= { viewport: clip.toJSON(), glyphs: box.toJSON() };
      return false;
    };
    const observer = new PerformanceObserver((entries) => {
      for (const entry of entries.getEntries()) {
        if (entry.name === 'maestro.terminal.key-to-prediction') result.predicted = entry.duration;
        if (entry.name === 'maestro.terminal.key-to-render') result.rendered = entry.duration;
      }
      if (result.rendered !== undefined) observer.disconnect();
    });
    document.addEventListener(
      'keydown',
      (event) => {
        if (!event.isTrusted || event.key !== 'b') return;
        observer.observe({ entryTypes: ['measure'] });
        const frame = () => {
          const overlay = document.querySelector(selector);
          const elapsed = performance.now() - event.timeStamp;
          const lines = document.querySelectorAll('.xterm-rows > div');
          const prompt = Array.from(lines).find((line) => /^>\s+ab?\s*$/.test(line.textContent));
          if (prompt) {
            const glyphs = document.createRange();
            glyphs.selectNodeContents(prompt);
            const inView = visible(prompt, glyphs.getBoundingClientRect());
            if (prompt.textContent.trim().endsWith('ab')) {
              result.confirmed = elapsed;
              result.promptVisible = inView;
              return;
            }
            if (
              inView &&
              result.visible === undefined &&
              overlay?.textContent.trim() === 'b' &&
              visible(overlay, overlay.getBoundingClientRect())
            ) {
              result.visible = elapsed;
            }
          }
          if (elapsed < 5000) requestAnimationFrame(frame);
        };
        requestAnimationFrame(frame);
      },
      { capture: true, once: true }
    );
    return result;
  }, echo);
}

async function typing(t, app, device) {
  const { page, link } = await pairedBrowser(t, app, device);
  const shots = await mkdtemp(join(tmpdir(), 'maestro-typing-'));
  // Target the viewport, not the oversized xterm child: Playwright scrolling that child
  // into view would mask a clipped prompt. Click near the live edge on touch screens too.
  const viewport = page.locator('.terminal-viewport');
  const { height } = await viewport.boundingBox();
  await viewport.click({ position: { x: 24, y: height - 32 } });
  // Establish that this prompt really echoes before asking for local prediction.
  await page.keyboard.press('a');
  const lines = page.locator(rows);
  await lines.filter({ hasText: /^>\s+a\s*$/ }).waitFor();
  link.slow = true;
  const probe = await observeKey(page);
  await page.keyboard.press('b');
  await page.waitForFunction(
    (times) => times.visible !== undefined || times.confirmed !== undefined,
    probe
  );
  const first = await probe.jsonValue();
  assert.ok(Number.isFinite(first.visible), `No visible prediction: ${JSON.stringify(first)}`);
  await page.screenshot({ path: join(shots, 'prediction.png') });
  await page.waitForFunction(
    (times) => [times.predicted, times.rendered, times.confirmed].every(Number.isFinite),
    probe
  );
  const timing = await probe.jsonValue();
  t.diagnostic(`Trusted key → visible/confirmed and app measures (ms): ${JSON.stringify(timing)}`);
  t.diagnostic(`Chromium screenshots: ${shots}`);
  assert.ok(timing.promptVisible, 'confirmed input must remain visible');
  assert.ok(timing.visible < 150, 'typing waited for the network');
  assert.ok(timing.predicted < 150, 'local echo missed its latency budget');
  assert.ok(timing.confirmed >= 390 && timing.rendered >= 390, 'expected a real delayed echo');
  await page.locator(echo).waitFor({ state: 'hidden' });
  await page.keyboard.type('cx');
  await page.keyboard.press('Backspace');
  await page.keyboard.press('d');
  await lines.filter({ hasText: /^>\s+abcd\s*$/ }).waitFor();
  await page.locator(echo).waitFor({ state: 'hidden' });
  await page.screenshot({ path: join(shots, 'confirmed.png') });
  const input = link.calls.filter((call) => call.path === 'remote.sendInput');
  assert.equal(input.map((call) => call.input.data).join(''), '\x03abcx\x7fd');
}

async function delivery(t, app) {
  const { page, link } = await pairedBrowser(t, app);
  const composer = page.getByRole('textbox', { name: 'Message the agent' });
  const send = page.getByRole('button', { name: 'Send', exact: true });
  const waiting = page.getByText('Waiting for connection', { exact: true });
  await page.locator('.terminal-viewport').click();
  const refused = once(link, 'refused', { signal: AbortSignal.timeout(5000) });
  link.blocked = true;
  link.cut();
  await refused;
  // A raw keystroke in the outage must not be replayed alongside the intentional message.
  await page.keyboard.press('q');
  await composer.fill('yes');
  await page.getByText(/Only ordinary messages can wait/).waitFor();
  assert.ok(await send.isDisabled(), 'an offline approval was eligible for replay');
  await composer.fill('Summarize the module');
  await send.click();
  await waiting.waitFor();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await waiting.waitFor({ state: 'hidden' });
  await composer.fill('replace this message');
  await send.click();
  await waiting.waitFor();
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  assert.equal(await composer.inputValue(), 'replace this message');
  // Only the first line appears in the scripted agent's spinner/summary. Count actual echoes
  // of the second line to catch a repeated paste, even if both submissions used the same ID.
  await composer.fill('Check formatting\nedited-marker');
  await send.click();
  await waiting.waitFor();
  assert.ok(!link.calls.some((call) => call.path === 'remote.submitPrompt'));

  const ack = once(link, 'lostAck', { signal: AbortSignal.timeout(10_000) });
  link.losePromptAck = true;
  link.slow = true;
  link.blocked = false;
  const [reply] = await ack;
  assert.equal(reply.value?.success, true, 'drop the reply only after the host has executed');
  await page.getByText('Delivery uncertain', { exact: true }).waitFor();
  assert.ok(await composer.evaluate((field) => field === document.activeElement));
  await page.getByRole('button', { name: 'Retry', exact: true }).click();
  await page.getByText('Delivered', { exact: true }).waitFor();
  link.slow = false;
  // A fresh subscription must see one copy on the host, not just an optimistic UI item.
  await page.reload();
  const lines = page.locator(rows);
  const marker = lines.filter({ hasText: 'edited-marker' });
  await marker.first().waitFor();
  const transcript = (await lines.allTextContents()).join('\n');
  assert.equal(transcript.match(/edited-marker/g)?.length, 1);
  assert.doesNotMatch(transcript, /Summarize the module|replace this message/);
  const prompts = link.calls.filter((call) => call.path === 'remote.submitPrompt');
  assert.equal(prompts.length, 2, 'one automatic delivery and one user-authorized retry');
  assert.ok(prompts[0].input.operationId);
  assert.deepEqual(prompts[0].input, prompts[1].input);
  const raw = link.calls.filter((call) => call.path === 'remote.sendInput');
  assert.deepEqual(
    raw.map((call) => call.input.data),
    ['\x03']
  );
}

// Check what was actually persisted in this fresh browser context, not just the cache API.
async function checkStorage(page, purged) {
  const result = await page.waitForFunction(
    async (empty) => {
      const read = (request) => {
        const result = Promise.withResolvers();
        request.onsuccess = () => result.resolve(request.result);
        request.onerror = () => result.reject(request.error);
        return result.promise;
      };
      const db = await read(indexedDB.open('maestro-remote'));
      const records = await read(db.transaction('protected').objectStore('protected').getAll());
      db.close();
      if (empty) return records.length === 0;
      // Device, workspace, view context and the unsent draft have all committed.
      if (records.length < 4) return false;
      const sealed = records.every((record) =>
        record.key instanceof CryptoKey
          ? !record.key.extractable && record.key.algorithm.name === 'AES-GCM'
          : record.iv instanceof Uint8Array && record.data instanceof ArrayBuffer
      );
      const plain = JSON.stringify([localStorage, sessionStorage, records], (_key, value) =>
        value instanceof ArrayBuffer ? new TextDecoder().decode(value) : value
      );
      const cached = await Promise.all(
        (await caches.keys()).map(async (name) => (await caches.open(name)).keys())
      );
      return { sealed, plain, urls: cached.flat().map((request) => new URL(request.url).pathname) };
    },
    purged,
    { polling: 100 }
  );
  if (purged) return;
  const { sealed, plain, urls } = await result.jsonValue();
  assert.ok(sealed, 'device key must not be exportable and records must be sealed');
  assert.ok(!plain.includes(draft) && !plain.includes(task), 'plaintext workspace or draft leaked');
  assert.ok(!urls.some((path) => /^\/(api|wire)(\/|$)/.test(path)), 'live API response cached');
}

async function offline(t, app) {
  const { page, host, context, link } = await pairedBrowser(t, app);
  await page.getByRole('textbox', { name: 'Message the agent' }).fill(draft);
  await checkStorage(page, false);
  await context.setOffline(true);
  link.cut();
  await page.close();
  const reopened = await context.newPage();
  const response = await reopened.goto('/');
  assert.ok(response.fromServiceWorker(), 'offline navigation did not use the installed shell');
  const agent = reopened.getByRole('region', { name: task });
  await agent.waitFor();
  await reopened
    .getByText(/Saved /)
    .first()
    .waitFor();
  const composer = reopened.getByRole('textbox', { name: 'Message the agent' });
  await reopened.waitForFunction(
    (text) => document.querySelector('.composer textarea')?.value === text,
    draft
  );
  assert.doesNotMatch(await reopened.locator('body').innerText(), /history 40|Running terraform/);
  await context.setOffline(false);
  const terminal = reopened.locator('.xterm-rows');
  await terminal.filter({ hasText: 'history 40' }).waitFor();
  assert.equal(await composer.inputValue(), draft);

  // Suspend the real renderer; change state while its socket is gone. A resumed tab must
  // reattach to the live workspace without losing its draft or needing a manual refresh.
  const cdp = await context.newCDPSession(reopened);
  await cdp.send('Page.setWebLifecycleState', { state: 'frozen' });
  for (const route of ['/dev/drop', '/dev/attention?id=conv-deps']) {
    assert.equal((await fetch(new URL(route, host), { method: 'POST' })).status, 200);
  }
  await cdp.send('Page.setWebLifecycleState', { state: 'active' });
  await reopened.bringToFront();
  await agent.getByText('Needs you', { exact: true }).waitFor();
  assert.equal(await composer.inputValue(), draft);
  assert.equal((await fetch(new URL('/dev/revoke', host), { method: 'POST' })).status, 200);
  await reopened.getByLabel(/Pairing code/).waitFor();
  await reopened.getByText(/This device is no longer paired/).waitFor();
  await checkStorage(reopened, true);
  await context.setOffline(true);
  await reopened.reload();
  await reopened.getByRole('heading').first().waitFor();
  assert.equal(await agent.count(), 0, 'revoked workspace reappeared offline');
  assert.equal(await composer.count(), 0, 'revoked draft reappeared offline');
}

test('Maestro PWA on impaired networks', { timeout: 60_000 }, async (t) => {
  const app = await launchPwa(t);
  await t.test('desktop: feedback beats 400 ms RTT; echoes converge', (t) => typing(t, app));
  await t.test('phone: hardware typing and confirmed prompt remain in view', (t) =>
    typing(t, app, { viewport: { width: 390, height: 780 }, isMobile: true, hasTouch: true })
  );
  await t.test('edit, cancel, reconnect, lose a success reply and retry exactly once', (t) =>
    delivery(t, app)
  );
  await t.test('encrypted offline reopen, suspended tab recovery and revocation', (t) =>
    offline(t, app)
  );
});
