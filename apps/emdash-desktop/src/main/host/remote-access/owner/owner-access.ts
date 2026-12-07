import { randomUUID } from 'node:crypto';
import { err, ok, type Result, type Unsubscribe } from '@emdash/shared';
import type { Logger } from '@emdash/shared/logger';
import type { Controller, WireTransport } from '@emdash/wire/rpc';
import type { BuildIdentity } from '@core/features/client-mode/api/build-identity';
import type { OwnerHostInfo } from '@core/features/client-mode/api/owner-contract';
import type {
  RemoteAccessError,
  RemoteAccessOwnerAccess,
  RemoteAccessOwnerSettingsPatch,
  RemoteAccessPairing,
} from '@core/features/remote-access/api/contract';
import { viewersService } from '@core/features/viewers/node/viewers-service';
import type {
  EmitNotificationDelivery,
  NotificationSink,
} from '@core/services/notifications/api/ports';
import type { ExternalOpener } from '@main/host/external-opener';
import type { RemoteDevice, RemoteDeviceStore, RemoteOwnerAccessSettings } from '../device-store';
import type { RemoteAccessRoute, RemoteAccessUpgradeRoute } from '../http-server';
import { PairingCodes } from '../pairing';
import { evaluateOwnerPolicy, type OwnerRequestContext } from './owner-auth';
import { createOwnerBridge, type OwnerBridgeViewers } from './owner-bridge';
import { createOwnerDesktopFilter } from './owner-desktop-filter';
import { createOwnerPairingRoute, ensureOwnerSetupToken } from './owner-pairing-route';
import {
  OwnerSessions,
  systemOwnerClock,
  type OwnerClientKind,
  type OwnerClock,
  type OwnerSessionDependencies,
} from './owner-session';
import {
  createOwnerUpgradeGate,
  createOwnerWireRoute,
  type OwnerUpgradeGate,
} from './owner-upgrade';
import { createOwnerTunnelRoute } from './tunnel-endpoint';
import { createWebClientRoutes } from './web-client-routes';

// The owner tier of remote access: a client-mode Maestro on another computer driving this app as
// its own. Everything here is inert until the person turns owner access on (it is off by default
// and stored in `remote-access.json`) and an owner device pairs and attaches:
//
// - the routes and upgrade routes return false while it is off, so the listener answers 404;
// - the notification sink and external opener are touched only on attach;
// - the setup-token file is created only once owner access is on.
//
// Any number of owner connections may be attached at once (desktop clients and browsers, from
// one or many devices); the host's own window keeps running alongside them. Which renderer runs
// the conductor is the viewers domain's brain lease, not this tier's concern.

/** Changes every time this process starts; an owner client reloads when it sees a new one. */
const HOST_BOOT_ID = randomUUID();

export type OwnerAccessDependencies = {
  store: RemoteDeviceStore;
  /** Directory for the setup-token file (the app's data directory). */
  dataDirectory: string;
  hostInfo(): OwnerHostInfo;
  /** Resolved on first attach, not at startup. */
  hostBuild(): Promise<BuildIdentity>;
  skipBuildCheck: boolean;
  /** The controller the app's own window is served by. */
  desktopController: Controller;
  notifications: {
    registerSink(sink: NotificationSink): () => void;
    emitDelivery: EmitNotificationDelivery;
  };
  /** The host's own banner sink: kept showing while clients attach, alone again after. */
  createSystemSink?: (emitDelivery: EmitNotificationDelivery) => NotificationSink;
  /** This computer's own browser. */
  defaultOpener: ExternalOpener;
  setExternalOpener(opener: ExternalOpener | undefined): void;
  /** The host's viewers (the singleton when omitted): routing, and connections that went away. */
  viewers?: OwnerAccessViewers;
  /** Something the status shows changed. */
  onChanged(): void;
  logger: Logger;
  /** The host's updater for `session.hostUpdateState` / `requestHostUpdate`; unsupported without. */
  hostUpdates?: OwnerSessionDependencies['hostUpdates'];
  clock?: OwnerClock;
  hostBootId?: string;
  /** Where the web client's files are; without it, web clients are never served. */
  webClient?: { rendererRoot: string; bootRoot: string };
};

/** What the owner tier tells the viewers domain, besides what the bridge reads. */
export type OwnerAccessViewers = OwnerBridgeViewers & {
  /** A connection closed; its viewers get the reconnect grace. */
  connectionClosed(connectionId: string): void;
  /** The device was revoked or signed out: its viewers go at once, no grace. */
  dropDevice(deviceId: string): void;
  /** Owner access went off: every owner viewer goes at once. */
  dropAllOwners(): void;
};

/** What the tunnel endpoint (`tunnel-endpoint.ts`) needs from the owner tier. */
export type OwnerTunnelAccess = {
  enabled(): boolean;
  gate: OwnerUpgradeGate;
  /** The device holds at least one attached owner session. */
  isAttached(deviceId: string): boolean;
  /**
   * Registers something to close when the device is revoked, its last attached session ends,
   * owner access is turned off or narrowed past `context`, or the tier is disposed.
   */
  track(deviceId: string, context: OwnerRequestContext, close: () => void): Unsubscribe;
};

export type OwnerAccess = {
  /** HTTP routes: `/api/owner/pair` and `/api/owner/pairing-code`. */
  readonly routes: readonly RemoteAccessRoute[];
  /** Upgrade routes: `/owner/wire` and `/owner/tunnel`. */
  readonly upgradeRoutes: readonly RemoteAccessUpgradeRoute[];
  readonly operations: {
    setOwnerAccess(patch: RemoteAccessOwnerSettingsPatch): Promise<Result<void, RemoteAccessError>>;
    createOwnerPairingCode(): Promise<Result<RemoteAccessPairing, RemoteAccessError>>;
    cancelOwnerPairingCode(): void;
  };
  readonly tunnels: OwnerTunnelAccess;
  status(): RemoteAccessOwnerAccess;
  /** Live owner sockets the device holds (Wire links and tunnels). */
  connectionCount(deviceId: string): number;
  /** Closes the device's Wire links and tunnels (revocation). */
  closeDevice(deviceId: string): void;
  /** Closes every owner socket (the listener is stopping); viewers keep the reconnect grace. */
  closeAll(): void;
  notifyHostQuitting(reason: 'update' | 'quit'): void;
  dispose(): Promise<void>;
};

type TrackedResource = { deviceId: string; context: OwnerRequestContext; close: () => void };

export function createOwnerAccess(deps: OwnerAccessDependencies): OwnerAccess {
  const clock = deps.clock ?? systemOwnerClock;
  const settings = (): RemoteOwnerAccessSettings => deps.store.current().ownerAccess;
  const enabled = (): boolean => settings().enabled;
  const pairing = new PairingCodes(() => clock.now());
  let pairingExpiry: unknown;
  const tracked = new Set<TrackedResource>();

  const viewers = deps.viewers ?? viewersService;
  const bridge = createOwnerBridge({
    notifications: deps.notifications,
    createSystemSink: deps.createSystemSink,
    defaultOpener: deps.defaultOpener,
    setExternalOpener: deps.setExternalOpener,
    viewers,
    logger: deps.logger,
  });
  const sessions = new OwnerSessions({
    enabled,
    hostBuild: deps.hostBuild,
    skipBuildCheck: deps.skipBuildCheck,
    hostBootId: deps.hostBootId ?? HOST_BOOT_ID,
    hostInfo: deps.hostInfo,
    bridge,
    desktop: createOwnerDesktopFilter(deps.desktopController),
    hostUpdates: deps.hostUpdates,
    onAttachedChanged: ({ attached, left }) => {
      if (attached.length > 0) bridge.install();
      else bridge.uninstall();
      // A device's tunnels live as long as it has an attached session.
      if (left && !attached.some((owner) => owner.deviceId === left.deviceId)) {
        closeTracked((resource) => resource.deviceId === left.deviceId);
      }
      deps.onChanged();
    },
    onConnectionClosed: (connectionId) => viewers.connectionClosed(connectionId),
    logger: deps.logger,
    clock,
  });
  const gate = createOwnerUpgradeGate({ store: deps.store, settings, logger: deps.logger });
  const openOwnerConnection =
    (client: OwnerClientKind) =>
    (
      { device, context }: { device: RemoteDevice; context: OwnerRequestContext },
      transport: WireTransport
    ): void => {
      sessions.open({ deviceId: device.id, deviceName: device.name, context, client }, transport);
      transport.onDisconnect(() => deps.onChanged());
      deps.onChanged();
    };
  const web = deps.webClient
    ? createWebClientRoutes({
        store: deps.store,
        pairing,
        settings,
        hostInfo: () => {
          const info = deps.hostInfo();
          return { hostId: info.id, hostName: info.name };
        },
        hostBuild: deps.hostBuild,
        rendererRoot: deps.webClient.rendererRoot,
        bootRoot: deps.webClient.bootRoot,
        onPaired: () => deps.onChanged(),
        onConnection: openOwnerConnection('web'),
        onSignedOut: (deviceId) => {
          closeDevice(deviceId);
          deps.onChanged();
        },
        logger: deps.logger,
      })
    : undefined;
  const tunnels: OwnerTunnelAccess = {
    enabled,
    gate,
    isAttached: (deviceId) => sessions.isAttached(deviceId),
    track(deviceId, context, close) {
      const resource: TrackedResource = { deviceId, context, close };
      tracked.add(resource);
      return () => tracked.delete(resource);
    },
  };

  if (enabled()) void prepareSetupToken();

  async function prepareSetupToken(): Promise<void> {
    try {
      await ensureOwnerSetupToken(deps.dataDirectory);
    } catch (error) {
      deps.logger.warn('Could not create the owner setup token', { error: String(error) });
    }
  }

  function issueCode(): RemoteAccessPairing {
    const issued = pairing.issue();
    clock.clearTimeout(pairingExpiry);
    pairingExpiry = clock.setTimeout(() => deps.onChanged(), issued.expiresAt - clock.now() + 50);
    deps.onChanged();
    return issued;
  }

  function closeTracked(predicate: (resource: TrackedResource) => boolean): void {
    for (const resource of [...tracked]) {
      if (!predicate(resource)) continue;
      tracked.delete(resource);
      try {
        resource.close();
      } catch {
        // Already closed.
      }
    }
  }

  /** Revocation or sign-out: the device's sockets, tunnels and viewers all go now. */
  function closeDevice(deviceId: string): void {
    sessions.closeDevice(deviceId);
    closeTracked((resource) => resource.deviceId === deviceId);
    viewers.dropDevice(deviceId);
  }

  /**
   * Closes every owner socket and tunnel. With `dropViewers` (owner access off, disposal) their
   * viewers go at once; without (the listener restarting) clients keep the reconnect grace.
   */
  function closeAll(options: { dropViewers: boolean }): void {
    sessions.closeAll();
    closeTracked(() => true);
    if (options.dropViewers) viewers.dropAllOwners();
  }

  /** Closes what the current settings no longer admit. */
  function enforceSettings(): void {
    const current = settings();
    if (!current.enabled) {
      closeAll({ dropViewers: true });
      return;
    }
    if (!current.webClients) {
      // Browsers turned off: their viewers go at once, the desktop clients stay.
      const webDevices = new Set(
        sessions.closeWhere((identity) => identity.client === 'web').map((id) => id.deviceId)
      );
      web?.closeAll();
      for (const deviceId of webDevices) viewers.dropDevice(deviceId);
    }
    const refused = (context: OwnerRequestContext) =>
      evaluateOwnerPolicy(context, current) !== null;
    sessions.closeWhere((identity) => refused(identity.context));
    closeTracked((resource) => refused(resource.context));
  }

  return {
    routes: [
      createOwnerPairingRoute({
        store: deps.store,
        pairing,
        settings,
        hostInfo: () => {
          const info = deps.hostInfo();
          return { hostId: info.id, hostName: info.name };
        },
        dataDirectory: deps.dataDirectory,
        issueCode,
        onPaired: (_device: RemoteDevice) => deps.onChanged(),
        logger: deps.logger,
      }),
      ...(web ? [web.route] : []),
    ],
    upgradeRoutes: [
      createOwnerWireRoute({ enabled, gate, onConnection: openOwnerConnection('desktop') }),
      createOwnerTunnelRoute({ access: tunnels, logger: deps.logger }),
      ...(web ? [web.upgradeRoute] : []),
    ],
    operations: {
      async setOwnerAccess(patch) {
        const wasEnabled = enabled();
        await deps.store.updateOwnerAccess(normalizePatch(patch));
        const nowEnabled = enabled();
        if (nowEnabled && !wasEnabled) await prepareSetupToken();
        if (!nowEnabled) {
          pairing.cancel();
          clock.clearTimeout(pairingExpiry);
        }
        if (wasEnabled !== nowEnabled) {
          deps.logger.info(nowEnabled ? 'Owner access turned on' : 'Owner access turned off');
        }
        enforceSettings();
        deps.onChanged();
        return ok<void>();
      },
      async createOwnerPairingCode() {
        if (!enabled()) {
          return err({ type: 'invalid', message: 'Turn on full-access clients first.' });
        }
        return ok(issueCode());
      },
      cancelOwnerPairingCode() {
        pairing.cancel();
        clock.clearTimeout(pairingExpiry);
        deps.onChanged();
      },
    },
    tunnels,
    status() {
      const current = settings();
      const attached = current.enabled ? sessions.attached() : [];
      return {
        enabled: current.enabled,
        tailscaleOnly: current.tailscaleOnly,
        allowedLogins: [...current.allowedLogins],
        webClients: current.webClients,
        pairing: current.enabled ? (pairing.current() ?? null) : null,
        attachedClients: attached.map((owner) => ({
          deviceId: owner.deviceId,
          clientName: owner.clientName,
          clientPlatform: owner.clientPlatform,
          client: owner.client,
          since: owner.since,
        })),
      };
    },
    connectionCount(deviceId) {
      let count = sessions.connectionCount(deviceId);
      for (const resource of tracked) if (resource.deviceId === deviceId) count += 1;
      return count;
    },
    closeDevice,
    closeAll: () => closeAll({ dropViewers: false }),
    notifyHostQuitting: (reason) => sessions.notifyHostQuitting(reason),
    async dispose() {
      clock.clearTimeout(pairingExpiry);
      closeAll({ dropViewers: true });
      await bridge.dispose();
    },
  };
}

/** Trims and de-duplicates the login allowlist; other fields pass through. */
function normalizePatch(patch: RemoteAccessOwnerSettingsPatch): RemoteAccessOwnerSettingsPatch {
  if (!patch.allowedLogins) return patch;
  const seen = new Set<string>();
  const allowedLogins: string[] = [];
  for (const login of patch.allowedLogins) {
    const trimmed = login.trim();
    const key = trimmed.toLowerCase();
    if (!trimmed || seen.has(key)) continue;
    seen.add(key);
    allowedLogins.push(trimmed);
  }
  return { ...patch, allowedLogins };
}
