import { comparer, computed, makeObservable, observable, reaction, runInAction } from 'mobx';
import { brainRole } from '@core/features/viewers/api/browser/brain-role';
import {
  claimPtySize,
  isPtyDriver,
  releasePtySize,
  watchPtySize,
  type PtySizeHandle,
} from '@core/features/viewers/api/browser/pty-size';
import type { PtySize, ViewersState } from '@core/features/viewers/api/schemas';

export type PtyGrid = { cols: number; rows: number };

/** This page as one viewer of the host: who it is, the host's viewers state, and its activity. */
export type PtyViewerRole = {
  readonly viewerId: string;
  /** Null until the host's first viewers state arrives (or when the viewers domain is absent). */
  readonly state: ViewersState | null;
  /** This page had the most recent user input of all viewers. */
  readonly isActive: boolean;
};

/** Where PTY size claims go and where their answers come from (the viewers domain). */
export type PtySizeArbiter = {
  watch(sessionId: string): PtySizeHandle;
  /** Resolves with the entry in force afterwards, or null when the host could not be asked. */
  claim(sessionId: string, cols: number, rows: number): Promise<PtySize | null>;
  /** Gives up driving (no-op unless this page drives); followers see no entry and may claim. */
  release(sessionId: string): Promise<void>;
  readonly role: PtyViewerRole;
};

/** What a sync drives: the local terminal and the PTY behind it. */
export type PtySizeTarget = {
  /** Sets the local xterm grid (a no-op when it already has this size). */
  resizeGrid(cols: number, rows: number): void;
  /** Resizes the PTY itself. Only the driver calls this. */
  resizeBackend(cols: number, rows: number): void;
  /** Shows the grid scaled down to fit the pane (`grid`), or normally (null). */
  showScaled(grid: PtyGrid | null): void;
};

/** Retries of a claim the host could not answer: 1 s, doubling, at most 30 s apart. */
export const PTY_CLAIM_RETRY_MS = 1_000;
export const PTY_CLAIM_RETRY_MAX_MS = 30_000;

export type PtySizeTimers = { after(ms: number, callback: () => void): () => void };

const browserTimers: PtySizeTimers = {
  after: (ms, callback) => {
    const id = setTimeout(callback, ms);
    return () => clearTimeout(id);
  },
};

export const viewerPtySizeArbiter: PtySizeArbiter = {
  watch: watchPtySize,
  claim: claimPtySize,
  release: releasePtySize,
  role: brainRole,
};

/**
 * One PTY's size as seen by this viewer. Each PTY has one driver viewer recorded on the host;
 * only the driver resizes the PTY and answers terminal queries. Another viewer sets its xterm to
 * the published size and shows it scaled down to fit its pane, so nothing redraws while neither
 * viewer is used. A viewer claims a PTY when its pane asks for a size; the host grants the claim
 * to the active viewer, the first sizer, or when the recorded driver is gone. A viewer that
 * becomes active re-claims the PTYs it has mounted.
 *
 * With one viewer (local mode) this viewer is always the driver. When the viewers domain cannot
 * be reached the sync behaves as before multi-client: it resizes the PTY to its pane.
 */
export class PtySizeSync {
  /** The host could not be asked; act as the only viewer. */
  unavailable = false;
  /** The size this viewer's pane wants, once it asked. */
  private desired: PtyGrid | null = null;
  private mounted = false;
  private sequence = 0;
  private disposed = false;
  private retryDelayMs = PTY_CLAIM_RETRY_MS;
  private cancelRetry: (() => void) | null = null;
  private readonly handle: PtySizeHandle;
  private readonly disposers: Array<() => void> = [];

  constructor(
    readonly sessionId: string,
    private readonly target: PtySizeTarget,
    private readonly arbiter: PtySizeArbiter = viewerPtySizeArbiter,
    private readonly timers: PtySizeTimers = browserTimers
  ) {
    this.handle = arbiter.watch(sessionId);
    makeObservable<PtySizeSync, 'driverGone' | 'liveSize'>(this, {
      unavailable: observable,
      liveSize: computed,
      followSize: computed({ equals: comparer.structural }),
      drivesGrid: computed,
      answersQueries: computed,
      driverGone: computed,
    });
    this.disposers.push(
      reaction(
        () => this.followSize,
        (size) => this.applyFollow(size)
      ),
      reaction(
        () => this.arbiter.role.isActive,
        (active) => {
          if (active) this.reclaim();
        }
      ),
      reaction(
        () => this.driverGone,
        (gone) => {
          if (gone) this.reclaim();
        }
      )
    );
  }

  /**
   * The host's entry for this PTY while its driver is still one of the host's viewers. The host
   * keeps entries across page reloads, so an entry may name a viewer that is gone: that counts as
   * no driver, and this viewer may claim the PTY.
   */
  private get liveSize(): PtySize | null {
    const size = this.handle.size;
    if (!size || isPtyDriver(size, this.arbiter.role.viewerId)) return size;
    const state = this.arbiter.role.state;
    if (state && !state.viewers.some((viewer) => viewer.viewerId === size.driver)) return null;
    return size;
  }

  /** The published size this viewer shows scaled, or null while it drives (or nobody does). */
  get followSize(): PtyGrid | null {
    if (this.unavailable) return null;
    const size = this.liveSize;
    if (!size || isPtyDriver(size, this.arbiter.role.viewerId)) return null;
    return { cols: size.cols, rows: size.rows };
  }

  /**
   * This viewer may fit the local grid to its pane right now, without waiting for the host. Only
   * the local grid: the PTY itself waits for a granted claim unless this viewer is known to drive.
   */
  get drivesGrid(): boolean {
    if (this.followSize) return false;
    return this.unavailable || this.handle.loaded || !this.arbiter.role.state || this.soleViewer;
  }

  /**
   * This viewer answers the PTY's terminal queries (DA, DSR, DECRQM, ...): the driver, or with no
   * driver yet the active viewer (else the brain), so a shared PTY gets one reply.
   */
  get answersQueries(): boolean {
    if (this.unavailable) return true;
    const me = this.arbiter.role.viewerId;
    const size = this.liveSize;
    if (size) return isPtyDriver(size, me);
    const state = this.arbiter.role.state;
    if (!state) return true;
    const responder = state.active ?? state.holder;
    return responder ? responder === me : state.viewers.length <= 1;
  }

  /** The recorded driver is no longer one of the host's viewers. */
  private get driverGone(): boolean {
    const size = this.handle.size;
    const state = this.arbiter.role.state;
    if (!size || !state || isPtyDriver(size, this.arbiter.role.viewerId)) return false;
    return !state.viewers.some((viewer) => viewer.viewerId === size.driver);
  }

  /** The host lists this page as its only viewer (local mode). */
  private get soleViewer(): boolean {
    const viewers = this.arbiter.role.state?.viewers;
    if (!viewers) return false;
    return viewers.length === 1 && this.isMe(viewers[0]?.viewerId);
  }

  private get confirmedDriver(): boolean {
    return isPtyDriver(this.handle.size, this.arbiter.role.viewerId);
  }

  /**
   * This page may resize the PTY before the host answers: it is the host's only viewer, or the
   * active one (whose claims the host always grants). The live entry can lag, so being its
   * recorded driver is not enough.
   */
  private get resizesWithoutAsking(): boolean {
    return this.unavailable || this.soleViewer || this.arbiter.role.isActive;
  }

  /**
   * The pane's grid changed (mount, pane resize, font change). Fits the local grid when this
   * viewer drives; a follower keeps the published size and only refits its scale.
   */
  fit(grid: PtyGrid): void {
    if (this.disposed) return;
    this.desired = grid;
    const follow = this.followSize;
    if (follow) {
      this.target.showScaled(follow);
      return;
    }
    if (this.drivesGrid) this.target.resizeGrid(grid.cols, grid.rows);
  }

  /** The pane asks the PTY to be `grid`. Resizes it when this viewer drives, else follows. */
  request(grid: PtyGrid): void {
    if (this.disposed) return;
    this.desired = grid;
    const sequence = ++this.sequence;
    if (this.resizesWithoutAsking) {
      this.drive(grid);
      const size = this.handle.size;
      const published = size && size.cols === grid.cols && size.rows === grid.rows;
      if (!this.confirmedDriver || !published) void this.claim(sequence, grid, false);
      return;
    }
    if (this.drivesGrid) this.target.resizeGrid(grid.cols, grid.rows);
    void this.claim(sequence, grid, true);
  }

  /** The terminal was mounted in (true) or taken out of (false) a visible pane. */
  setMounted(mounted: boolean): void {
    this.mounted = mounted;
    if (!mounted) {
      // Another viewer still showing it takes over. With one viewer (local mode) it stays put.
      if ((this.arbiter.role.state?.viewers.length ?? 0) > 1) this.release();
      return;
    }
    const follow = this.followSize;
    if (follow) this.target.showScaled(follow);
    // Mounted is where this page can answer the PTY's queries: claim it when it has no live
    // driver (first sizer wins), so an entry always names a viewer that shows the PTY.
    if (this.arbiter.role.isActive || !this.liveSize) this.reclaim();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.cancelRetry?.();
    this.cancelRetry = null;
    this.release();
    for (const dispose of this.disposers.splice(0)) dispose();
    this.handle.dispose();
  }

  /** Hands the PTY back when this page drives it; answers of claims in flight are dropped. */
  private release(): void {
    if (!this.confirmedDriver) return;
    this.sequence += 1;
    void this.arbiter.release(this.sessionId);
  }

  private reclaim(): void {
    if (this.disposed || !this.mounted || !this.desired || this.confirmedDriver) return;
    this.request(this.desired);
  }

  private drive(grid: PtyGrid): void {
    this.target.showScaled(null);
    this.target.resizeGrid(grid.cols, grid.rows);
    this.target.resizeBackend(grid.cols, grid.rows);
  }

  private async claim(sequence: number, grid: PtyGrid, resizeIfGranted: boolean): Promise<void> {
    const entry = await this.arbiter.claim(this.sessionId, grid.cols, grid.rows);
    if (this.disposed || sequence !== this.sequence) return;
    if (!entry) {
      // The host could not be asked: behave as the only viewer, and ask again later.
      if (!this.unavailable) runInAction(() => (this.unavailable = true));
      if (resizeIfGranted) this.drive(grid);
      this.scheduleRetry();
      return;
    }
    this.cancelRetry?.();
    this.cancelRetry = null;
    this.retryDelayMs = PTY_CLAIM_RETRY_MS;
    if (this.unavailable) runInAction(() => (this.unavailable = false));
    if (isPtyDriver(entry, this.arbiter.role.viewerId)) {
      if (resizeIfGranted) this.drive(grid);
      return;
    }
    // Another viewer drives: show its size until the live entry catches up.
    this.target.resizeGrid(entry.cols, entry.rows);
    this.target.showScaled({ cols: entry.cols, rows: entry.rows });
  }

  /** Asks the host again (claim only; the PTY already has this page's size). */
  private scheduleRetry(): void {
    if (this.disposed || this.cancelRetry) return;
    const delay = this.retryDelayMs;
    this.retryDelayMs = Math.min(PTY_CLAIM_RETRY_MAX_MS, delay * 2);
    this.cancelRetry = this.timers.after(delay, () => {
      this.cancelRetry = null;
      const grid = this.desired;
      if (this.disposed || !this.unavailable || !grid) return;
      void this.claim(++this.sequence, grid, false);
    });
  }

  private applyFollow(size: PtyGrid | null): void {
    if (this.disposed) return;
    if (size) {
      this.target.resizeGrid(size.cols, size.rows);
      this.target.showScaled(size);
      return;
    }
    this.target.showScaled(null);
    if (this.desired && this.drivesGrid) {
      this.target.resizeGrid(this.desired.cols, this.desired.rows);
    }
    // The entry is gone (the PTY ended, or it was evicted): size it again if it is shown here.
    if (!this.handle.size) this.reclaim();
  }

  private isMe(viewerId: string | undefined): boolean {
    return viewerId === this.arbiter.role.viewerId;
  }
}
