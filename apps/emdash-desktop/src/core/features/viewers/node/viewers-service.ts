import { isDeepEqual, type Result } from '@emdash/shared';
import type { Logger } from '@emdash/shared/logger';
import { systemClock, type Clock, type TimerHandle } from '@emdash/shared/scheduling';
import { createEventStreamHost, type EventStreamHost } from '@emdash/wire/live';
import { cell, type Cell, type Readable } from '@emdash/wire/state';
import type { WireCaller } from '@core/primitives/wire-caller/node/caller-context';
import { viewersContract } from '../api/contract';
import {
  HOST_DEVICE_SCOPE,
  type ClaimPtySizeInput,
  type HelloInput,
  type HelloOutput,
  type PtySize,
  type ViewerKind,
  type ViewerNotice,
  type ViewersSendError,
  type ViewersState,
} from '../api/schemas';
import {
  acceptRelease,
  INITIAL_LEASE,
  reconcileLease,
  leaseDeadline,
  vacateLease,
  type LeaseCandidate,
  type LeaseState,
} from './brain-lease';
import { BrainRelay } from './brain-relay';
import { PtySizeBoard } from './pty-size-board';
import { ViewerRegistry } from './viewer-registry';

export type ViewersServiceOptions = {
  clock?: Clock;
  /**
   * A headless host (`MAESTRO_HOST_SERVICE=1`, its window under Xvfb): a desktop client outranks
   * the host window for the brain lease. Read from the environment when omitted.
   */
  headless?: boolean;
  logger?: Logger;
};

/** An owner viewer and the connection it is bound to. */
export type OwnerViewerRef = {
  viewerId: string;
  connectionId: string;
  deviceId: string;
};

/** Kind and device scope of a page, from how its call arrived. */
export function viewerOrigin(caller: WireCaller | undefined): {
  kind: ViewerKind;
  scope: string;
  deviceId: string | null;
  connectionId: string | null;
} {
  if (!caller) {
    return { kind: 'host-window', scope: HOST_DEVICE_SCOPE, deviceId: null, connectionId: null };
  }
  return {
    kind: caller.client === 'desktop' ? 'desktop-client' : 'web-client',
    scope: caller.deviceId,
    deviceId: caller.deviceId,
    connectionId: caller.connectionId,
  };
}

/**
 * The host's record of every attached viewer, the brain lease and the relay. One per host main
 * process (`viewersService`); the Wire controller serves it, and the owner tier tells it about
 * connections (`connectionClosed`) and the host window (`hostWindowGone`).
 */
export class ViewersService {
  readonly headless: boolean;
  private readonly clock: Clock;
  private logger: Logger | undefined;
  private readonly registry = new ViewerRegistry();
  private readonly relay: BrainRelay;
  private readonly board = new PtySizeBoard();
  private lease: LeaseState = INITIAL_LEASE;
  private readonly stateCell: Cell<ViewersState>;
  private published: ViewersState;
  private timer: TimerHandle | undefined;
  private timerAt: number | null = null;
  private readonly listeners = new Set<(state: ViewersState) => void>();
  readonly inbox: EventStreamHost<typeof viewersContract.inbox>;
  readonly notices: EventStreamHost<typeof viewersContract.notices>;

  constructor(options: ViewersServiceOptions = {}) {
    this.clock = options.clock ?? systemClock;
    this.headless = options.headless ?? process.env.MAESTRO_HOST_SERVICE === '1';
    this.logger = options.logger;
    this.inbox = createEventStreamHost(viewersContract.inbox);
    this.notices = createEventStreamHost(viewersContract.notices);
    this.relay = new BrainRelay({
      clock: this.clock,
      deliver: (viewerId, event) => this.inbox.emit(viewerId, event),
    });
    this.published = this.snapshot();
    this.stateCell = cell(this.published, { name: 'viewers-state' });
  }

  useLogger(logger: Logger): void {
    this.logger ??= logger;
  }

  /** The published state, live. */
  get state(): Readable<ViewersState> {
    return this.stateCell;
  }

  /** The published state now. */
  current(): ViewersState {
    return this.published;
  }

  /** Calls `listener` after every change of the published state. */
  subscribe(listener: (state: ViewersState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  // Viewer lifecycle (the Wire procedures).

  hello(input: HelloInput, caller: WireCaller | undefined): HelloOutput {
    const origin = viewerOrigin(caller);
    const { replaced } = this.registry.hello(
      {
        viewerId: input.viewerId,
        kind: origin.kind,
        name: caller?.deviceName?.trim() || input.name,
        platform: input.platform,
        deviceId: origin.deviceId,
        connectionId: origin.connectionId,
      },
      this.clock.now()
    );
    for (const id of replaced) this.logger?.info('viewers: host window replaced', { viewerId: id });
    this.update();
    return { kind: origin.kind, scope: origin.scope };
  }

  beat(input: { viewerId: string; active: boolean }, caller: WireCaller | undefined) {
    const known = this.registry.beat(
      {
        viewerId: input.viewerId,
        active: input.active,
        connectionId: caller?.connectionId ?? null,
      },
      this.clock.now()
    );
    this.update();
    return { known };
  }

  /**
   * The page is going away. When it is the brain the lease is held open for 3 s, so its reloaded
   * page (same kind and device scope) gets it straight back; see `vacateLease`.
   */
  bye(viewerId: string): void {
    const entry = this.registry.get(viewerId);
    if (!entry) return;
    const wasHolder = viewerId === this.lease.holder;
    const claimed = this.registry.claimant === viewerId;
    this.registry.remove(viewerId);
    if (wasHolder) {
      this.applyLease(
        vacateLease(
          this.lease,
          { kind: entry.kind, scope: entry.deviceId ?? HOST_DEVICE_SCOPE, claimed },
          { headless: this.headless, now: this.clock.now() }
        )
      );
    }
    this.update();
  }

  claim(viewerId: string, claim: boolean): void {
    if (this.registry.setClaim(viewerId, claim)) this.update();
  }

  released(viewerId: string, epoch: number): void {
    const next = acceptRelease(this.lease, viewerId, epoch, this.leaseInput());
    if (next === this.lease) return;
    this.applyLease(next);
    this.update();
  }

  // Relay.

  publish(input: {
    viewerId: string;
    epoch: number;
    channel: string;
    key: string;
    value: unknown;
  }): void {
    if (!this.isCurrentBrain(input.viewerId, input.epoch)) return;
    const result = this.relay.publish(input.channel, input.key, input.value);
    if (!result.success) {
      this.logger?.warn('viewers: mirror value refused', {
        channel: input.channel,
        reason: result.error,
      });
    }
  }

  mirrorValue(channel: string, key: string): unknown {
    return this.relay.value(channel, key);
  }

  watchMirror(channel: string, key: string, listener: (value: unknown) => void): () => void {
    return this.relay.watch(channel, key, listener);
  }

  send(
    from: string,
    channel: string,
    payload: unknown
  ): Promise<Result<unknown, ViewersSendError>> {
    return this.relay.send(from, channel, payload);
  }

  reply(viewerId: string, id: string, isOk: boolean, value: unknown): void {
    if (viewerId !== this.lease.holder) return;
    this.relay.reply(viewerId, id, isOk, value);
  }

  notify(input: { viewerId: string; epoch: number; to: string; notice: ViewerNotice }): void {
    if (!this.isCurrentBrain(input.viewerId, input.epoch)) return;
    this.notices.emit(input.to, input.notice);
  }

  // Terminals.

  claimPtySize(input: ClaimPtySizeInput): PtySize {
    return this.board.claim(input, {
      activeViewer: this.registry.active,
      isRegistered: (viewerId) => this.registry.has(viewerId),
    });
  }

  ptySize(sessionId: string): PtySize | null {
    return this.board.get(sessionId);
  }

  onPtySizeChange(listener: (sessionId: string, size: PtySize | null) => void): () => void {
    return this.board.onChange(listener);
  }

  // Hooks for the owner tier and the host window.

  /** An owner connection closed; its viewers have 30 s for a beat on another connection. */
  connectionClosed(connectionId: string): void {
    const affected = this.registry.connectionClosed(connectionId, this.clock.now());
    if (affected.length > 0) this.update();
  }

  /** The host window closed or its renderer died: its viewer is dropped at once. */
  hostWindowGone(): void {
    if (this.registry.hostWindowGone() !== null) this.update();
  }

  /** The viewer bound to `connectionId` (the most recently active one), or null. */
  viewerOfConnection(connectionId: string): string | null {
    return this.registry.viewersOfConnection(connectionId)[0]?.viewerId ?? null;
  }

  /** The owner connection `viewerId` is bound to while connected, or null. */
  connectionOfViewer(viewerId: string): string | null {
    const entry = this.registry.get(viewerId);
    if (!entry || !entry.connected) return null;
    return entry.connectionId;
  }

  /**
   * The owner viewer the developer used last: the active viewer when it is a connected owner
   * viewer, else the most recently active connected one. Null when no owner viewer is connected.
   */
  activeOwnerViewer(): OwnerViewerRef | null {
    const owners = this.registry
      .list()
      .filter((entry) => entry.kind !== 'host-window' && entry.connected && entry.connectionId);
    const active = owners.find((entry) => entry.viewerId === this.registry.active);
    const pick =
      active ?? [...owners].sort((a, b) => b.lastActiveAt - a.lastActiveAt)[0] ?? undefined;
    if (!pick || !pick.connectionId || !pick.deviceId) return null;
    return { viewerId: pick.viewerId, connectionId: pick.connectionId, deviceId: pick.deviceId };
  }

  /** The host window's viewer, or null while it has none. */
  hostWindowViewerId(): string | null {
    return this.registry.hostWindow()?.viewerId ?? null;
  }

  /** The viewer with the most recent input, or null. */
  activeViewerId(): string | null {
    return this.registry.active;
  }

  /** The brain, or null (none attached, or a handover in progress). */
  holder(): string | null {
    return this.lease.holder;
  }

  dispose(): void {
    void this.timer?.dispose();
    this.timer = undefined;
    this.relay.dispose();
    this.inbox.dispose();
    this.notices.dispose();
    this.listeners.clear();
  }

  // Internals.

  private isCurrentBrain(viewerId: string, epoch: number): boolean {
    return viewerId === this.lease.holder && epoch === this.lease.epoch;
  }

  private leaseInput() {
    return {
      candidates: this.registry.list().map(
        (entry): LeaseCandidate => ({
          viewerId: entry.viewerId,
          kind: entry.kind,
          scope: entry.deviceId ?? HOST_DEVICE_SCOPE,
          attachedAt: entry.attachedAt,
          lastActiveAt: entry.lastActiveAt,
        })
      ),
      claimant: this.registry.claimant,
      headless: this.headless,
      now: this.clock.now(),
    };
  }

  private applyLease(next: LeaseState): void {
    const previous = this.lease;
    this.lease = next;
    const vacancy = previous.vacant;
    if (vacancy?.claimed && next.vacant === null && next.holder !== null) {
      // The reloaded page of a claimant takes its claim over.
      const holder = this.registry.get(next.holder);
      if (
        holder &&
        holder.kind === vacancy.kind &&
        (holder.deviceId ?? HOST_DEVICE_SCOPE) === vacancy.scope
      ) {
        this.registry.setClaim(next.holder, true);
      }
    }
    if (next.vacant !== null && previous.vacant === null) {
      this.logger?.info('viewers: brain left; holding the lease for its reload', {
        scope: next.vacant.scope,
      });
    }
    if (next.epoch !== previous.epoch) {
      // A grant: the new brain publishes what it has.
      this.relay.clearMirror();
      this.logger?.info('viewers: brain lease granted', {
        holder: next.holder,
        epoch: next.epoch,
        previous: previous.holder ?? previous.releasing,
      });
    } else if (next.releasing !== null && previous.releasing === null) {
      this.logger?.info('viewers: brain asked to release', { releasing: next.releasing });
    }
    this.relay.setHolder(next.holder);
  }

  /** Sweeps timeouts, moves the lease, publishes the state and schedules the next check. */
  private update(): void {
    const now = this.clock.now();
    const dropped = this.registry.sweep(now);
    if (dropped.length > 0) this.logger?.info('viewers: dropped', { viewerIds: dropped });
    const next = reconcileLease(this.lease, this.leaseInput());
    if (next !== this.lease) {
      this.applyLease(next);
      // A release that finished at once (holder gone) may allow one more step.
      const settled = reconcileLease(this.lease, this.leaseInput());
      if (settled !== this.lease) this.applyLease(settled);
    }
    const state = this.snapshot();
    if (!isDeepEqual(state, this.published)) {
      this.published = state;
      this.stateCell.set(state);
      for (const listener of [...this.listeners]) listener(state);
    }
    this.schedule();
  }

  private snapshot(): ViewersState {
    return {
      epoch: this.lease.epoch,
      holder: this.lease.holder,
      releasing: this.lease.releasing,
      active: this.registry.active,
      claimant: this.registry.claimant,
      viewers: this.registry.list().map((entry) => ({
        viewerId: entry.viewerId,
        kind: entry.kind,
        name: entry.name,
        platform: entry.platform,
        deviceId: entry.deviceId,
        attachedAt: entry.attachedAt,
        lastActiveAt: entry.lastActiveAt,
        connected: entry.connected,
      })),
    };
  }

  private schedule(): void {
    const deadlines = [this.registry.nextDeadline(), leaseDeadline(this.lease)].filter(
      (deadline): deadline is number => deadline !== null
    );
    const at = deadlines.length > 0 ? Math.min(...deadlines) : null;
    if (at === this.timerAt && this.timer?.active) return;
    void this.timer?.dispose();
    this.timer = undefined;
    this.timerAt = at;
    if (at === null) return;
    this.timer = this.clock.schedule(
      Math.max(0, at - this.clock.now()),
      () => {
        this.timerAt = null;
        this.timer = undefined;
        this.update();
      },
      { unref: true }
    );
  }
}

/** The host's viewers service. */
export const viewersService = new ViewersService();
