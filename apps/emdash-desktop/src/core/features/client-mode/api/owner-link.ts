import type { Unsubscribe } from '@emdash/shared';
import type { Logger } from '@emdash/shared/logger';
import {
  abortableWait,
  retrySchedule,
  runWithTimeout,
  systemClock,
  type Clock,
  type TimerHandle,
} from '@emdash/shared/scheduling';
import {
  client,
  connect,
  reconnectingTransport,
  type Connection,
  type ContractClient,
  type ReconnectingTransport,
  type WireTransport,
} from '@emdash/wire/rpc';
import { cell } from '@emdash/wire/state';
import { z } from 'zod';
import type { BuildIdentity } from './build-identity';
import type { ClientSessionStatus } from './client-session-contract';
import { ownerConnection } from './owner-connection';
import {
  ownerAttachDataSchema,
  ownerAttachErrorSchema,
  ownerHostWireContract,
  type OwnerAttachData,
} from './owner-contract';

type HostClient = ContractClient<typeof ownerHostWireContract>;
type Host = NonNullable<ClientSessionStatus['host']>;
type Attached = { data: OwnerAttachData; first: boolean };

export type OwnerLinkOptions = {
  clientName: string;
  clientPlatform: string;
  onHostChanged?(): void;
  clock?: Clock;
  backoffMs?: number[];
  attachTimeoutMs?: number;
  pingIntervalMs?: number;
  pingTimeoutMs?: number;
};

type OwnerLinkDeps = OwnerLinkOptions & {
  log: Pick<Logger, 'info' | 'warn'>;
  open(
    signal: AbortSignal
  ): Promise<{ transport: WireTransport; host: Host; build: BuildIdentity }>;
  isHidden?(): boolean;
};

/** An authoritative refusal, not a failed reachability check. Null means not paired yet. */
export class OwnerRefusal extends Error {
  constructor(
    readonly blocked: ClientSessionStatus['blocked'],
    readonly host?: Host
  ) {
    super(blocked?.reason ?? 'Not paired');
  }
}

const attachResult = z.discriminatedUnion('success', [
  z.object({ success: z.literal(true), data: ownerAttachDataSchema }),
  z.object({ success: z.literal(false), error: ownerAttachErrorSchema }),
]);

const INITIAL: ClientSessionStatus = {
  phase: 'unpaired',
  host: null,
  blocked: null,
  attempt: 0,
  lastError: null,
  connectedAt: null,
  latencyMs: null,
};

/** One logical connection, including live topics, for the lifetime of a paired window or page. */
export function createOwnerLink(deps: OwnerLinkDeps) {
  const clock = deps.clock ?? systemClock;
  const lifetime = new AbortController();
  const status = cell<ClientSessionStatus>(INITIAL);
  const listeners = new Set<(event: Attached) => void>();
  let current = INITIAL;
  let transport: ReconnectingTransport | undefined;
  let wire: Connection | undefined;
  let owner: HostClient | undefined;
  let physical: WireTransport | undefined;
  let pending: OwnerAttachData | undefined;
  let last: OwnerAttachData | undefined;
  let takeover = false;
  let suspended = false;
  let eventsSubscribed = false;
  let activeDial: AbortController | undefined;
  let dialStarted = 0;
  let skipDelay = false;
  let wakeBackoff: (() => void) | undefined;
  let release: (() => void) | undefined;
  let settleFirst!: () => void;
  const firstAttempt = new Promise<void>((resolve) => {
    settleFirst = resolve;
  });
  let resolveReady!: (value: HostClient) => void;
  const ready = new Promise<HostClient>((resolve) => {
    resolveReady = resolve;
  });

  const update = (patch: Partial<ClientSessionStatus>): void => {
    current = { ...current, ...patch };
    status.set(current);
  };
  const attached = () => current.phase === 'connected' && !!physical && !lifetime.signal.aborted;
  const waiting = () => current.phase === 'blocked' || current.phase === 'unpaired';
  const linking = (): ClientSessionStatus['phase'] => (last ? 'reconnecting' : 'connecting');
  const refused = ({ blocked, host }: OwnerRefusal): void => {
    if (blocked) deps.log.warn('Owner link refused', { reason: blocked.reason });
    update({
      ...INITIAL,
      phase: blocked ? 'blocked' : 'unpaired',
      host: host ?? current.host,
      blocked,
    });
  };

  // A wake actually disposes the pending timer, not just a promise racing the timer.
  const retryClock: Clock = {
    now: () => clock.now(),
    schedule: (ms, cb, options) => clock.schedule(ms, cb, options),
    sleep(ms, options) {
      if (skipDelay || waiting() || suspended) {
        skipDelay = false;
        return Promise.resolve();
      }
      return abortableWait<void>({ signal: options?.signal }, ({ resolve }) => {
        wakeBackoff = resolve;
        const timer = clock.schedule(ms, resolve, options);
        return () => {
          wakeBackoff = undefined;
          void timer.dispose();
        };
      });
    },
  };

  const connectOnce = async (): Promise<WireTransport> => {
    while (waiting() || suspended) {
      await abortableWait<void>({ signal: lifetime.signal }, ({ resolve }) => {
        release = resolve;
        return () => {
          release = undefined;
        };
      });
    }
    lifetime.signal.throwIfAborted();
    skipDelay = false;
    const attempt = new AbortController();
    activeDial = attempt;
    dialStarted = clock.now();
    let next: WireTransport | undefined;
    try {
      const opened = await runWithTimeout(
        async (signal) => {
          const result = await deps.open(signal);
          // A dialer may finish even after cancellation (for example just as a tab freezes).
          if (signal.aborted) result.transport.close?.();
          signal.throwIfAborted();
          return result;
        },
        { timeoutMs: 15_000, clock, signal: attempt.signal }
      );
      next = opened.transport;
      attempt.signal.throwIfAborted();
      const handshake = connect(next, { callTimeoutMs: deps.attachTimeoutMs ?? 15_000, clock });
      let answer: z.infer<typeof attachResult>;
      try {
        const raw = await handshake.call(
          'session.attach',
          {
            build: opened.build,
            clientName: deps.clientName,
            clientPlatform: deps.clientPlatform,
            takeover,
          },
          { signal: attempt.signal }
        );
        const parsed = attachResult.safeParse(raw);
        if (!parsed.success) throw new Error('The host sent an unexpected attach reply.');
        answer = parsed.data;
      } finally {
        handshake.dispose();
      }
      attempt.signal.throwIfAborted();
      if (!answer.success) {
        const error = answer.error;
        throw new OwnerRefusal(
          error.type === 'build-mismatch'
            ? { reason: error.type, hostBuild: error.host, clientBuild: opened.build }
            : error.type === 'busy'
              ? { reason: error.type, busyClientName: error.clientName }
              : { reason: error.type },
          opened.host
        );
      }
      if (answer.data.host.id !== opened.host.id || (last && last.host.id !== opened.host.id)) {
        throw new OwnerRefusal({ reason: 'revoked', detail: 'The paired host has changed.' });
      }
      takeover = false;
      pending = answer.data;
      physical = next;
      if (!current.host) update({ host: opened.host });
      return next;
    } catch (error) {
      next?.close?.();
      if (!attempt.signal.aborted) {
        if (error instanceof OwnerRefusal) refused(error);
        else {
          update({
            phase: linking(),
            attempt: current.attempt + 1,
            lastError: error instanceof Error ? error.message : String(error),
          });
        }
      }
      settleFirst();
      throw error;
    } finally {
      activeDial = undefined;
    }
  };

  // Probe once after attach, then back off as the link settles. Never stack probes on an
  // already slow socket. A timeout belongs only to the physical connection it measured.
  let pingTimer: TimerHandle | undefined;
  let probing: WireTransport | undefined;
  let lastVerified = 0;
  let healthy = 0;
  const stopPing = () => {
    void pingTimer?.dispose();
    pingTimer = undefined;
  };
  const schedulePing = () => {
    stopPing();
    const interval =
      deps.pingIntervalMs ?? (deps.isHidden?.() ? 30_000 : healthy >= 3 ? 15_000 : 5_000);
    if (interval <= 0) return;
    pingTimer = clock.schedule(interval, () => void ping(), { unref: true });
  };
  const ping = async () => {
    const socket = physical;
    if (!socket || !owner || !attached() || probing) return;
    stopPing();
    probing = socket;
    const started = clock.now();
    const timeoutMs =
      deps.pingTimeoutMs ?? Math.min(15_000, Math.max(5_000, (current.latencyMs ?? 2_000) * 4));
    try {
      await owner.session.ping(undefined, { timeoutMs });
      if (socket !== physical || !attached()) return;
      lastVerified = clock.now();
      const latencyMs = Math.max(0, lastVerified - started);
      healthy = latencyMs < 1_000 ? healthy + 1 : 0;
      update({ latencyMs });
    } catch (error) {
      if (socket !== physical || !attached()) return;
      deps.log.warn('Owner link probe failed', { error: String(error) });
      socket.close?.();
    } finally {
      if (probing === socket) {
        probing = undefined;
        if (attached()) schedulePing();
      }
    }
  };

  const subscribeEvents = (host: HostClient) => {
    if (eventsSubscribed) return;
    eventsSubscribed = true;
    void host.session.events
      .subscribe(undefined, {
        onEvent: (event) => {
          if (event.type === 'superseded') {
            refused(new OwnerRefusal({ reason: 'superseded', busyClientName: event.by }));
            physical?.close?.();
          } else {
            update({
              lastError:
                event.reason === 'update'
                  ? 'The host is restarting to install an update.'
                  : 'The host is quitting.',
            });
          }
        },
        signal: lifetime.signal,
      })
      .catch((error: unknown) => {
        eventsSubscribed = false;
        if (!lifetime.signal.aborted) {
          deps.log.warn('Owner session events unavailable', { error: String(error) });
        }
      });
  };

  const onReconnected = () => {
    const data = pending;
    pending = undefined;
    if (!data || !owner || !physical) return;
    if (suspended) {
      physical.close?.();
      return;
    }
    const previous = last;
    last = data;
    healthy = 0;
    lastVerified = clock.now();
    update({
      ...INITIAL,
      phase: 'connected',
      connectedAt: lastVerified,
      host: {
        url: current.host!.url,
        id: data.host.id,
        name: data.host.name,
        platform: data.host.platform,
      },
    });
    deps.log.info('Owner link attached', { sessionId: data.sessionId, reattach: !!previous });
    if (previous && previous.hostBootId !== data.hostBootId) deps.onHostChanged?.();
    settleFirst();
    resolveReady(owner);
    subscribeEvents(owner);
    schedulePing();
    for (const listener of listeners) {
      try {
        listener({ data, first: !previous });
      } catch (error) {
        deps.log.warn('Owner attach listener failed', { error: String(error) });
      }
    }
  };

  const interrupt = () => {
    // A retry can arrive between a rejected dial and the transport scheduling its sleep.
    // Carry that wake to the next delay, never past the start of the next attempt.
    if (!physical && !wakeBackoff) skipDelay = true;
    activeDial?.abort();
    wakeBackoff?.();
  };
  const retryNow = () => {
    if (!transport || lifetime.signal.aborted) return;
    suspended = false;
    if (waiting()) update({ phase: linking(), blocked: null, attempt: 0, lastError: null });
    release?.();
    interrupt();
    void ping();
  };

  return {
    status,
    current: () => current,
    signal: lifetime.signal,
    ready: () => ready,
    onAttached(listener: (event: Attached) => void): Unsubscribe {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    start(host: Host | null): Promise<void> {
      if (transport || lifetime.signal.aborted) return firstAttempt;
      update({ host, phase: 'connecting' });
      transport = reconnectingTransport(connectOnce, {
        clock: retryClock,
        retrySchedule: retrySchedule({
          delaysMs: deps.backoffMs ?? [250, 1_000, 2_000, 5_000, 10_000],
          repeatLast: true,
          jitter: deps.backoffMs ? undefined : { ratio: 0.2 },
        }),
      });
      // The renderer owns long-running calls. Bound snapshots and held read requests here too.
      wire = connect(transport, { callTimeoutMs: 30_000, clock });
      owner = client(ownerHostWireContract, ownerConnection(wire, attached));
      transport.onReconnect(onReconnected);
      transport.onDisconnect(() => {
        physical = undefined;
        probing = undefined;
        stopPing();
        if (!waiting()) update({ phase: linking(), connectedAt: null, latencyMs: null });
      });
      return firstAttempt;
    },
    retryNow,
    takeOver() {
      takeover = true;
      retryNow();
    },
    suspend() {
      suspended = true;
      interrupt();
      physical?.close?.();
    },
    probe() {
      suspended = false;
      if (waiting() || lifetime.signal.aborted) return;
      release?.();
      if (!activeDial || clock.now() - dialStarted >= 5_000) interrupt();
      // Browser timers can have been frozen for minutes. Do not let the first key after wake
      // ride a half-open socket before an expired timer gets its turn.
      if (physical && clock.now() - lastVerified > 45_000) physical.close?.();
      else void ping();
    },
    close() {
      if (lifetime.signal.aborted) return;
      lifetime.abort();
      activeDial?.abort();
      stopPing();
      wire?.dispose();
      transport?.close();
      physical = undefined;
      listeners.clear();
      settleFirst();
    },
  };
}
