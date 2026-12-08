import { createScope } from '@emdash/shared/concurrency';
import { createManualClock } from '@emdash/shared/testing';
import type { Controller } from '@emdash/wire/rpc';
import { observe, remote, type Readable } from '@emdash/wire/state';
import { createTestWire } from '@emdash/wire/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  outsideWireCaller,
  runWithWireCaller,
  type WireCaller,
} from '@core/primitives/wire-caller/node/caller-context';
import { viewersContract } from '../api/contract';
import type { ViewersState } from '../api/schemas';
import { ViewersService } from './viewers-service';
import { createViewersWireController } from './wire-controller';

/** What the owner tier does for every `desktop.*` call of an owner connection. */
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

/** The first value of `readable` that passes `accept`. */
function until<T>(readable: Readable<T | undefined>, accept: (value: T) => boolean): Promise<T> {
  const scope = createScope({ label: 'until' });
  cleanups.push(() => scope.dispose());
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timed out waiting for a live value')), 2_000);
    observe(
      readable,
      (current) => {
        if (current.status !== 'live' || current.value === undefined) return;
        if (!accept(current.value)) return;
        clearTimeout(timer);
        resolve(current.value);
      },
      { scope }
    );
  });
}

const ipad: WireCaller = {
  kind: 'owner',
  connectionId: 'conn-ipad',
  sessionId: 'session-ipad',
  deviceId: 'device-ipad',
  client: 'web',
};

function expectOneHolderAtEveryEmission(states: readonly ViewersState[]): void {
  expect(states.length).toBeGreaterThan(0);
  for (const state of states) {
    if (state.releasing !== null) expect(state.holder).toBeNull();
    if (state.holder !== null) {
      expect(state.viewers.some((viewer) => viewer.viewerId === state.holder)).toBe(true);
    }
  }
}

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function setup() {
  const clock = createManualClock(1_000);
  const service = new ViewersService({ clock, headless: false });
  const scope = createScope({ label: 'viewers-controller-test' });
  const controller = createViewersWireController({ scope, service });
  const host = createTestWire(viewersContract, asHostWindow(controller));
  const tablet = createTestWire(viewersContract, asOwner(controller, ipad));
  const states: ViewersState[] = [];
  service.subscribe((state) => states.push(state));
  cleanups.push(
    () => host.dispose(),
    () => tablet.dispose(),
    () => scope.dispose(),
    () => service.dispose()
  );
  const intruder = createTestWire(viewersContract, asOwner(controller, evil));
  cleanups.push(() => intruder.dispose());
  return {
    clock,
    service,
    host: host.client,
    tablet: tablet.client,
    intruder: intruder.client,
    states,
  };
}

const evil: WireCaller = {
  kind: 'owner',
  connectionId: 'conn-evil',
  sessionId: 'session-evil',
  deviceId: 'device-evil',
  client: 'web',
};

describe('viewers wire controller', () => {
  it('derives kind and scope from how the call arrived', async () => {
    const { host, tablet } = setup();
    await expect(host.hello({ viewerId: 'h', name: 'Host', platform: 'linux' })).resolves.toEqual({
      kind: 'host-window',
      scope: 'host',
    });
    await expect(tablet.hello({ viewerId: 't', name: 'iPad', platform: 'iOS' })).resolves.toEqual({
      kind: 'web-client',
      scope: 'device-ipad',
    });
  });

  it('serves the state live model', async () => {
    const { host, tablet } = setup();
    await host.hello({ viewerId: 'h', name: 'Host', platform: 'linux' });
    await tablet.hello({ viewerId: 't', name: 'iPad', platform: 'iOS' });
    const model = remote(viewersContract.state, tablet.state);
    const state = await until(model(undefined).states.state, (value) => value.viewers.length === 2);
    expect(state).toMatchObject({
      epoch: 1,
      holder: 'h',
      viewers: [
        { viewerId: 'h', kind: 'host-window', deviceId: null },
        { viewerId: 't', kind: 'web-client', deviceId: 'device-ipad' },
      ],
    });
  });

  it("carries a view's command to the brain and returns its reply", async () => {
    const { host, tablet } = setup();
    await host.hello({ viewerId: 'h', name: 'Host', platform: 'linux' });
    await tablet.hello({ viewerId: 't', name: 'iPad', platform: 'iOS' });
    const stop = await host.inbox.subscribe('h', {
      onEvent: (event) => {
        void host.reply({
          viewerId: 'h',
          id: event.id,
          ok: true,
          value: { heard: event.payload, from: event.from },
        });
      },
    });
    cleanups.push(stop);
    const answer = await tablet.send({ viewerId: 't', channel: 'conductor', payload: 'continue' });
    expect(answer).toEqual({ success: true, data: { heard: 'continue', from: 't' } });
  });

  it('mirrors what the brain publishes, and nothing a view publishes', async () => {
    const { host, tablet } = setup();
    await host.hello({ viewerId: 'h', name: 'Host', platform: 'linux' });
    await tablet.hello({ viewerId: 't', name: 'iPad', platform: 'iOS' });
    const key = { channel: 'conductor.display', key: '' };
    const mirror = remote(viewersContract.mirror, tablet.mirror)(key).states.value;
    await tablet.publish({ viewerId: 't', epoch: 1, ...key, value: 'from view' });
    await expect(until(mirror, (value) => value === null)).resolves.toBeNull();
    await host.publish({ viewerId: 'h', epoch: 1, ...key, value: { phase: 'idle' } });
    await expect(until(mirror, (value) => value !== null)).resolves.toEqual({ phase: 'idle' });
  });

  it('promotes the other viewer in place when the holder goes', async () => {
    const { clock, service, host, tablet, states } = setup();
    await host.hello({ viewerId: 'h', name: 'Host', platform: 'linux' });
    await tablet.hello({ viewerId: 't', name: 'iPad', platform: 'iOS' });
    await host.bye({ viewerId: 'h' });
    // The lease waits 3 s for the brain's page to come back, then moves.
    expect(service.current()).toMatchObject({ holder: null, epoch: 1 });
    await clock.advanceBy(3_000);
    expect(service.current()).toMatchObject({ holder: 't', epoch: 2, releasing: null });
    // A crashed host window is replaced at once.
    await host.hello({ viewerId: 'h2', name: 'Host', platform: 'linux' });
    await tablet.released({ viewerId: 't', epoch: 2 });
    expect(service.current()).toMatchObject({ holder: 'h2', epoch: 3 });
    service.hostWindowGone();
    expect(service.current()).toMatchObject({ holder: 't', epoch: 4 });
    expectOneHolderAtEveryEmission(states);
  });

  it('hands over through a release when a viewer claims, and drops a silent client', async () => {
    const { clock, service, host, tablet, states } = setup();
    await host.hello({ viewerId: 'h', name: 'Host', platform: 'linux' });
    await tablet.hello({ viewerId: 't', name: 'iPad', platform: 'iOS' });
    await tablet.claim({ viewerId: 't', claim: true });
    let state = service.current();
    expect(state).toMatchObject({ holder: null, releasing: 'h', claimant: 't' });
    await host.released({ viewerId: 'h', epoch: 1 });
    state = service.current();
    expect(state).toMatchObject({ holder: 't', epoch: 2 });
    // The released host window reloads: its new page is a view while the claim stands.
    await host.hello({ viewerId: 'h2', name: 'Host', platform: 'linux' });
    state = service.current();
    expect(state).toMatchObject({ holder: 't', epoch: 2 });
    // The tablet goes quiet: 45 s later it is dropped and the host window is promoted in place.
    await clock.advanceBy(45_000);
    state = service.current();
    expect(state).toMatchObject({ holder: 'h2', epoch: 3, claimant: null });
    expectOneHolderAtEveryEmission(states);
  });

  it('answers no-brain when nobody holds the lease', async () => {
    const { clock, tablet } = setup();
    const pending = tablet.send({ viewerId: 't', channel: 'conductor', payload: null });
    // Let the call reach the service before moving the clock.
    await new Promise((resolve) => setTimeout(resolve, 10));
    await clock.advanceBy(5_000);
    await expect(pending).resolves.toMatchObject({ success: false, error: { type: 'no-brain' } });
  });

  it('serves the PTY size of a session', async () => {
    const { host, tablet } = setup();
    await host.hello({ viewerId: 'h', name: 'Host', platform: 'linux' });
    await tablet.hello({ viewerId: 't', name: 'iPad', platform: 'iOS' });
    const entry = await tablet.claimPtySize({
      viewerId: 't',
      sessionId: 'pty-1',
      cols: 80,
      rows: 24,
    });
    expect(entry).toEqual({ driver: 't', cols: 80, rows: 24 });
    const size = remote(viewersContract.ptySize, host.ptySize)('pty-1').states.value;
    await expect(until(size, (value) => value !== null)).resolves.toEqual({
      driver: 't',
      cols: 80,
      rows: 24,
    });
  });

  describe('caller identity', () => {
    it("refuses a web client's hello as the host window's viewer id", async () => {
      const { service, host, intruder } = setup();
      await host.hello({ viewerId: 'h', name: 'Host', platform: 'linux' });
      await expect(
        intruder.hello({ viewerId: 'h', name: 'Evil', platform: 'web' })
      ).rejects.toThrow();
      expect(service.current()).toMatchObject({
        holder: 'h',
        viewers: [{ viewerId: 'h', kind: 'host-window' }],
      });
    });

    it('refuses bye, claim and beat for another viewer', async () => {
      const { service, host, tablet, intruder } = setup();
      await host.hello({ viewerId: 'h', name: 'Host', platform: 'linux' });
      await tablet.hello({ viewerId: 't', name: 'iPad', platform: 'iOS' });
      await intruder.bye({ viewerId: 'h' });
      await intruder.bye({ viewerId: 't' });
      await intruder.claim({ viewerId: 't', claim: true });
      await expect(intruder.beat({ viewerId: 't', active: true })).resolves.toEqual({
        known: false,
      });
      expect(service.current()).toMatchObject({
        holder: 'h',
        claimant: null,
        active: null,
        viewers: [{ viewerId: 'h' }, { viewerId: 't' }],
      });
    });

    it("refuses to follow another viewer's inbox or notices", async () => {
      const { service, host, tablet, intruder } = setup();
      await host.hello({ viewerId: 'h', name: 'Host', platform: 'linux' });
      await tablet.hello({ viewerId: 't', name: 'iPad', platform: 'iOS' });
      const stolen = vi.fn();
      const stops = await Promise.all([
        intruder.inbox.subscribe('h', { onEvent: stolen }).catch(() => () => {}),
        intruder.notices.subscribe('t', { onEvent: stolen }).catch(() => () => {}),
      ]);
      cleanups.push(...stops);
      const answer = tablet.send({ viewerId: 't', channel: 'conductor', payload: 'secret' });
      await host.notify({
        viewerId: 'h',
        epoch: 1,
        to: 't',
        notice: { type: 'say', text: 'secret', kind: 'say' },
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(stolen).not.toHaveBeenCalled();
      // Settle the pending command.
      service.dispose();
      await answer.catch(() => undefined);
    });
  });
});
