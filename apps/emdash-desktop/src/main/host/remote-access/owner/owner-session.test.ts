import { client, connect, memoryTransportPair, WireError, type Controller } from '@emdash/wire/rpc';
import type { LiveSource } from '@emdash/wire/rpc';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BuildIdentity } from '@core/features/client-mode/api/build-identity';
import {
  ownerHostWireContract,
  type OwnerAttachInput,
  type OwnerSessionEvent,
} from '@core/features/client-mode/api/owner-contract';
import { currentWireCaller } from '@core/primitives/wire-caller/node/caller-context';
import { createOwnerDesktopFilter } from './owner-desktop-filter';
import {
  OwnerSessions,
  type OwnerAttachedChange,
  type OwnerClientKind,
  type OwnerClock,
  type OwnerSessionDependencies,
} from './owner-session';

const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
const HOST_BUILD: BuildIdentity = { version: '1.4.0', commit: 'abc1234', dev: false };
const TASKS_TOPIC = 'desktop.tasks.taskList.list|{"projectId":"p1"}';

function manualClock() {
  let now = 1_000;
  const timers = new Map<number, () => void>();
  let nextId = 1;
  const clock: OwnerClock = {
    now: () => now,
    setTimeout: (callback) => {
      const id = nextId++;
      timers.set(id, callback);
      return id;
    },
    clearTimeout: (handle) => timers.delete(handle as number),
  };
  return {
    clock,
    advance(ms: number) {
      now += ms;
    },
    runAll() {
      const pending = [...timers.values()];
      timers.clear();
      for (const callback of pending) callback();
    },
  };
}

function fakeDesktop() {
  const source: LiveSource = {
    snapshot: () => ({ generation: 1, sequence: 1, timestamp: 0, data: { tasks: ['t1'] } }),
    subscribe: () => () => {},
  };
  const controller: Controller = {
    call: vi.fn(async (path: string) => (path === 'host.getPlatform' ? 'linux' : `ran ${path}`)),
    resolveLive: vi.fn(() => source),
    acquireLive: vi.fn(() => ({ ready: async () => source, release: async () => {} })),
  };
  return controller;
}

function attachInput(overrides: Partial<OwnerAttachInput> = {}): OwnerAttachInput {
  return {
    build: HOST_BUILD,
    clientName: 'Studio PC',
    clientPlatform: 'win32',
    takeover: false,
    ...overrides,
  };
}

function setup(
  options: {
    enabled?: boolean;
    skipBuildCheck?: boolean;
    hostUpdates?: OwnerSessionDependencies['hostUpdates'];
  } = {}
) {
  let enabled = options.enabled ?? true;
  const desktop = fakeDesktop();
  const bridge: Controller = {
    call: vi.fn(async () => undefined),
    resolveLive: () => null,
    acquireLive: () => null,
  };
  const changes: OwnerAttachedChange[] = [];
  const bridgeConnect = vi.fn(() => bridge);
  const closedConnections: string[] = [];
  const time = manualClock();
  const sessions = new OwnerSessions({
    enabled: () => enabled,
    hostBuild: async () => HOST_BUILD,
    skipBuildCheck: options.skipBuildCheck ?? false,
    hostBootId: 'boot-1',
    hostInfo: () => ({
      id: 'host-1',
      name: 'vm',
      platform: 'linux',
      arch: 'x64',
      homeDir: '/home/me',
    }),
    bridge: { connect: bridgeConnect },
    desktop: createOwnerDesktopFilter(desktop),
    hostUpdates: options.hostUpdates,
    onAttachedChanged: (change) => changes.push(change),
    onConnectionClosed: (connectionId) => closedConnections.push(connectionId),
    logger: logger as never,
    clock: time.clock,
  });

  function open(deviceId: string, kind: OwnerClientKind = 'desktop') {
    const pair = memoryTransportPair();
    const closed = vi.fn();
    pair.right.onDisconnect(closed);
    sessions.open(
      {
        deviceId,
        deviceName: `${deviceId} name`,
        context: { via: 'loopback', login: null },
        client: kind,
      },
      pair.left
    );
    const connection = connect(pair.right, { callTimeoutMs: 0 });
    const api = client(ownerHostWireContract, connection);
    const events: OwnerSessionEvent[] = [];
    const subscribed = api.session.events.subscribe(undefined, {
      onEvent: (event) => events.push(event),
    });
    return { pair, connection, api, events, closed, subscribed };
  }

  return {
    sessions,
    desktop,
    bridge,
    bridgeConnect,
    changes,
    closedConnections,
    time,
    open,
    setEnabled: (value: boolean) => {
      enabled = value;
    },
  };
}

async function wireCode(promise: Promise<unknown>): Promise<string | undefined> {
  const error = await promise.then(
    () => undefined,
    (caught: unknown) => caught
  );
  return error instanceof WireError ? error.code : error === undefined ? undefined : String(error);
}

describe('owner sessions', () => {
  afterEach(() => vi.clearAllMocks());

  it('answers nothing under desktop or bridge until attach succeeded', async () => {
    const { open, desktop, bridge, bridgeConnect } = setup();
    const { connection, api } = open('device-a');

    expect(await api.session.ping()).toEqual({ at: 1_000 });
    expect(await wireCode(connection.call('desktop.host.getPlatform', undefined))).toBe(
      'NOT_FOUND'
    );
    expect(await wireCode(connection.snapshot(TASKS_TOPIC))).toBe('NOT_FOUND');
    expect(await wireCode(connection.call('bridge.notificationOpened', {}))).toBe('NOT_FOUND');
    expect(await wireCode(connection.call('elsewhere.x', undefined))).toBe('NOT_FOUND');
    expect(desktop.call).not.toHaveBeenCalled();
    expect(desktop.acquireLive).not.toHaveBeenCalled();
    expect(bridge.call).not.toHaveBeenCalled();
    // No bridge mount exists for an unattached connection.
    expect(bridgeConnect).not.toHaveBeenCalled();
    await api.session.attach(attachInput());
    expect(bridgeConnect).toHaveBeenCalledTimes(1);
  });

  it('answers the host-update verbs before attach, even for a mismatched build', async () => {
    const request = vi.fn(async () => ({ success: true as const, data: undefined }));
    const { open, sessions } = setup({
      hostUpdates: {
        state: () => ({ status: 'downloaded', version: '1.4.1' }),
        request,
      },
    });
    const { api } = open('device-a');
    const refused = await api.session.attach(
      attachInput({ build: { version: '1.3.9', commit: 'old0000', dev: false } })
    );
    expect(refused.success).toBe(false);
    expect(sessions.attached()).toEqual([]);

    expect(await api.session.hostUpdateState()).toEqual({ status: 'downloaded', version: '1.4.1' });
    expect(await api.session.requestHostUpdate({ when: 'now' })).toEqual({
      success: true,
      data: undefined,
    });
    expect(request).toHaveBeenCalledExactlyOnceWith({ when: 'now' });
  });

  it('reports host updates as unsupported when nothing provides them', async () => {
    const { open } = setup();
    const { api } = open('device-a');
    expect(await api.session.hostUpdateState()).toEqual({ status: 'unsupported' });
    expect(await api.session.requestHostUpdate({ when: 'idle' })).toMatchObject({
      success: false,
      error: { type: 'unsupported' },
    });
  });

  it('attaches, then serves host-served desktop paths only', async () => {
    const { open, desktop, changes, sessions } = setup();
    const { connection, api } = open('device-a');

    const result = await api.session.attach(attachInput());
    expect(result).toEqual({
      success: true,
      data: {
        sessionId: expect.any(String),
        hostBootId: 'boot-1',
        brainEpoch: 0,
        build: HOST_BUILD,
        host: { id: 'host-1', name: 'vm', platform: 'linux', arch: 'x64', homeDir: '/home/me' },
      },
    });
    expect(changes).toHaveLength(1);
    expect(changes[0]?.joined).toMatchObject({ deviceId: 'device-a', clientName: 'Studio PC' });
    expect(sessions.attached()).toEqual([
      expect.objectContaining({ deviceId: 'device-a', since: 1_000, client: 'desktop' }),
    ]);

    expect(await connection.call('desktop.host.getPlatform', undefined)).toBe('linux');
    const snapshot = await connection.snapshot(TASKS_TOPIC);
    expect(snapshot.data).toEqual({ tasks: ['t1'] });
    expect(desktop.acquireLive).toHaveBeenCalledWith('tasks.taskList.list|{"projectId":"p1"}');
    expect(await wireCode(connection.call('desktop.host.openExternal', 'https://x'))).toBe(
      'NOT_FOUND'
    );
    expect(await wireCode(connection.call('desktop.browser.registerSession', {}))).toBe(
      'NOT_FOUND'
    );
    expect(await api.session.hostUpdateState()).toEqual({ status: 'unsupported' });

    // A second attach on the same connection returns the same session.
    const again = await api.session.attach(attachInput());
    expect(again.success && result.success && again.data.sessionId).toBe(
      result.success && result.data.sessionId
    );
    expect(changes).toHaveLength(1);
  });

  it('refuses a different build and stays unattached', async () => {
    const { open, sessions } = setup();
    const { connection, api } = open('device-a');
    const result = await api.session.attach(
      attachInput({ build: { version: '1.4.0', commit: 'fff9999', dev: false } })
    );
    expect(result).toEqual({
      success: false,
      error: { type: 'build-mismatch', host: HOST_BUILD },
    });
    expect(sessions.attached()).toEqual([]);
    expect(await wireCode(connection.call('desktop.host.getPlatform', undefined))).toBe(
      'NOT_FOUND'
    );
  });

  it('lets a development host skip the build check', async () => {
    const { open } = setup({ skipBuildCheck: true });
    const { api } = open('device-a');
    const result = await api.session.attach(
      attachInput({ build: { version: '9.9.9', commit: null, dev: true } })
    );
    expect(result.success).toBe(true);
  });

  it('answers owner-disabled while owner access is off', async () => {
    const { open } = setup({ enabled: false });
    const { api } = open('device-a');
    expect(await api.session.attach(attachInput())).toEqual({
      success: false,
      error: { type: 'owner-disabled' },
    });
  });

  it('serves two devices at once, never answering busy', async () => {
    const { open, sessions, changes } = setup();
    const first = open('device-a');
    await first.subscribed;
    await first.api.session.attach(attachInput({ clientName: 'Laptop' }));
    const second = open('device-b');
    await second.subscribed;
    const result = await second.api.session.attach(attachInput({ clientName: 'Desk' }));
    expect(result.success).toBe(true);

    expect(sessions.attached().map((owner) => owner.deviceId)).toEqual(['device-a', 'device-b']);
    expect(await first.connection.call('desktop.host.getPlatform', undefined)).toBe('linux');
    expect(await second.connection.call('desktop.host.getPlatform', undefined)).toBe('linux');
    expect(changes.map((change) => change.attached.length)).toEqual([1, 2]);
    expect(first.events).toEqual([]);
    expect(first.closed).not.toHaveBeenCalled();
  });

  it('ignores takeover: the attached client is not superseded', async () => {
    const { open, sessions, time } = setup();
    const first = open('device-a');
    await first.subscribed;
    await first.api.session.attach(attachInput());
    const second = open('device-b');
    expect((await second.api.session.attach(attachInput({ takeover: true }))).success).toBe(true);
    time.runAll();
    expect(first.events).toEqual([]);
    expect(first.closed).not.toHaveBeenCalled();
    expect(sessions.attached()).toHaveLength(2);
  });

  it('closes an older desktop connection of the same device quietly on re-attach', async () => {
    const { open, sessions, changes } = setup();
    const stale = open('device-a');
    await stale.subscribed;
    await stale.api.session.attach(attachInput());
    const fresh = open('device-a');
    const result = await fresh.api.session.attach(attachInput());
    expect(result.success).toBe(true);
    expect(stale.closed).toHaveBeenCalled();
    expect(stale.events).toEqual([]);
    expect(sessions.connectionCount('device-a')).toBe(1);
    // Joined before the old one left: the device never counted as detached.
    expect(changes.map((change) => change.attached.length)).toEqual([1, 2, 1]);
    expect(changes.at(-1)?.left?.deviceId).toBe('device-a');
    expect(sessions.isAttached('device-a')).toBe(true);
    expect(await fresh.connection.call('desktop.host.getPlatform', undefined)).toBe('linux');
  });

  it('lets two web connections of one device coexist', async () => {
    const { open, sessions } = setup();
    const tabOne = open('device-a', 'web');
    const tabTwo = open('device-a', 'web');
    await tabOne.api.session.attach(attachInput());
    await tabTwo.api.session.attach(attachInput());
    expect(tabOne.closed).not.toHaveBeenCalled();
    expect(sessions.attached().map((owner) => owner.client)).toEqual(['web', 'web']);
    expect(await tabOne.connection.call('desktop.host.getPlatform', undefined)).toBe('linux');
    expect(await tabTwo.connection.call('desktop.host.getPlatform', undefined)).toBe('linux');
  });

  it('keeps serving the other client when one detaches', async () => {
    const { open, sessions, changes, closedConnections } = setup();
    const a = open('device-a');
    const b = open('device-b', 'web');
    await a.api.session.attach(attachInput());
    await b.api.session.attach(attachInput());
    a.pair.disconnect();
    await vi.waitFor(() => expect(sessions.attached()).toHaveLength(1));
    expect(changes.at(-1)?.left).toMatchObject({ deviceId: 'device-a' });
    expect(closedConnections).toHaveLength(1);
    expect(sessions.isAttached('device-a')).toBe(false);
    expect(sessions.isAttached('device-b')).toBe(true);
    expect(await b.connection.call('desktop.host.getPlatform', undefined)).toBe('linux');
  });

  it('runs desktop and bridge calls as the calling connection', async () => {
    const { open, desktop, bridge, closedConnections } = setup();
    const seen: unknown[] = [];
    vi.mocked(desktop.call).mockImplementation(async () => {
      seen.push(currentWireCaller());
      return 'linux';
    });
    vi.mocked(bridge.call).mockImplementation(async () => {
      seen.push(currentWireCaller());
      return undefined;
    });
    const a = open('device-a', 'web');
    const attached = await a.api.session.attach(attachInput());
    await a.connection.call('desktop.host.getPlatform', undefined);
    await a.connection.call('bridge.notificationOpened', {});
    const caller = {
      kind: 'owner',
      connectionId: expect.any(String),
      sessionId: attached.success ? attached.data.sessionId : 'none',
      deviceId: 'device-a',
      deviceName: 'device-a name',
      client: 'web',
    };
    expect(seen).toEqual([caller, caller]);
    // Session calls carry no caller.
    expect(currentWireCaller()).toBeUndefined();
    a.pair.disconnect();
    await vi.waitFor(() => expect(closedConnections).toHaveLength(1));
    expect(closedConnections[0]).toBe((seen[0] as { connectionId: string }).connectionId);
  });

  it('detaches when the attached connection drops', async () => {
    const { open, sessions, changes } = setup();
    const { api, pair } = open('device-a');
    await api.session.attach(attachInput());
    pair.disconnect();
    await vi.waitFor(() => expect(sessions.attached()).toEqual([]));
    expect(changes.at(-1)?.attached).toEqual([]);
    expect(changes.at(-1)?.left).toMatchObject({ deviceId: 'device-a' });
    expect(sessions.connectionCount('device-a')).toBe(0);
  });

  it('closes a device on request and detaches it', async () => {
    const { open, sessions } = setup();
    const a = open('device-a');
    const b = open('device-b');
    await a.api.session.attach(attachInput());
    await b.api.session.attach(attachInput());
    sessions.closeDevice('device-a');
    expect(a.closed).toHaveBeenCalled();
    expect(b.closed).not.toHaveBeenCalled();
    expect(sessions.attached().map((owner) => owner.deviceId)).toEqual(['device-b']);
    sessions.closeAll();
    expect(b.closed).toHaveBeenCalled();
    expect(sessions.attached()).toEqual([]);
  });

  it('tells every attached client the host is quitting', async () => {
    const { open, sessions } = setup();
    const a = open('device-a');
    const b = open('device-b', 'web');
    const idle = open('device-c');
    await Promise.all([a.subscribed, b.subscribed, idle.subscribed]);
    await a.api.session.attach(attachInput());
    await b.api.session.attach(attachInput());
    sessions.notifyHostQuitting('update');
    await vi.waitFor(() => expect(a.events).toEqual([{ type: 'host-quitting', reason: 'update' }]));
    await vi.waitFor(() => expect(b.events).toEqual([{ type: 'host-quitting', reason: 'update' }]));
    expect(idle.events).toEqual([]);
  });
});
