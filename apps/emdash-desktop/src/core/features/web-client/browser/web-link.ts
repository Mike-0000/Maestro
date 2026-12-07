import { err, ok, type Result } from '@emdash/shared';
import { systemClock, type Clock } from '@emdash/shared/scheduling';
import {
  client,
  connect,
  reconnectingTransport,
  type Connection,
  type ContractClient,
  type ReconnectingTransport,
  type WireTransport,
} from '@emdash/wire/rpc';
import { cell, type Readable } from '@emdash/wire/state';
import { z } from 'zod';
import type {
  ClientSessionBlockedReason,
  ClientSessionError,
  ClientSessionStatus,
} from '@core/features/client-mode/api/client-session-contract';
import type {
  HostUpdateError,
  HostUpdateRequest,
} from '@core/features/client-mode/api/host-update';
import {
  ownerAttachDataSchema,
  ownerAttachErrorSchema,
  ownerHostWireContract,
  type OwnerAttachData,
  type OwnerAttachError,
} from '@core/features/client-mode/api/owner-contract';
import { structuredMessageTransport } from '../api/structured-transport';
import {
  WEB_CLIENT_PATHS,
  webClientStatusSchema,
  type WebClientRefusal,
  type WebClientStatus,
} from '../api/web-client-paths';
import { openWebSocketPipe } from './web-socket-pipe';

// The web client's link to the host that served it: the browser counterpart of a Maestro client's
// host link (`src/main/client/host-link.ts`), with the same status vocabulary so the client gate,
// overlay and pill render it unchanged. One Wire connection rides a reconnecting transport whose
// every physical connection is a fresh `/owner/web/wire` socket that passed `session.attach`;
// calls made while it is down wait and flush on the next attach.
//
// A browser cannot read the HTTP status of a refused WebSocket upgrade, so before every dial the
// link asks `/api/owner/web/status` whether this browser may connect and is still paired. A
// refusal that retrying cannot repair blocks the link until the person acts (pair, retry, take
// over), as a Maestro client's does.

export type WebHostClient = ContractClient<typeof ownerHostWireContract>;

export type WebLink = {
  readonly status: Readable<ClientSessionStatus>;
  current(): ClientSessionStatus;
  /** Reads the host's answer for this browser and starts dialing if it is paired. */
  start(): Promise<void>;
  /** The host's client; settles once the first attach succeeded and never rejects. */
  ready(): Promise<WebHostClient>;
  pair(code: string): Promise<Result<void, ClientSessionError>>;
  /** Revokes this browser on the host and clears its cookie. */
  forget(): Promise<void>;
  retryNow(): void;
  takeOver(): void;
  /** The page came back to the foreground or the network changed: check the link now. */
  probe(): void;
  requestHostUpdate(input: HostUpdateRequest): Promise<Result<void, HostUpdateError>>;
  /** The host's app version, once known. */
  hostVersion(): string;
};

export type WebLinkDeps = {
  /** The page's origin, for example `https://host.tailnet.ts.net`. */
  origin: string;
  clientName: string;
  clientPlatform: string;
  /** The host restarted, or its own window ran meanwhile: reload the page. */
  onHostChanged(): void;
  fetch?: typeof fetch;
  log?: Pick<Console, 'info' | 'warn'>;
  backoffMs?: number[];
  pingIntervalMs?: number;
};

const DEFAULT_BACKOFF_MS = [250, 1_000, 2_000, 5_000, 10_000];
const ATTACH_TIMEOUT_MS = 15_000;
const PING_INTERVAL_MS = 15_000;
const PING_TIMEOUT_MS = 10_000;

const INITIAL_STATUS: ClientSessionStatus = {
  phase: 'connecting',
  host: null,
  blocked: null,
  attempt: 0,
  lastError: null,
  connectedAt: null,
  latencyMs: null,
};

const attachResultSchema = z.union([
  z.object({ success: z.literal(true), data: ownerAttachDataSchema }),
  z.object({ success: z.literal(false), error: ownerAttachErrorSchema }),
]);

class LinkBlockedError extends Error {
  constructor(readonly reason: ClientSessionBlockedReason) {
    super(`Web link blocked: ${reason}`);
    this.name = 'LinkBlockedError';
  }
}

export function createWebLink(deps: WebLinkDeps): WebLink {
  const doFetch = deps.fetch ?? ((input, init) => fetch(input, init));
  const log = deps.log ?? console;
  const status = cell<ClientSessionStatus>(INITIAL_STATUS);
  let current: ClientSessionStatus = INITIAL_STATUS;
  const lifetime = new AbortController();

  let started = false;
  let dialing = false;
  let transport: ReconnectingTransport | undefined;
  let wire: Connection | undefined;
  let hostClient: WebHostClient | undefined;
  let physical: WireTransport | null = null;
  let pendingAttach: OwnerAttachData | null = null;
  let lastAttach: OwnerAttachData | null = null;
  let hostStatus: WebClientStatus | null = null;
  let takeoverNext = false;
  let releaseBlocked: (() => void) | null = null;
  let pingTimer: ReturnType<typeof setTimeout> | undefined;
  let eventsSubscribed = false;
  const wake = wakeableClock(systemClock);

  let resolveReady!: (value: WebHostClient) => void;
  const readyPromise = new Promise<WebHostClient>((resolve) => {
    resolveReady = resolve;
  });

  const update = (patch: Partial<ClientSessionStatus>): void => {
    current = { ...current, ...patch };
    status.set(current);
  };

  const hostSummary = (): ClientSessionStatus['host'] =>
    hostStatus
      ? {
          url: deps.origin,
          id: hostStatus.hostId,
          name: hostStatus.hostName,
          ...(lastAttach ? { platform: lastAttach.host.platform } : {}),
        }
      : null;

  const block = (
    reason: ClientSessionBlockedReason,
    extra: Omit<NonNullable<ClientSessionStatus['blocked']>, 'reason'> = {}
  ): void => {
    log.warn('web link blocked', { reason, detail: extra.detail });
    update({
      phase: 'blocked',
      host: hostSummary(),
      blocked: { reason, ...extra },
      connectedAt: null,
      latencyMs: null,
    });
  };

  const isWaiting = (): boolean => current.phase === 'blocked' || current.phase === 'unpaired';

  const waitUntilReleased = (): Promise<void> => {
    if (!isWaiting()) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const onAbort = (): void => reject(new Error('Web link closed'));
      lifetime.signal.addEventListener('abort', onAbort, { once: true });
      releaseBlocked = () => {
        lifetime.signal.removeEventListener('abort', onAbort);
        releaseBlocked = null;
        resolve();
      };
    });
  };

  const release = (): void => {
    if (isWaiting()) {
      update({
        phase: lastAttach ? 'reconnecting' : 'connecting',
        blocked: null,
        attempt: 0,
        lastError: null,
      });
    }
    releaseBlocked?.();
    wake.wake();
  };

  const recordFailure = (message: string): void => {
    if (isWaiting()) return;
    update({
      phase: lastAttach ? 'reconnecting' : 'connecting',
      attempt: current.attempt + 1,
      lastError: message,
      connectedAt: null,
      latencyMs: null,
    });
  };

  const readHostStatus = async (): Promise<WebClientStatus> => {
    const response = await doFetch(new URL(WEB_CLIENT_PATHS.status, deps.origin), {
      credentials: 'same-origin',
      cache: 'no-store',
      signal: lifetime.signal,
    });
    if (!response.ok) throw new Error(`The host answered ${response.status}`);
    const parsed = webClientStatusSchema.safeParse(await response.json());
    if (!parsed.success) throw new Error('The host sent an unexpected status');
    hostStatus = parsed.data;
    return parsed.data;
  };

  /** Blocks for a refusal or a lost credential; returns the status when dialing may go on. */
  const admit = (answer: WebClientStatus): Error | null => {
    if (answer.refusal) {
      block(blockedReasonForRefusal(answer.refusal), { detail: refusalDetail(answer.refusal) });
      return new LinkBlockedError(blockedReasonForRefusal(answer.refusal));
    }
    if (!answer.paired) {
      if (lastAttach || current.phase === 'reconnecting') {
        block('revoked', {
          detail: 'The host no longer accepts this browser. Pair it again with a new code.',
        });
        return new LinkBlockedError('revoked');
      }
      update({ phase: 'unpaired', host: hostSummary(), blocked: null, lastError: null });
      return new LinkBlockedError('revoked');
    }
    return null;
  };

  const connectOnce = async (): Promise<WireTransport> => {
    await waitUntilReleased();
    let answer: WebClientStatus;
    try {
      answer = await readHostStatus();
    } catch (error) {
      const message = `The host is not reachable: ${describe(error)}`;
      recordFailure(message);
      throw new Error(message, { cause: error });
    }
    const refused = admit(answer);
    if (refused) throw refused;

    const url = new URL(WEB_CLIENT_PATHS.wire, deps.origin);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    let next: WireTransport;
    try {
      next = structuredMessageTransport(
        await openWebSocketPipe(url.toString(), { signal: lifetime.signal })
      );
    } catch (error) {
      const message = `Could not open the link: ${describe(error)}`;
      recordFailure(message);
      throw new Error(message, { cause: error });
    }
    let attached: Result<OwnerAttachData, OwnerAttachError>;
    try {
      attached = await attachOver(next, answer);
    } catch (error) {
      next.close?.();
      const message = `The host did not complete the handshake: ${describe(error)}`;
      recordFailure(message);
      throw new Error(message, { cause: error });
    }
    if (!attached.success) {
      next.close?.();
      throw blockForAttachError(attached.error, answer);
    }
    takeoverNext = false;
    pendingAttach = attached.data;
    physical = next;
    next.onDisconnect(() => {
      if (physical === next) physical = null;
    });
    return next;
  };

  const attachOver = async (
    physicalTransport: WireTransport,
    answer: WebClientStatus
  ): Promise<Result<OwnerAttachData, OwnerAttachError>> => {
    const handshake = connect(physicalTransport, { callTimeoutMs: ATTACH_TIMEOUT_MS });
    try {
      const raw = await handshake.call('session.attach', {
        // The page came from the host, so it is the host's build.
        build: answer.build ?? { version: 'web', commit: null, dev: false },
        clientName: deps.clientName,
        clientPlatform: deps.clientPlatform,
        takeover: takeoverNext,
      });
      const parsed = attachResultSchema.safeParse(raw);
      if (!parsed.success) throw new Error('unexpected attach reply');
      return parsed.data.success ? ok(parsed.data.data) : err(parsed.data.error);
    } finally {
      handshake.dispose();
    }
  };

  const blockForAttachError = (error: OwnerAttachError, answer: WebClientStatus): Error => {
    switch (error.type) {
      case 'build-mismatch':
        // Only a page older than the host gets here: a reload fetches the host's current build.
        block('build-mismatch', {
          hostBuild: error.host,
          ...(answer.build ? { clientBuild: answer.build } : {}),
          detail: 'The host was updated. Reload this page.',
        });
        break;
      case 'owner-disabled':
        block('owner-disabled', { detail: refusalDetail('disabled') });
        break;
      case 'busy':
        block('busy', { busyClientName: error.clientName });
        break;
    }
    return new LinkBlockedError(error.type === 'busy' ? 'busy' : error.type);
  };

  const onReconnected = (): void => {
    const data = pendingAttach;
    pendingAttach = null;
    if (!data || !hostClient) return;
    const previous = lastAttach;
    lastAttach = data;
    update({
      phase: 'connected',
      blocked: null,
      attempt: 0,
      lastError: null,
      connectedAt: Date.now(),
      host: {
        url: deps.origin,
        id: data.host.id,
        name: data.host.name,
        platform: data.host.platform,
      },
    });
    log.info('web link attached', { sessionId: data.sessionId, reattach: previous !== null });
    if (
      previous &&
      (previous.hostBootId !== data.hostBootId || previous.brainEpoch !== data.brainEpoch)
    ) {
      // The host restarted, or its own window ran the conductor and agents meanwhile: this page's
      // state is stale, as a Maestro client's renderer would be.
      deps.onHostChanged();
    }
    resolveReady(hostClient);
    subscribeSessionEvents(hostClient);
    schedulePing();
  };

  const onDisconnected = (): void => {
    clearTimeout(pingTimer);
    pingTimer = undefined;
    if (isWaiting()) return;
    update({
      phase: lastAttach ? 'reconnecting' : 'connecting',
      connectedAt: null,
      latencyMs: null,
    });
  };

  const subscribeSessionEvents = (owner: WebHostClient): void => {
    if (eventsSubscribed) return;
    eventsSubscribed = true;
    void owner.session.events
      .subscribe(undefined, {
        onEvent: (event) => {
          if (event.type === 'superseded') {
            block('superseded', {
              detail: `Another client took over: ${event.by}`,
              busyClientName: event.by,
            });
            physical?.close?.();
            return;
          }
          update({
            lastError:
              event.reason === 'update'
                ? 'The host is restarting to install an update.'
                : 'The host is quitting.',
          });
        },
        signal: lifetime.signal,
      })
      .catch((error: unknown) => {
        eventsSubscribed = false;
        log.warn('web link: session events unavailable', { error: describe(error) });
      });
  };

  const ping = async (timeoutMs: number): Promise<void> => {
    const owner = hostClient;
    const probed = physical;
    if (!owner || !probed || current.phase !== 'connected') return;
    const startedAt = Date.now();
    try {
      await owner.session.ping(undefined, { timeoutMs });
      if (physical === probed && current.phase === 'connected') {
        update({ latencyMs: Math.max(0, Date.now() - startedAt) });
      }
    } catch {
      if (lifetime.signal.aborted || physical !== probed) return;
      log.warn('web link: ping failed; dropping the connection');
      probed.close?.();
    }
  };

  const schedulePing = (): void => {
    clearTimeout(pingTimer);
    const interval = deps.pingIntervalMs ?? PING_INTERVAL_MS;
    if (interval <= 0) return;
    pingTimer = setTimeout(() => {
      void ping(PING_TIMEOUT_MS).finally(() => {
        if (current.phase === 'connected' && !lifetime.signal.aborted) schedulePing();
      });
    }, interval);
  };

  const startDialing = (): void => {
    if (dialing) return;
    dialing = true;
    transport = reconnectingTransport(connectOnce, {
      clock: wake.clock,
      backoffMs: deps.backoffMs ?? DEFAULT_BACKOFF_MS,
      shouldRetry: () => !lifetime.signal.aborted,
    });
    wire = connect(transport, { callTimeoutMs: 0 });
    hostClient = client(ownerHostWireContract, wire);
    transport.onReconnect(onReconnected);
    transport.onDisconnect(onDisconnected);
  };

  return {
    status,
    current: () => current,

    async start() {
      if (started) return;
      started = true;
      try {
        const answer = await readHostStatus();
        update({ host: hostSummary() });
        if (admit(answer)) {
          // Blocked or unpaired: the dial below waits until `pair`, `retryNow` or `takeOver`.
        }
      } catch (error) {
        recordFailure(`The host is not reachable: ${describe(error)}`);
      }
      startDialing();
    },

    ready: () => readyPromise,

    hostVersion: () => lastAttach?.build.version ?? hostStatus?.build?.version ?? '',

    async pair(code) {
      const trimmed = code.trim();
      if (!trimmed)
        return err({ type: 'invalid', message: 'Enter the pairing code from the host.' });
      let response: Response;
      try {
        response = await doFetch(new URL(WEB_CLIENT_PATHS.pair, deps.origin), {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code: trimmed, deviceName: deps.clientName }),
        });
      } catch (error) {
        return err({ type: 'unreachable', message: describe(error) });
      }
      if (!response.ok) return err(pairError(response.status));
      log.info('web link: paired');
      if (lastAttach) {
        // A re-pairing: start over with the new credential and a fresh page.
        deps.onHostChanged();
        return ok();
      }
      release();
      return ok();
    },

    async forget() {
      try {
        await doFetch(new URL(WEB_CLIENT_PATHS.signout, deps.origin), {
          method: 'POST',
          credentials: 'same-origin',
        });
      } finally {
        lifetime.abort();
        physical?.close?.();
      }
    },

    retryNow: () => release(),

    takeOver() {
      takeoverNext = true;
      release();
    },

    probe() {
      wake.wake();
      void ping(5_000);
    },

    async requestHostUpdate(input) {
      const owner = hostClient;
      if (!owner) return err({ type: 'failed', message: 'This browser is not connected yet.' });
      try {
        return await owner.session.requestHostUpdate(input, { timeoutMs: 30_000 });
      } catch (error) {
        return err({ type: 'failed', message: describe(error) });
      }
    },
  };
}

function blockedReasonForRefusal(refusal: WebClientRefusal): ClientSessionBlockedReason {
  return refusal === 'disabled' ? 'owner-disabled' : 'tailscale-required';
}

function refusalDetail(refusal: WebClientRefusal): string {
  switch (refusal) {
    case 'disabled':
      return 'Full access for browsers is turned off on the host. Turn on "Also allow browsers" under Settings → Remote access there.';
    case 'tailscale-required':
      return 'The host only accepts full-access clients over Tailscale. Open this page at its Tailscale address.';
    case 'login-not-allowed':
      return 'Your Tailscale login is not on the host’s list of allowed logins.';
    case 'cross-origin':
      return 'This page was not opened from the host itself.';
  }
}

function pairError(statusCode: number): ClientSessionError {
  switch (statusCode) {
    case 401:
      return { type: 'invalid', message: 'That code is wrong or has expired.' };
    case 403:
      return { type: 'rejected', message: 'The host refused this browser.' };
    case 404:
      return { type: 'unsupported', message: 'Full access for browsers is off on the host.' };
    case 429:
      return { type: 'rejected', message: 'Too many wrong codes. Wait a few minutes.' };
    default:
      return { type: 'failed', message: `The host answered ${statusCode}.` };
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The system clock, except that a pending backoff can be cut short: `retryNow`, `takeOver` and a
 * page coming back to the foreground dial at once instead of waiting out the delay.
 */
function wakeableClock(base: Clock): { clock: Clock; wake(): void } {
  const sleepers = new Set<() => void>();
  return {
    clock: {
      now: () => base.now(),
      schedule: (delayMs, callback, options) => base.schedule(delayMs, callback, options),
      sleep(delayMs, options) {
        return new Promise<void>((resolve, reject) => {
          const done = (): void => {
            sleepers.delete(done);
            resolve();
          };
          sleepers.add(done);
          base.sleep(delayMs, options).then(done, (error: unknown) => {
            sleepers.delete(done);
            reject(error);
          });
        });
      },
    },
    wake() {
      for (const sleeper of [...sleepers]) sleeper();
    },
  };
}
