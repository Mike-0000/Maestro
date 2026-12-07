import type { PtySize } from '../api/schemas';

/** Most PTY entries kept; the least recently claimed go first. */
export const PTY_SIZE_BOARD_MAX_ENTRIES = 2_000;

export type PtyClaimContext = {
  /** The viewer with the most recent input. */
  activeViewer: string | null;
  isRegistered(viewerId: string): boolean;
};

/**
 * Who drives each PTY's size. A claim is accepted when the caller is the active viewer, the PTY
 * has no entry, its driver is no longer registered, or the caller already drives it. Pure: the
 * caller supplies who is active and registered, and publishes the answers.
 */
export class PtySizeBoard {
  private readonly entries = new Map<string, PtySize>();
  private readonly listeners = new Set<(sessionId: string, size: PtySize | null) => void>();

  constructor(private readonly maxEntries = PTY_SIZE_BOARD_MAX_ENTRIES) {}

  claim(
    input: { viewerId: string; sessionId: string; cols: number; rows: number },
    context: PtyClaimContext
  ): PtySize {
    const current = this.entries.get(input.sessionId);
    const accepted =
      !current ||
      current.driver === input.viewerId ||
      context.activeViewer === input.viewerId ||
      !context.isRegistered(current.driver);
    if (!accepted) return current;
    const next: PtySize = { driver: input.viewerId, cols: input.cols, rows: input.rows };
    // Re-inserting keeps the map in claim order, which is what eviction reads.
    this.entries.delete(input.sessionId);
    this.entries.set(input.sessionId, next);
    const unchanged =
      current &&
      current.driver === next.driver &&
      current.cols === next.cols &&
      current.rows === next.rows;
    if (!unchanged) this.emit(input.sessionId, next);
    this.evict();
    return next;
  }

  get(sessionId: string): PtySize | null {
    return this.entries.get(sessionId) ?? null;
  }

  forget(sessionId: string): void {
    if (this.entries.delete(sessionId)) this.emit(sessionId, null);
  }

  /** Forgets every PTY whose driver is no longer registered; the next claim takes it. */
  dropGoneDrivers(isRegistered: (viewerId: string) => boolean): string[] {
    const gone = [...this.entries]
      .filter(([, size]) => !isRegistered(size.driver))
      .map(([sessionId]) => sessionId);
    for (const sessionId of gone) this.forget(sessionId);
    return gone;
  }

  get size(): number {
    return this.entries.size;
  }

  onChange(listener: (sessionId: string, size: PtySize | null) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private evict(): void {
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) return;
      this.entries.delete(oldest);
      this.emit(oldest, null);
    }
  }

  private emit(sessionId: string, size: PtySize | null): void {
    for (const listener of [...this.listeners]) listener(sessionId, size);
  }
}
