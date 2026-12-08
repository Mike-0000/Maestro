import { describe, expect, it, vi } from 'vitest';
import type { ViewersClient } from '../api/browser/client';
import { EMPTY_VIEWERS_STATE, type Viewer, type ViewersState } from '../api/schemas';
import { ViewerSession, type ViewerSessionTimers } from './viewer-session';

vi.mock('@core/primitives/logging/browser/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

/** Timers the test steps by hand; intervals fire on `tick`. */
function manualTimers() {
  let now = 100_000;
  const intervals = new Set<() => void>();
  const timers: ViewerSessionTimers = {
    now: () => now,
    every: (_ms, callback) => {
      intervals.add(callback);
      return () => intervals.delete(callback);
    },
    after: () => () => undefined,
  };
  return {
    timers,
    advance: (ms: number) => {
      now += ms;
    },
    tick: () => {
      for (const callback of [...intervals]) callback();
    },
  };
}

function fakeClient(options: { known?: () => boolean } = {}) {
  const calls: Array<{ name: string; input: unknown }> = [];
  const record =
    <T>(name: string, answer: (input: never) => T) =>
    async (input: never) => {
      calls.push({ name, input });
      return answer(input);
    };
  const client = {
    hello: record('hello', () => ({ kind: 'web-client' as const, scope: 'device-1' })),
    beat: record('beat', () => ({ known: options.known?.() ?? true })),
    bye: record('bye', () => undefined),
  } as unknown as ViewersClient;
  return { client, calls };
}

function fakeTarget() {
  const listeners = new Map<string, Set<() => void>>();
  return {
    addEventListener: (type: string, listener: () => void) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(listener);
    },
    removeEventListener: (type: string, listener: () => void) => {
      listeners.get(type)?.delete(listener);
    },
    fire: (type: string) => {
      for (const listener of [...(listeners.get(type) ?? [])]) listener();
    },
    count: () => [...listeners.values()].reduce((sum, set) => sum + set.size, 0),
  };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function setup(options: { known?: () => boolean; byeOnPageHide?: boolean } = {}) {
  const time = manualTimers();
  const { client, calls } = fakeClient(options);
  const target = fakeTarget();
  const toasts: string[] = [];
  const scopes: string[] = [];
  const session = new ViewerSession({
    viewerId: 'me',
    getClient: async () => client,
    describe: () => ({ name: 'Tablet', platform: 'iPadOS' }),
    applyState: vi.fn(),
    startRelay: async () => undefined,
    setDeviceScope: (scope) => scopes.push(scope),
    toast: (message) => toasts.push(message),
    target: target as unknown as Window,
    byeOnPageHide: options.byeOnPageHide,
    timers: time.timers,
  });
  const beats = () => calls.filter((call) => call.name === 'beat').map((call) => call.input);
  return { session, calls, target, toasts, scopes, time, beats };
}

function viewer(viewerId: string, deviceId: string | null, name = viewerId): Viewer {
  return {
    viewerId,
    kind: deviceId ? 'web-client' : 'host-window',
    name,
    platform: 'test',
    deviceId,
    attachedAt: 0,
    lastActiveAt: 0,
    connected: true,
  };
}

function state(viewers: Viewer[]): ViewersState {
  return { ...EMPTY_VIEWERS_STATE, viewers };
}

function acceptState(session: ViewerSession, next: ViewersState): void {
  (session as unknown as { accept(state: ViewersState): void }).accept(next);
}

describe('ViewerSession', () => {
  it('says hello at start and sets the device scope from the answer', async () => {
    const { session, calls, scopes } = setup();
    session.start();
    await flush();
    expect(calls[0]).toEqual({
      name: 'hello',
      input: { viewerId: 'me', name: 'Tablet', platform: 'iPadOS' },
    });
    expect(scopes).toEqual(['device-1']);
    expect(session.identity).toEqual({ kind: 'web-client', scope: 'device-1' });
    session.stop();
  });

  it('beats on its interval, reporting whether there was input since the last beat', async () => {
    const { session, time, beats } = setup();
    session.start();
    await flush();
    acceptState(session, { ...state([viewer('me', 'device-1')]), active: 'me' });
    time.tick();
    await flush();
    expect(beats()).toEqual([{ viewerId: 'me', active: false }]);
    // Input within 5 s of other input does not beat at once; the next beat reports it.
    session.noteInput();
    await flush();
    const afterFirstInput = beats().length;
    time.advance(500);
    session.noteInput();
    await flush();
    expect(beats().length).toBe(afterFirstInput);
    time.advance(1_500);
    time.tick();
    await flush();
    // It says how long ago the latest input was, so the host stamps the input time.
    expect(beats().at(-1)).toEqual({ viewerId: 'me', active: true, idleMs: 1_500 });
    session.stop();
  });

  it('beats at once on the first input after 5 s idle, at most once a second', async () => {
    const { session, time, beats } = setup();
    session.start();
    await flush();
    session.noteInput();
    await flush();
    expect(beats()).toEqual([{ viewerId: 'me', active: true, idleMs: 0 }]);
    acceptState(session, { ...state([viewer('me', 'device-1')]), active: 'me' });
    time.advance(5_000);
    session.noteInput();
    await flush();
    expect(beats()).toHaveLength(2);
    // Idle again but within a second of the last input beat: no extra beat.
    time.advance(5_000);
    session.noteInput();
    await flush();
    expect(beats()).toHaveLength(3);
    session.stop();
  });

  it('beats at once on input while another viewer is active, at most once a second', async () => {
    const { session, time, beats } = setup();
    session.start();
    await flush();
    session.noteInput();
    await flush();
    expect(beats()).toHaveLength(1);
    acceptState(session, {
      ...state([viewer('pc', 'device-2'), viewer('me', 'device-1')]),
      active: 'pc',
    });
    // Within 5 s of other input, yet another viewer is active: beat now.
    time.advance(1_000);
    session.noteInput();
    await flush();
    expect(beats()).toHaveLength(2);
    // Throttled to once a second.
    time.advance(400);
    session.noteInput();
    await flush();
    expect(beats()).toHaveLength(2);
    time.advance(600);
    session.noteInput();
    await flush();
    expect(beats()).toHaveLength(3);
    // Once this page is active, input within 5 s waits for the regular beat again.
    acceptState(session, {
      ...state([viewer('pc', 'device-2'), viewer('me', 'device-1')]),
      active: 'me',
    });
    time.advance(1_000);
    session.noteInput();
    await flush();
    expect(beats()).toHaveLength(3);
    session.stop();
  });

  it('sends an input beat asked for while another beat was in flight once that lands', async () => {
    const { session, time, beats } = setup();
    session.start();
    await flush();
    acceptState(session, {
      ...state([viewer('pc', 'device-2'), viewer('me', 'device-1')]),
      active: 'pc',
    });
    time.tick();
    // The regular beat is in flight (not flushed); input now must not be lost.
    time.advance(2_000);
    session.noteInput();
    await flush();
    await flush();
    expect(beats()).toEqual([
      { viewerId: 'me', active: false },
      { viewerId: 'me', active: true, idleMs: 0 },
    ]);
    session.stop();
  });

  it('hears input from the page', async () => {
    const { session, target, beats } = setup();
    session.start();
    await flush();
    target.fire('keydown');
    await flush();
    expect(beats()).toEqual([{ viewerId: 'me', active: true, idleMs: 0 }]);
    session.stop();
    await flush();
    expect(target.count()).toBe(0);
  });

  it('says hello again when the host no longer knows this page', async () => {
    let known = true;
    const { session, time, calls } = setup({ known: () => known });
    session.start();
    await flush();
    known = false;
    time.tick();
    await flush();
    await flush();
    expect(calls.filter((call) => call.name === 'hello')).toHaveLength(2);
    session.stop();
  });

  it('can leave bye to the host (the host window)', async () => {
    const { session, target, calls } = setup({ byeOnPageHide: false });
    session.start();
    await flush();
    target.fire('pagehide');
    await flush();
    expect(calls.some((call) => call.name === 'bye')).toBe(false);
    session.stop();
  });

  it('says bye on pagehide', async () => {
    const { session, target, calls } = setup();
    session.start();
    await flush();
    target.fire('pagehide');
    await flush();
    expect(calls.at(-1)).toEqual({ name: 'bye', input: { viewerId: 'me' } });
    session.stop();
  });

  it('toasts once when a new device joins, not for what was already there', () => {
    const { session, toasts } = setup();
    const accept = (next: ViewersState) =>
      (session as unknown as { accept(state: ViewersState): void }).accept(next);
    accept(state([viewer('host', null, 'Host'), viewer('me', 'device-1')]));
    expect(toasts).toEqual([]);
    accept(state([viewer('host', null), viewer('me', 'device-1'), viewer('pc', 'device-2', 'PC')]));
    expect(toasts).toEqual(['PC joined']);
    // A second window of the same device, or the device leaving and coming back, says nothing.
    accept(state([viewer('host', null), viewer('me', 'device-1'), viewer('pc2', 'device-2')]));
    accept(state([viewer('host', null), viewer('me', 'device-1')]));
    accept(state([viewer('host', null), viewer('me', 'device-1'), viewer('pc3', 'device-2')]));
    expect(toasts).toEqual(['PC joined']);
  });
});
