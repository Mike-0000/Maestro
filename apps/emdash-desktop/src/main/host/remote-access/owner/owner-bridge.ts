import type { Logger } from '@emdash/shared/logger';
import { createEventStreamHost, type EventStreamHost } from '@emdash/wire/live';
import { createController, type Controller } from '@emdash/wire/rpc';
import { ownerBridgeContract } from '@core/features/client-mode/api/owner-contract';
import type { ViewersService } from '@core/features/viewers/node/viewers-service';
import { currentWireCaller } from '@core/primitives/wire-caller/node/caller-context';
import type {
  EmitNotificationDelivery,
  NotificationSink,
} from '@core/services/notifications/api/ports';
import type { ExternalOpener, ExternalOpenHint } from '@main/host/external-opener';

// Effects the host would have had on its own screen that also, or instead, belong on an owner
// client's screen while clients are attached: OS notification banners and "open this in a
// browser" (OAuth sign-in). Nothing here is installed until the first owner session attaches,
// and everything is put back when the last one detaches.
//
// - Banners show on the host (its own sink) and on every attached client.
// - An external open goes to the client that asked (the Wire caller); a request from the host
//   itself goes to the host's own browser when the host is attended and its window is the active
//   viewer (or no client viewer is around), else to the client the developer used last.
// - A banner click is stamped with the viewer bound to the connection it came from, so only that
//   device navigates.

/** The sink id the notification service delivers OS banners to. */
const SYSTEM_SINK_ID = 'system';

/** What the bridge reads from the viewers domain. */
export type OwnerBridgeViewers = Pick<
  ViewersService,
  'headless' | 'viewerOfConnection' | 'activeOwnerViewer' | 'hostWindowViewerId' | 'activeViewerId'
>;

export type OwnerBridgeDependencies = {
  notifications: {
    registerSink(sink: NotificationSink): () => void;
    emitDelivery: EmitNotificationDelivery;
  };
  /**
   * Builds the host's own banner sink: it keeps showing banners on this computer while clients
   * are attached, and is put back alone when the last one detaches (registering the bridge's
   * sink under the same id replaced it).
   */
  createSystemSink?: (emitDelivery: EmitNotificationDelivery) => NotificationSink;
  /** Opens a URL in this computer's browser. */
  defaultOpener: ExternalOpener;
  setExternalOpener(opener: ExternalOpener | undefined): void;
  viewers: OwnerBridgeViewers;
  logger: Logger;
};

export type OwnerBridge = {
  /** The `bridge.*` mount of one owner connection; callers gate it on an attached session. */
  connect(connectionId: string): Controller;
  /** Routes banners and browser opens to the owner clients too. Idempotent. */
  install(): void;
  /** Puts the host's own banner sink and opener back. Idempotent. */
  uninstall(): void;
  dispose(): Promise<void>;
};

type BridgeLink = {
  notifications: EventStreamHost<typeof ownerBridgeContract.notifications>;
  externalOpenRequests: EventStreamHost<typeof ownerBridgeContract.externalOpenRequests>;
};

export function createOwnerBridge(deps: OwnerBridgeDependencies): OwnerBridge {
  const links = new Map<string, BridgeLink>();
  let removeSink: (() => void) | undefined;
  let hostSink: NotificationSink | undefined;

  // Bound: the service's `emitDelivery` is a method that reads `this`.
  const emitDelivery: EmitNotificationDelivery = (event) => deps.notifications.emitDelivery(event);
  const ownHostSink = (): NotificationSink | undefined =>
    (hostSink ??= deps.createSystemSink?.(emitDelivery));

  const bridgeSink: NotificationSink = {
    id: SYSTEM_SINK_ID,
    async deliver(batch) {
      const { notification, summary } = batch;
      for (const link of links.values()) {
        link.notifications.emit(undefined, {
          notificationId: notification.id,
          groupKey: notification.groupKey,
          title: summary.title,
          body: summary.body,
          target: notification.target,
        });
      }
      try {
        await ownHostSink()?.deliver(batch);
      } catch (error) {
        deps.logger.warn('Host banner failed', { error: String(error) });
      }
    },
  };

  /** The connection a browser open goes to, or null for this computer's own browser. */
  function openTarget(): string | null {
    const caller = currentWireCaller();
    if (caller && links.has(caller.connectionId)) return caller.connectionId;
    const owner = deps.viewers.activeOwnerViewer();
    const ownerConnection = owner && links.has(owner.connectionId) ? owner.connectionId : null;
    if (ownerConnection === null) return null;
    if (deps.viewers.headless) return ownerConnection;
    const hostViewer = deps.viewers.hostWindowViewerId();
    if (hostViewer !== null && deps.viewers.activeViewerId() === hostViewer) return null;
    return ownerConnection;
  }

  const opener: ExternalOpener = async (url: string, hint?: ExternalOpenHint) => {
    const target = openTarget();
    const link = target === null ? undefined : links.get(target);
    if (!link) return deps.defaultOpener(url, hint);
    const parsed = parseBrowserUrl(url);
    if (!parsed) throw new Error('Only http and https addresses are opened on the client');
    const loopbackPort = hint?.loopbackPort ?? loopbackPortOf(parsed);
    link.externalOpenRequests.emit(undefined, {
      url,
      ...(loopbackPort !== undefined ? { loopbackPort } : {}),
    });
  };

  function connect(connectionId: string): Controller {
    const link: BridgeLink = {
      notifications: createEventStreamHost(ownerBridgeContract.notifications),
      externalOpenRequests: createEventStreamHost(ownerBridgeContract.externalOpenRequests),
    };
    links.set(connectionId, link);
    const controller = createController(ownerBridgeContract, {
      notifications: link.notifications,
      notificationOpened: ({ notificationId, target }) => {
        // The click happened on this client; the host's window logic reacts to the same delivery
        // event a banner click on this computer would have raised, addressed to this client's
        // page so no other device navigates.
        const viewerId = deps.viewers.viewerOfConnection(connectionId);
        deps.notifications.emitDelivery({
          type: 'open',
          notificationId,
          target,
          ...(viewerId ? { viewerId } : {}),
        });
      },
      externalOpenRequests: link.externalOpenRequests,
    });
    return {
      call: (path, input, meta) => controller.call(path, input, meta),
      resolveLive: (topic) => controller.resolveLive(topic),
      acquireLive: (topic) => controller.acquireLive(topic),
      async dispose() {
        if (links.get(connectionId) === link) links.delete(connectionId);
        link.notifications.dispose();
        link.externalOpenRequests.dispose();
        await controller.dispose?.();
      },
    };
  }

  function uninstall(): void {
    if (!removeSink) return;
    removeSink();
    removeSink = undefined;
    const own = ownHostSink();
    if (own) deps.notifications.registerSink(own);
    deps.setExternalOpener(undefined);
    deps.logger.info('Owner bridge removed');
  }

  return {
    connect,
    install() {
      if (removeSink) return;
      removeSink = deps.notifications.registerSink(bridgeSink);
      deps.setExternalOpener(opener);
      deps.logger.info('Owner bridge installed');
    },
    uninstall,
    async dispose() {
      uninstall();
      for (const link of links.values()) {
        link.notifications.dispose();
        link.externalOpenRequests.dispose();
      }
      links.clear();
    },
  };
}

function parseBrowserUrl(url: string): URL | undefined {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function isLoopbackHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/gu, '');
  return (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === '::1' ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/u.test(host)
  );
}

function loopbackPortOf(url: URL): number | undefined {
  if (!isLoopbackHostname(url.hostname)) return undefined;
  if (url.port) return Number(url.port);
  return url.protocol === 'https:' ? 443 : 80;
}
