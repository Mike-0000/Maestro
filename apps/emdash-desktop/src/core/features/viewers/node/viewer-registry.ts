import {
  VIEWER_ACTIVE_HYSTERESIS_MS,
  VIEWER_BEAT_TIMEOUT_MS,
  VIEWER_RECONNECT_GRACE_MS,
  type Viewer,
  type ViewerKind,
} from '../api/schemas';

/** One registered viewer, with what the host tracks beyond the published `Viewer`. */
export type ViewerEntry = Viewer & {
  /** The owner connection it is bound to; null for the host window. */
  connectionId: string | null;
  /** Host clock of the last hello or beat. */
  lastBeatAt: number;
  /** When its connection closed, while it is not re-bound. */
  disconnectedAt: number | null;
};

export type RegisterInput = {
  viewerId: string;
  kind: ViewerKind;
  name: string;
  platform: string;
  deviceId: string | null;
  connectionId: string | null;
};

/**
 * The viewers attached to this host, and which of them is active. Pure and clock-injected: every
 * operation takes `now`, and `sweep(now)` drops what timed out. The host schedules a sweep for
 * `nextDeadline()`.
 *
 * Owner viewers are dropped 30 s after their connection closed unless a beat re-bound them, and
 * after 45 s without a beat. The host window has neither timeout (a hidden window's timers are
 * throttled); it goes on `bye`, on `hostWindowGone`, or when a new host window replaces it.
 */
export class ViewerRegistry {
  private readonly entries = new Map<string, ViewerEntry>();
  private activeId: string | null = null;
  private claimantId: string | null = null;
  /** Viewers that have had input; only they can become `active`. */
  private readonly withInput = new Set<string>();

  /** Registers or re-binds a viewer. Returns the ids it replaced (an older host window). */
  hello(input: RegisterInput, now: number): { replaced: string[] } {
    const replaced: string[] = [];
    if (input.kind === 'host-window') {
      for (const entry of this.entries.values()) {
        if (entry.kind === 'host-window' && entry.viewerId !== input.viewerId) {
          replaced.push(entry.viewerId);
        }
      }
      for (const id of replaced) this.remove(id);
    }
    const existing = this.entries.get(input.viewerId);
    this.entries.set(input.viewerId, {
      viewerId: input.viewerId,
      kind: input.kind,
      name: input.name,
      platform: input.platform,
      deviceId: input.deviceId,
      connectionId: input.connectionId,
      attachedAt: existing?.attachedAt ?? now,
      lastActiveAt: existing?.lastActiveAt ?? now,
      lastBeatAt: now,
      connected: true,
      disconnectedAt: null,
    });
    // `active` moves only on input (a beat with `active`), never on hello: an idle page that
    // attached first is not where the developer is.
    return { replaced };
  }

  /**
   * A beat. Re-binds the viewer to the connection it arrived on (how a client survives a link
   * reconnect) and, with `active`, stamps its input time: `now - idleMs` when the page said how
   * long ago its latest input was, never earlier than the input already recorded. False when the
   * viewer is unknown.
   */
  beat(
    input: { viewerId: string; active: boolean; connectionId: string | null; idleMs?: number },
    now: number
  ): boolean {
    const entry = this.entries.get(input.viewerId);
    if (!entry) return false;
    entry.lastBeatAt = now;
    if (input.connectionId !== null) entry.connectionId = input.connectionId;
    entry.connected = true;
    entry.disconnectedAt = null;
    if (input.active) {
      const inputAt = Math.max(now - Math.max(0, input.idleMs ?? 0), entry.lastActiveAt);
      this.markActive(entry, Math.min(inputAt, now));
    }
    return true;
  }

  /** Binds a viewer to the connection a call from its own device arrived on. */
  rebind(viewerId: string, connectionId: string): void {
    const entry = this.entries.get(viewerId);
    if (!entry) return;
    entry.connectionId = connectionId;
    entry.connected = true;
    entry.disconnectedAt = null;
  }

  /** Removes every viewer `match` selects. Returns their ids. */
  removeWhere(match: (entry: ViewerEntry) => boolean): string[] {
    const ids = [...this.entries.values()].filter(match).map((entry) => entry.viewerId);
    for (const id of ids) this.remove(id);
    return ids;
  }

  /** Removes a viewer; true when it was registered. */
  remove(viewerId: string): boolean {
    if (!this.entries.delete(viewerId)) return false;
    if (this.claimantId === viewerId) this.claimantId = null;
    this.withInput.delete(viewerId);
    if (this.activeId === viewerId) this.activeId = this.mostRecentlyActive();
    return true;
  }

  /** The owner connection closed: its viewers wait up to 30 s for a beat to re-bind them. */
  connectionClosed(connectionId: string, now: number): string[] {
    const affected: string[] = [];
    for (const entry of this.entries.values()) {
      if (entry.connectionId !== connectionId || !entry.connected) continue;
      entry.connected = false;
      entry.disconnectedAt = now;
      affected.push(entry.viewerId);
    }
    return affected;
  }

  /** The host window closed or its renderer died. Returns the dropped viewer, if any. */
  hostWindowGone(): string | null {
    const hostWindow = this.hostWindow();
    if (!hostWindow) return null;
    this.remove(hostWindow.viewerId);
    return hostWindow.viewerId;
  }

  /** Drops the owner viewers that timed out. Returns their ids. */
  sweep(now: number): string[] {
    const dropped: string[] = [];
    for (const entry of this.entries.values()) {
      const deadline = this.deadlineOf(entry);
      if (deadline !== null && now >= deadline) dropped.push(entry.viewerId);
    }
    for (const id of dropped) this.remove(id);
    return dropped;
  }

  /** The earliest time `sweep` could drop someone, or null. */
  nextDeadline(): number | null {
    let next: number | null = null;
    for (const entry of this.entries.values()) {
      const deadline = this.deadlineOf(entry);
      if (deadline !== null && (next === null || deadline < next)) next = deadline;
    }
    return next;
  }

  setClaim(viewerId: string, claim: boolean): boolean {
    if (claim) {
      if (!this.entries.has(viewerId)) return false;
      this.claimantId = viewerId;
      return true;
    }
    if (this.claimantId !== viewerId) return false;
    this.claimantId = null;
    return true;
  }

  get(viewerId: string): ViewerEntry | undefined {
    return this.entries.get(viewerId);
  }

  has(viewerId: string): boolean {
    return this.entries.has(viewerId);
  }

  /** In the order they attached. */
  list(): ViewerEntry[] {
    return [...this.entries.values()].sort(
      (a, b) => a.attachedAt - b.attachedAt || (a.viewerId < b.viewerId ? -1 : 1)
    );
  }

  get active(): string | null {
    return this.activeId;
  }

  get claimant(): string | null {
    return this.claimantId;
  }

  hostWindow(): ViewerEntry | undefined {
    for (const entry of this.entries.values()) if (entry.kind === 'host-window') return entry;
    return undefined;
  }

  /** Viewers bound to `connectionId`, most recently active first. */
  viewersOfConnection(connectionId: string): ViewerEntry[] {
    return [...this.entries.values()]
      .filter((entry) => entry.connectionId === connectionId)
      .sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  }

  private markActive(entry: ViewerEntry, inputAt: number): void {
    entry.lastActiveAt = inputAt;
    this.withInput.add(entry.viewerId);
    if (this.activeId === entry.viewerId) return;
    const current = this.activeId === null ? undefined : this.entries.get(this.activeId);
    // Hysteresis: two people typing at once do not flip `active` back and forth on every key. It
    // compares input times, so whoever typed last after the other went quiet for 2 s wins.
    if (current && inputAt - current.lastActiveAt < VIEWER_ACTIVE_HYSTERESIS_MS) return;
    this.activeId = entry.viewerId;
  }

  private mostRecentlyActive(): string | null {
    let best: ViewerEntry | undefined;
    for (const entry of this.entries.values()) {
      if (!this.withInput.has(entry.viewerId)) continue;
      if (!best || entry.lastActiveAt > best.lastActiveAt) best = entry;
    }
    return best?.viewerId ?? null;
  }

  private deadlineOf(entry: ViewerEntry): number | null {
    if (entry.kind === 'host-window') return null;
    const beatDeadline = entry.lastBeatAt + VIEWER_BEAT_TIMEOUT_MS;
    if (entry.disconnectedAt === null) return beatDeadline;
    return Math.min(beatDeadline, entry.disconnectedAt + VIEWER_RECONNECT_GRACE_MS);
  }
}
