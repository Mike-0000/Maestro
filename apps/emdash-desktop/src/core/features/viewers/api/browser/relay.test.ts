import { createScope } from '@emdash/shared/concurrency';
import { createManualClock } from '@emdash/shared/testing';
import type { Controller } from '@emdash/wire/rpc';
import { createTestWire } from '@emdash/wire/testing';
import { reaction } from 'mobx';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  outsideWireCaller,
  runWithWireCaller,
  type WireCaller,
} from '@core/primitives/wire-caller/node/caller-context';
import { ViewersService } from '../../node/viewers-service';
import { createViewersWireController } from '../../node/wire-controller';
import { viewersContract } from '../contract';
import type { ViewerNotice } from '../schemas';
import type { ViewersClient } from './client';
import { ViewerRelay, type RelayRole } from './relay';

vi.mock('@core/primitives/logging/browser/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const tabletCaller: WireCaller = {
  kind: 'owner',
  connectionId: 'conn-tablet',
  sessionId: 'session-tablet',
  deviceId: 'device-tablet',
  client: 'web',
};

function asOwner(controller: Controller, caller: WireCaller): Controller {
  return {
    call: (path, input, meta) =>
      runWithWireCaller(caller, () => controller.call(path, input, meta)),
    resolveLive: (topic) => runWithWireCaller(caller, () => controller.resolveLive(topic)),
    acquireLive: (topic) => runWithWireCaller(caller, () => controller.acquireLive(topic)),
  };
}

/**
 * The host window calls over its own port, never inside an owner's call. In one process an event
 * delivered during an owner's call would otherwise run the host's answer inside that call.
 */
function asHostWindow(controller: Controller): Controller {
  return {
    call: (path, input, meta) => outsideWireCaller(() => controller.call(path, input, meta)),
    resolveLive: (topic) => outsideWireCaller(() => controller.resolveLive(topic)),
    acquireLive: (topic) => outsideWireCaller(() => controller.acquireLive(topic)),
  };
}

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A host window (the brain, `h`) and a tablet (a view, `t`), each with its own relay. */
async function setup() {
  const service = new ViewersService({ clock: createManualClock(1_000), headless: false });
  const scope = createScope({ label: 'relay-test' });
  const controller = createViewersWireController({ scope, service });
  const hostWire = createTestWire(viewersContract, asHostWindow(controller));
  const tabletWire = createTestWire(viewersContract, asOwner(controller, tabletCaller));
  const hostClient = hostWire.client as ViewersClient;
  const tabletClient = tabletWire.client as ViewersClient;
  const hostRole: RelayRole = { viewerId: 'h', isBrain: true, epoch: 1 };
  const tabletRole: RelayRole = { viewerId: 't', isBrain: false, epoch: null };
  const host = new ViewerRelay({ getClient: async () => hostClient, role: hostRole });
  const tablet = new ViewerRelay({ getClient: async () => tabletClient, role: tabletRole });
  cleanups.push(
    () => hostWire.dispose(),
    () => tabletWire.dispose(),
    () => scope.dispose(),
    () => service.dispose(),
    () => host.dispose(),
    () => tablet.dispose()
  );
  await host.start();
  await tablet.start();
  await hostClient.hello({ viewerId: 'h', name: 'Host', platform: 'test' });
  await tabletClient.hello({ viewerId: 't', name: 'Tablet', platform: 'test' });
  expect(service.current().holder).toBe('h');
  return { service, host, tablet };
}

function valueOf<T>(read: () => T, accept: (value: T) => boolean): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timed out')), 2_000);
    const stop = reaction(read, (value) => {
      if (!accept(value)) return;
      clearTimeout(timer);
      stop();
      resolve(value);
    });
    const now = read();
    if (accept(now)) {
      clearTimeout(timer);
      stop();
      resolve(now);
    }
  });
}

describe('ViewerRelay', () => {
  it("sends a view's command to the brain's handler and returns the answer", async () => {
    const { host, tablet } = await setup();
    const handler = vi.fn((payload: unknown, context: { from: string }) => ({
      accepted: payload,
      from: context.from,
    }));
    host.onBrainCommand('conductor', handler);
    await expect(tablet.sendToBrain('conductor', { type: 'dismissError' })).resolves.toEqual({
      success: true,
      data: { accepted: { type: 'dismissError' }, from: 't' },
    });
  });

  it("turns a handler's throw into a failure", async () => {
    const { host, tablet } = await setup();
    host.onBrainCommand('conductor', () => {
      throw new Error('Nothing is waiting for approval');
    });
    await expect(tablet.sendToBrain('conductor', null)).resolves.toEqual({
      success: false,
      error: { type: 'failed', message: 'Nothing is waiting for approval' },
    });
  });

  it('answers a command nobody handles with a failure', async () => {
    const { tablet } = await setup();
    await expect(tablet.sendToBrain('unknown', null)).resolves.toMatchObject({
      success: false,
      error: { type: 'failed' },
    });
  });

  it('runs a command on the brain itself without a round trip', async () => {
    const { host } = await setup();
    host.onBrainCommand('conductor', (payload) => `local ${String(payload)}`);
    await expect(host.sendToBrain('conductor', 'x')).resolves.toEqual({
      success: true,
      data: 'local x',
    });
  });

  it('mirrors what the brain publishes, and ignores a view publishing', async () => {
    const { host, tablet } = await setup();
    const handle = tablet.mirror<{ phase: string }>('conductor.display', '');
    await valueOf(
      () => handle.loaded,
      (loaded) => loaded
    );
    expect(handle.value).toBeNull();
    tablet.publishMirror('conductor.display', '', { phase: 'from view' });
    host.publishMirror('conductor.display', '', { phase: 'thinking' });
    host.publishMirror('conductor.display', '', { phase: 'speaking' });
    const value = await valueOf(
      () => handle.value,
      (current) => current?.phase === 'speaking'
    );
    expect(value).toEqual({ phase: 'speaking' });
    handle.dispose();
  });

  it('parses mirrored values when asked to', async () => {
    const { host, tablet } = await setup();
    const handle = tablet.mirror('conductor.chat', 'task-1', {
      parse: (value) => (typeof value === 'string' ? value.toUpperCase() : null),
    });
    host.publishMirror('conductor.chat', 'task-1', 'idle');
    await expect(
      valueOf(
        () => handle.value,
        (current) => current !== null
      )
    ).resolves.toBe('IDLE');
    handle.dispose();
  });

  it('delivers a notice to the viewer it is for, and nowhere from a view', async () => {
    const { host, tablet } = await setup();
    const received: ViewerNotice[] = [];
    const own: ViewerNotice[] = [];
    tablet.onNotice((notice) => received.push(notice));
    host.onNotice((notice) => own.push(notice));
    const notice: ViewerNotice = { type: 'say', text: 'Agent finished', kind: 'announce' };
    tablet.notify('h', notice);
    host.notify('t', notice);
    host.notify('h', { ...notice, text: 'to myself' });
    await vi.waitFor(() => expect(received).toEqual([notice]));
    expect(own).toEqual([{ ...notice, text: 'to myself' }]);
  });
});
