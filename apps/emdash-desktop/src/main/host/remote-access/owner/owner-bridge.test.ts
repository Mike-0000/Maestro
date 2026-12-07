import { client, connect, memoryTransportPair, serve } from '@emdash/wire/rpc';
import { describe, expect, it, vi } from 'vitest';
import { ownerBridgeContract } from '@core/features/client-mode/api/owner-contract';
import {
  runWithWireCaller,
  type WireCaller,
} from '@core/primitives/wire-caller/node/caller-context';
import type { NotificationSink } from '@core/services/notifications/api/ports';
import type {
  AppNotification,
  NotificationDeliveryEvent,
} from '@core/services/notifications/api/schemas';
import type { ExternalOpener } from '@main/host/external-opener';
import { createOwnerBridge, type OwnerBridgeViewers } from './owner-bridge';

const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };

/**
 * Shaped like `NotificationService`: `emitDelivery` is a prototype method that reads `this`, so
 * passing it unbound fails here the way it would in the app.
 */
class FakeNotifications {
  readonly sinks = new Map<string, NotificationSink>();
  readonly delivered: NotificationDeliveryEvent[] = [];
  readonly registerSink = vi.fn((sink: NotificationSink) => {
    this.sinks.set(sink.id, sink);
    return () => this.sinks.delete(sink.id);
  });

  emitDelivery(event: NotificationDeliveryEvent): void {
    this.delivered.push(event);
  }
}

const notification = {
  id: 'n1',
  groupKey: 'g1',
  title: 'raw title',
  body: 'raw body',
  target: { kind: 'task', projectId: 'p', taskId: 't' },
} as unknown as AppNotification;

function caller(connectionId: string): WireCaller {
  return {
    kind: 'owner',
    connectionId,
    sessionId: `session-${connectionId}`,
    deviceId: `device-${connectionId}`,
    client: 'desktop',
  };
}

function setup(viewerState: Partial<OwnerBridgeViewers> = {}) {
  const notifications = new FakeNotifications();
  const hostSink: NotificationSink = { id: 'system', deliver: vi.fn() };
  notifications.sinks.set('system', hostSink);
  let opener: ExternalOpener | undefined;
  const createSystemSink = vi.fn(() => hostSink);
  const defaultOpener = vi.fn<ExternalOpener>(async () => {});
  const viewers: OwnerBridgeViewers = {
    headless: false,
    viewerOfConnection: (connectionId) => `viewer-${connectionId}`,
    activeOwnerViewer: () => null,
    hostWindowViewerId: () => 'host-viewer',
    activeViewerId: () => null,
    ...viewerState,
  };
  const bridge = createOwnerBridge({
    notifications,
    createSystemSink,
    defaultOpener,
    setExternalOpener: (next) => {
      opener = next;
    },
    viewers,
    logger: logger as never,
  });
  function link(connectionId: string) {
    const pair = memoryTransportPair();
    const controller = bridge.connect(connectionId);
    serve(pair.left, controller);
    const api = client(ownerBridgeContract, connect(pair.right));
    const banners: unknown[] = [];
    const opens: unknown[] = [];
    const ready = Promise.all([
      api.notifications.subscribe(undefined, { onEvent: (event) => banners.push(event) }),
      api.externalOpenRequests.subscribe(undefined, { onEvent: (event) => opens.push(event) }),
    ]);
    return { api, banners, opens, ready, controller };
  }
  return {
    bridge,
    notifications,
    hostSink,
    createSystemSink,
    defaultOpener,
    link,
    opener: () => opener,
  };
}

describe('owner bridge', () => {
  it('touches nothing until installed', () => {
    const { notifications, opener, createSystemSink, link } = setup();
    link('c1');
    expect(notifications.registerSink).not.toHaveBeenCalled();
    expect(opener()).toBeUndefined();
    expect(createSystemSink).not.toHaveBeenCalled();
  });

  it('sends banners to the host and every client while installed, and gives them back after', async () => {
    const { bridge, notifications, hostSink, createSystemSink, link } = setup();
    const one = link('c1');
    const two = link('c2');
    await Promise.all([one.ready, two.ready]);

    bridge.install();
    bridge.install();
    expect(notifications.registerSink).toHaveBeenCalledTimes(1);
    const batch = {
      notification,
      items: [notification],
      summary: { title: 'Agent done', body: 'All good (2 notifications)' },
    };
    await notifications.sinks.get('system')!.deliver(batch);
    const banner = {
      notificationId: 'n1',
      groupKey: 'g1',
      title: 'Agent done',
      body: 'All good (2 notifications)',
      target: { kind: 'task', projectId: 'p', taskId: 't' },
    };
    await vi.waitFor(() => expect(one.banners).toEqual([banner]));
    await vi.waitFor(() => expect(two.banners).toEqual([banner]));
    expect(hostSink.deliver).toHaveBeenCalledExactlyOnceWith(batch);

    bridge.uninstall();
    bridge.uninstall();
    expect(createSystemSink).toHaveBeenCalledTimes(1);
    expect(notifications.sinks.get('system')).toBe(hostSink);
  });

  it('stops sending to a client whose connection went away', async () => {
    const { bridge, notifications, link } = setup();
    const gone = link('c1');
    const kept = link('c2');
    await Promise.all([gone.ready, kept.ready]);
    await gone.controller.dispose?.();
    bridge.install();
    await notifications.sinks.get('system')!.deliver({
      notification,
      items: [],
      summary: { title: 't', body: 'b' },
    });
    await vi.waitFor(() => expect(kept.banners).toHaveLength(1));
    expect(gone.banners).toEqual([]);
  });

  it("stamps a client's click with the viewer of its connection", async () => {
    const { notifications, link } = setup();
    const target = { kind: 'task' as const, projectId: 'p', taskId: 't' };
    await link('c1').api.notificationOpened({ notificationId: 'n1', target });
    expect(notifications.delivered).toEqual([
      { type: 'open', notificationId: 'n1', target, viewerId: 'viewer-c1' },
    ]);
  });

  it('leaves a click unaddressed when the connection has no viewer yet', async () => {
    const { notifications, link } = setup({ viewerOfConnection: () => null });
    const target = { kind: 'none' as const };
    await link('c1').api.notificationOpened({ notificationId: 'n1', target });
    expect(notifications.delivered).toEqual([{ type: 'open', notificationId: 'n1', target }]);
  });

  it('gives the host banner sink a working delivery callback', () => {
    const notifications = new FakeNotifications();
    let emitFromBanner: ((event: NotificationDeliveryEvent) => void) | undefined;
    const bridge = createOwnerBridge({
      notifications,
      createSystemSink: (emitDelivery) => {
        emitFromBanner = emitDelivery;
        return { id: 'system', deliver: vi.fn() };
      },
      defaultOpener: async () => {},
      setExternalOpener: () => {},
      viewers: {
        headless: false,
        viewerOfConnection: () => null,
        activeOwnerViewer: () => null,
        hostWindowViewerId: () => null,
        activeViewerId: () => null,
      },
      logger: logger as never,
    });
    bridge.install();
    bridge.uninstall();

    // A click on a banner after the owners left: the callback runs detached from its object.
    const click = emitFromBanner!;
    const target = { kind: 'none' as const };
    expect(() => click({ type: 'open', notificationId: 'n2', target })).not.toThrow();
    expect(notifications.delivered).toEqual([{ type: 'open', notificationId: 'n2', target }]);
  });

  it('routes a browser open to the calling client, with the loopback port', async () => {
    const { bridge, opener, link, defaultOpener } = setup();
    const one = link('c1');
    const two = link('c2');
    await Promise.all([one.ready, two.ready]);

    bridge.install();
    const open = opener()!;
    await runWithWireCaller(caller('c2'), async () => {
      await open('https://auth.example.com/authorize?x=1', { loopbackPort: 51234 });
      await open('http://localhost:5173/');
      await open('https://example.com/');
      await expect(open('file:///etc/passwd')).rejects.toThrow();
      await expect(open('not a url')).rejects.toThrow();
    });
    await vi.waitFor(() => expect(two.opens).toHaveLength(3));
    expect(two.opens).toEqual([
      { url: 'https://auth.example.com/authorize?x=1', loopbackPort: 51234 },
      { url: 'http://localhost:5173/', loopbackPort: 5173 },
      { url: 'https://example.com/' },
    ]);
    expect(one.opens).toEqual([]);
    expect(defaultOpener).not.toHaveBeenCalled();

    bridge.uninstall();
    expect(opener()).toBeUndefined();
  });

  it('routes a host-side open to the active owner viewer when the host window is not active', async () => {
    const { bridge, opener, link, defaultOpener } = setup({
      activeOwnerViewer: () => ({ viewerId: 'v1', connectionId: 'c1', deviceId: 'd1' }),
      activeViewerId: () => 'v1',
    });
    const one = link('c1');
    await one.ready;
    bridge.install();
    await opener()!('https://example.com/');
    await vi.waitFor(() => expect(one.opens).toEqual([{ url: 'https://example.com/' }]));
    expect(defaultOpener).not.toHaveBeenCalled();
  });

  it('opens on the host when its window is the active viewer, or no owner viewer exists', async () => {
    const active = setup({
      activeOwnerViewer: () => ({ viewerId: 'v1', connectionId: 'c1', deviceId: 'd1' }),
      activeViewerId: () => 'host-viewer',
    });
    const one = active.link('c1');
    await one.ready;
    active.bridge.install();
    await active.opener()!('https://example.com/a', { loopbackPort: 4000 });
    expect(active.defaultOpener).toHaveBeenCalledWith('https://example.com/a', {
      loopbackPort: 4000,
    });
    expect(one.opens).toEqual([]);

    const none = setup();
    none.link('c1');
    none.bridge.install();
    await none.opener()!('https://example.com/b');
    expect(none.defaultOpener).toHaveBeenCalledWith('https://example.com/b', undefined);
  });

  it('on a headless host opens on the active owner even when the host window is active', async () => {
    const { bridge, opener, link, defaultOpener } = setup({
      headless: true,
      activeOwnerViewer: () => ({ viewerId: 'v1', connectionId: 'c1', deviceId: 'd1' }),
      activeViewerId: () => 'host-viewer',
    });
    const one = link('c1');
    await one.ready;
    bridge.install();
    await opener()!('https://example.com/');
    await vi.waitFor(() => expect(one.opens).toHaveLength(1));
    expect(defaultOpener).not.toHaveBeenCalled();
  });
});
