import { randomUUID } from 'node:crypto';
import { err, ok, type Result } from '@emdash/shared';
import type { Logger } from '@emdash/shared/logger';
import { createEventStreamHost, type EventStreamHost } from '@emdash/wire/live';
import { createController, serve, WireError, type Controller } from '@emdash/wire/rpc';
import type { WireTransport } from '@emdash/wire/rpc';
import { buildsCompatible, describeBuild } from '@core/features/client-mode/api/build-identity';
import type { BuildIdentity } from '@core/features/client-mode/api/build-identity';
import type {
  HostUpdateError,
  HostUpdateRequest,
  HostUpdateState,
} from '@core/features/client-mode/api/host-update';
import {
  ownerSessionContract,
  type OwnerAttachData,
  type OwnerAttachError,
  type OwnerAttachInput,
  type OwnerHostInfo,
} from '@core/features/client-mode/api/owner-contract';
import {
  runWithWireCaller,
  type WireCaller,
} from '@core/primitives/wire-caller/node/caller-context';
import type { OwnerRequestContext } from './owner-auth';
import { OWNER_DESKTOP_PREFIX, refusedLiveLease, refusedLiveSource } from './owner-desktop-filter';

// One owner link per WebSocket connection. Each connection gets its own controller: `session.*`
// is the handshake, and nothing under `bridge.*` or `desktop.*` answers until `session.attach`
// succeeded on that very connection. Any number of connections may be attached at once, from any
// number of owner devices; every one is served. The host-update verbs answer before `attach` too:
// a client blocked on a build mismatch cannot attach, and asking the host to update is how it
// gets unblocked. The caller is already an authenticated owner device.
//
// Every `bridge.*` and `desktop.*` call runs with the connection as its Wire caller
// (`runWithWireCaller`), so host code can tell which client asked (the viewers domain, the
// external opener).

const SESSION_PREFIX = 'session.';
const BRIDGE_PREFIX = 'bridge.';
/** Session endpoints usable before `attach`. */
const OPEN_SESSION_PATHS = new Set([
  'attach',
  'ping',
  'events',
  'hostUpdateState',
  'requestHostUpdate',
]);

export type OwnerClock = {
  now(): number;
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
};

export const systemOwnerClock: OwnerClock = {
  now: () => Date.now(),
  setTimeout: (callback, ms) => {
    const handle = setTimeout(callback, ms);
    handle.unref?.();
    return handle;
  },
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** Which route accepted the socket: the desktop client's `/owner/wire` or a browser's. */
export type OwnerClientKind = 'desktop' | 'web';

/** One attached owner connection. */
export type AttachedOwner = {
  connectionId: string;
  sessionId: string;
  deviceId: string;
  clientName: string;
  clientPlatform: string;
  client: OwnerClientKind;
  since: number;
  context: OwnerRequestContext;
};

/** Who opened a connection, as the upgrade authenticated it. */
export type OwnerConnectionIdentity = {
  deviceId: string;
  deviceName: string;
  context: OwnerRequestContext;
  client: OwnerClientKind;
};

/** The set of attached connections changed: one joined or one left. */
export type OwnerAttachedChange = {
  attached: AttachedOwner[];
  joined?: AttachedOwner;
  left?: AttachedOwner;
};

export type OwnerSessionDependencies = {
  /** Owner access is on; checked again at attach. */
  enabled(): boolean;
  hostBuild(): Promise<BuildIdentity>;
  /** Development hosts may skip the build check (`MAESTRO_SKIP_BUILD_CHECK=1`, unpackaged). */
  skipBuildCheck: boolean;
  /** Changes every time the host process starts. */
  hostBootId: string;
  hostInfo(): OwnerHostInfo;
  /** The `bridge.*` mount (paths without the prefix), one controller per connection. */
  bridge: { connect(connectionId: string): Controller };
  /** The `desktop.*` mount (full `desktop.` paths); see `createOwnerDesktopFilter`. */
  desktop: Controller;
  /** The host's own updater (the unattended update policy); `unsupported` without it. */
  hostUpdates?: {
    state(): HostUpdateState;
    request(request: HostUpdateRequest): Promise<Result<void, HostUpdateError>>;
  };
  /** A connection attached or an attached connection left. */
  onAttachedChanged(change: OwnerAttachedChange): void;
  /** A connection closed, attached or not. */
  onConnectionClosed?(connectionId: string): void;
  logger: Logger;
  clock?: OwnerClock;
};

type OwnerConnection = {
  readonly id: string;
  readonly identity: OwnerConnectionIdentity;
  readonly transport: WireTransport;
  readonly events: EventStreamHost<typeof ownerSessionContract.events>;
  /** `data` is null only while `attach` is still assembling it. */
  attached: { owner: AttachedOwner; data: OwnerAttachData | null } | undefined;
  /** The connection's `bridge.*` mount, made on attach so an unattached socket gets none. */
  bridge: Controller | undefined;
  closed: boolean;
};

export class OwnerSessions {
  private readonly connections = new Set<OwnerConnection>();
  private readonly clock: OwnerClock;

  constructor(private readonly deps: OwnerSessionDependencies) {
    this.clock = deps.clock ?? systemOwnerClock;
  }

  /** Serves the owner contract on a newly authenticated connection. */
  open(identity: OwnerConnectionIdentity, transport: WireTransport): void {
    const connection: OwnerConnection = {
      id: randomUUID(),
      identity,
      transport,
      events: createEventStreamHost(ownerSessionContract.events),
      attached: undefined,
      bridge: undefined,
      closed: false,
    };
    this.connections.add(connection);
    const controller = this.connectionController(connection);
    const stopServing = serve(transport, controller);
    this.deps.logger.info('Owner link opened', {
      deviceId: identity.deviceId,
      client: identity.client,
      via: identity.context.via,
      login: identity.context.login,
    });
    transport.onDisconnect(() => {
      stopServing();
      this.forget(connection);
      void controller.dispose?.();
    });
  }

  /** Every attached connection, oldest first. */
  attached(): AttachedOwner[] {
    const owners: AttachedOwner[] = [];
    for (const connection of this.connections) {
      if (connection.attached && !connection.closed) owners.push(connection.attached.owner);
    }
    return owners;
  }

  /** The device holds at least one attached connection. */
  isAttached(deviceId: string): boolean {
    return this.attached().some((owner) => owner.deviceId === deviceId);
  }

  connectionCount(deviceId: string): number {
    let count = 0;
    for (const connection of this.connections) {
      if (connection.identity.deviceId === deviceId && !connection.closed) count += 1;
    }
    return count;
  }

  /** Closes every connection `predicate` selects; returns who they were. */
  closeWhere(predicate: (identity: OwnerConnectionIdentity) => boolean): OwnerConnectionIdentity[] {
    const closed: OwnerConnectionIdentity[] = [];
    for (const connection of [...this.connections]) {
      if (!predicate(connection.identity)) continue;
      closed.push(connection.identity);
      this.close(connection);
    }
    return closed;
  }

  closeDevice(deviceId: string): void {
    this.closeWhere((identity) => identity.deviceId === deviceId);
  }

  closeAll(): void {
    this.closeWhere(() => true);
  }

  /** Tells every attached client the host is about to quit. */
  notifyHostQuitting(reason: 'update' | 'quit'): void {
    for (const connection of this.connections) {
      if (connection.attached && !connection.closed) {
        connection.events.emit(undefined, { type: 'host-quitting', reason });
      }
    }
  }

  dispose(): void {
    this.closeAll();
  }

  private connectionController(connection: OwnerConnection): Controller {
    const session = createController(ownerSessionContract, {
      attach: (input) => this.attach(connection, input),
      ping: () => ({ at: this.clock.now() }),
      events: connection.events,
      hostUpdateState: () => this.deps.hostUpdates?.state() ?? { status: 'unsupported' as const },
      requestHostUpdate: (request) =>
        this.deps.hostUpdates?.request(request) ??
        err({
          type: 'unsupported' as const,
          message: 'This host does not install updates on request.',
        }),
    });
    const { desktop } = this.deps;
    /** This connection attached; nothing else counts. */
    const isAttached = (): boolean => !connection.closed && Boolean(connection.attached?.data);
    const callerOf = (): WireCaller | undefined => {
      const owner = connection.attached?.owner;
      if (!owner) return undefined;
      return {
        kind: 'owner',
        connectionId: connection.id,
        sessionId: owner.sessionId,
        deviceId: connection.identity.deviceId,
        deviceName: connection.identity.deviceName,
        client: connection.identity.client,
      };
    };
    /** Session calls run as before; attached-only calls run as this connection. */
    const asCaller = <T>(open: boolean, fn: () => T): T => {
      const caller = open ? undefined : callerOf();
      return caller ? runWithWireCaller(caller, fn) : fn();
    };

    return {
      async call(path, input, meta) {
        const target = route(path);
        if (!target) throw unknownPath(path);
        if (!target.open && !isAttached()) throw notAttached(path);
        return await asCaller(target.open, () => target.controller.call(target.path, input, meta));
      },
      resolveLive(topic) {
        const target = route(refIdOf(topic));
        if (!target) return refusedLiveSource(topic, unknownPath(topic));
        if (!target.open && !isAttached()) return refusedLiveSource(topic, notAttached(topic));
        return asCaller(target.open, () =>
          target.controller.resolveLive(rekey(topic, target.path))
        );
      },
      acquireLive(topic) {
        const target = route(refIdOf(topic));
        if (!target) return refusedLiveLease(topic, unknownPath(topic));
        if (!target.open && !isAttached()) return refusedLiveLease(topic, notAttached(topic));
        return asCaller(target.open, () =>
          target.controller.acquireLive(rekey(topic, target.path))
        );
      },
      async dispose() {
        connection.events.dispose();
        await connection.bridge?.dispose?.();
        await session.dispose?.();
      },
    };

    function route(
      path: string
    ): { controller: Controller; path: string; open: boolean } | undefined {
      if (path.startsWith(SESSION_PREFIX)) {
        const inner = path.slice(SESSION_PREFIX.length);
        return { controller: session, path: inner, open: OPEN_SESSION_PATHS.has(inner) };
      }
      if (path.startsWith(BRIDGE_PREFIX)) {
        // Reached only once attached (checked by the caller), when the mount exists.
        const bridge = connection.bridge;
        if (!bridge) return { controller: NO_BRIDGE, path, open: false };
        return { controller: bridge, path: path.slice(BRIDGE_PREFIX.length), open: false };
      }
      // The desktop filter takes the full path and enforces the routing table itself.
      if (path.startsWith(OWNER_DESKTOP_PREFIX)) return { controller: desktop, path, open: false };
      return undefined;
    }
  }

  private async attach(
    connection: OwnerConnection,
    input: OwnerAttachInput
  ): Promise<Result<OwnerAttachData, OwnerAttachError>> {
    if (connection.attached?.data) return ok(connection.attached.data);
    if (!this.deps.enabled()) return err({ type: 'owner-disabled' });
    const hostBuild = await this.deps.hostBuild();
    if (connection.closed) return err({ type: 'owner-disabled' });
    if (!this.deps.enabled()) return err({ type: 'owner-disabled' });
    if (!this.deps.skipBuildCheck && !buildsCompatible(input.build, hostBuild)) {
      this.deps.logger.warn('Owner client refused: different build', {
        deviceId: connection.identity.deviceId,
        client: describeBuild(input.build),
        host: describeBuild(hostBuild),
      });
      return err({ type: 'build-mismatch', host: hostBuild });
    }
    // A concurrent attach on this connection finished while the build was resolved.
    if (connection.attached?.data) return ok(connection.attached.data);
    // `takeover` is ignored and `busy` never answered: every owner is served at once.

    const owner: AttachedOwner = {
      connectionId: connection.id,
      sessionId: randomUUID(),
      deviceId: connection.identity.deviceId,
      clientName: input.clientName,
      clientPlatform: input.clientPlatform,
      client: connection.identity.client,
      since: this.clock.now(),
      context: connection.identity.context,
    };
    connection.attached = { owner, data: null };
    const data: OwnerAttachData = {
      sessionId: owner.sessionId,
      hostBootId: this.deps.hostBootId,
      // Dormant: the host window is never suspended any more, so there is nothing to count.
      brainEpoch: 0,
      build: hostBuild,
      host: this.deps.hostInfo(),
    };
    connection.attached.data = data;
    connection.bridge = this.deps.bridge.connect(connection.id);
    // One desktop window per device profile: an older desktop connection of the same device is a
    // reconnect whose old socket is not yet known to be dead. It is closed after the new one
    // joined, so the device never counts as detached in between (its tunnels stay up).
    const stale =
      owner.client === 'desktop'
        ? [...this.connections].filter(
            (other) =>
              other !== connection &&
              !other.closed &&
              other.attached !== undefined &&
              other.identity.client === 'desktop' &&
              other.identity.deviceId === owner.deviceId
          )
        : [];
    this.deps.logger.info('Owner client attached', {
      sessionId: owner.sessionId,
      deviceId: owner.deviceId,
      deviceName: connection.identity.deviceName,
      clientName: owner.clientName,
      clientPlatform: owner.clientPlatform,
      client: owner.client,
      via: owner.context.via,
      login: owner.context.login,
      replaces: stale.length,
    });
    this.deps.onAttachedChanged({ attached: this.attached(), joined: owner });
    for (const other of stale) {
      this.deps.logger.info('Owner client replaced by a reconnect of the same device', {
        sessionId: other.attached?.owner.sessionId,
        deviceId: owner.deviceId,
      });
      this.close(other);
    }
    return ok(data);
  }

  private close(connection: OwnerConnection): void {
    if (connection.closed) return;
    this.forget(connection);
    try {
      connection.transport.close?.();
    } catch {
      // Already torn down.
    }
  }

  /** Drops a connection's bookkeeping; reports it as left if it was attached. */
  private forget(connection: OwnerConnection): void {
    if (connection.closed) return;
    connection.closed = true;
    this.connections.delete(connection);
    this.deps.onConnectionClosed?.(connection.id);
    const owner = connection.attached?.owner;
    if (!owner) return;
    this.deps.logger.info('Owner client detached', {
      sessionId: owner.sessionId,
      deviceId: connection.identity.deviceId,
    });
    this.deps.onAttachedChanged({ attached: this.attached(), left: owner });
  }
}

/** Stands in for the bridge mount of a connection that has not attached; never reached. */
const NO_BRIDGE: Controller = {
  call: async (path) => {
    throw notAttached(path);
  },
  resolveLive: (topic) => refusedLiveSource(topic, notAttached(topic)),
  acquireLive: (topic) => refusedLiveLease(topic, notAttached(topic)),
};

function refIdOf(topic: string): string {
  const keyAt = topic.indexOf('|');
  return keyAt === -1 ? topic : topic.slice(0, keyAt);
}

/** Replaces a topic's ref id with the routed one, keeping its key. */
function rekey(topic: string, routedRefId: string): string {
  const keyAt = topic.indexOf('|');
  return keyAt === -1 ? routedRefId : `${routedRefId}${topic.slice(keyAt)}`;
}

function unknownPath(path: string): WireError {
  return new WireError('NOT_FOUND', `Unknown owner path '${path}'`);
}

function notAttached(path: string): WireError {
  return new WireError('NOT_FOUND', `'${path}' needs an attached owner session`);
}
