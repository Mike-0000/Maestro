import type { Run, Scope } from '@emdash/shared/concurrency';
import {
  retrySchedules,
  systemClock,
  waitWithSignal,
  type Clock,
  type RetrySchedule,
  type TimerHandle,
} from '@emdash/shared/scheduling';
import { cell, observe, peek, type Cell, type Readable } from '@emdash/wire/state';
import {
  ROOT_RELATIVE_PATH,
  type HostAbsolutePath,
  type PortableRelativePath,
} from '#primitives/path/api';
import type { PathEntryKind, PathSearchError, PathSearchHit } from '#runtimes/file-search/api';
import type { IWatchService, WatchEvent } from '#services/fs-watch/api';
import { toExpectedRootOrIndexError } from '../../error-mapping';
import type { FileSearchExclusions } from '../../exclusions';
import { hostAbsolutePathFromNative } from '../../native-paths';
import type { StoredFileSearchRoot } from '../../root/registered-root';
import { DEFAULT_MAX_ROOT_ENTRIES, type RootPathLister } from '../listing/path-lister';
import { affectedSubtrees } from './affected-subtrees';
import { PathTable } from './path-table';
import { WatchSupervisor, type WatchSupervisorHealth } from './watch-supervisor';

const WATCH_DEBOUNCE_MS = 50;
/** How long the first listing waits for the watcher, so events after it are not missed. */
export const INITIAL_ATTACH_WAIT_MS = 2_000;
/** Minimum gap between the end of one full listing and the start of the next. */
export const REFRESH_MIN_INTERVAL_MS = 10_000;
/** The next listing starts no sooner than this many durations of the last one after its end. */
export const REFRESH_DURATION_FACTOR = 5;
/** Upper bound for the duration-based spacing. */
export const REFRESH_MAX_SPACING_MS = 300_000;
/** Minimum gap between two incremental patch rounds. */
export const PATCH_MIN_GAP_MS = 250;
/** Paths buffered while a listing runs; past this a trailing listing replaces the replay. */
export const REPLAY_PATH_LIMIT = 10_000;

const defaultRefreshRetrySchedule = (): RetrySchedule =>
  retrySchedules.jitter(retrySchedules.exponential({ initialMs: 5_000, maxMs: 300_000 }));

type RunLimited = <T>(signal: AbortSignal, operation: () => Promise<T>) => Promise<T>;

type RootIndexOptions = Readonly<{
  root: StoredFileSearchRoot;
  lister: RootPathLister;
  watcher: IWatchService;
  exclusions: FileSearchExclusions;
  scope: Scope;
  runScan: RunLimited;
  runWatchStart: RunLimited;
  clock?: Clock;
  watchRetrySchedule?: RetrySchedule;
  /** Backoff after failed listings; reset by a successful one. */
  refreshRetrySchedule?: RetrySchedule;
  degradedPollMs?: number;
  maxEntries?: number;
  /** Fold path keys of the in-memory table; defaults to the platform convention. */
  caseInsensitive?: boolean;
  onError?: (context: string, error: unknown) => void;
  onEntryCapReached?: (rootPath: string, maxEntries: number) => void;
}>;

export type RootIndexFailure =
  | Readonly<{ expected: PathSearchError }>
  | Readonly<{ unexpected: unknown }>;

export type RootIndexStatus =
  | Readonly<{ kind: 'building' }>
  | Readonly<{ kind: 'ready' }>
  | Readonly<{ kind: 'failed'; failure: RootIndexFailure }>;

type RefreshRequest = Readonly<{ urgent: boolean }>;

/**
 * Keeps one registered root's in-memory path table current.
 *
 * Full listings go through one coalesced scheduler per root: at most one runs and one more is
 * queued behind it, starts are spaced by a minimum interval that grows with the listing's cost,
 * and failures back off exponentially. Watcher events between listings become incremental
 * patches, resolved one batch at a time; anything the lister cannot patch escalates to a
 * (rate-limited) listing instead of looping.
 */
export class RootIndex {
  private readonly scope: Scope;
  private readonly root: HostAbsolutePath;
  private readonly clock: Clock;
  private readonly retrySchedule: RetrySchedule;
  private readonly supervisor: WatchSupervisor;
  private readonly currentStatus: Cell<RootIndexStatus> = cell(
    { kind: 'building' },
    { equals: sameSteadyStatus }
  );

  private table: PathTable | undefined;
  private entryCapReported = false;

  // Watcher attachment and the first listing.
  private attached = false;
  private initialRequested = false;
  private initialTimer: TimerHandle | undefined;
  private needsGapClose = false;

  // Refresh scheduling.
  private refreshRun: Run<void> | undefined;
  private refreshTimer: TimerHandle | undefined;
  private refreshTimerDueAt = 0;
  private trailing: RefreshRequest | undefined;
  private nextAllowedAt = 0;
  private backoffUntil = 0;
  private consecutiveFailures = 0;
  private listing = false;

  // Incremental patches.
  private readonly pending = new Set<PortableRelativePath>();
  private readonly replay = new Set<PortableRelativePath>();
  private replayOverflowed = false;
  private drainRun: Run<void> | undefined;
  private activePatch: Promise<void> | undefined;
  private lastPatchAt: number | undefined;

  constructor(private readonly options: RootIndexOptions) {
    this.root = hostAbsolutePathFromNative(options.root.rootPath);
    this.scope = options.scope.child(`file-search-root-${options.root.id}`);
    this.clock = options.clock ?? systemClock;
    this.retrySchedule = options.refreshRetrySchedule ?? defaultRefreshRetrySchedule();
    this.scope.add(() => {
      this.initialTimer?.dispose();
      this.refreshTimer?.dispose();
    });
    this.supervisor = new WatchSupervisor({
      rootPath: options.root.rootPath,
      watcher: options.watcher,
      ignoreGlobs: options.exclusions.watchIgnoreGlobs(),
      debounceMs: WATCH_DEBOUNCE_MS,
      scope: this.scope,
      runWatchStart: options.runWatchStart,
      retrySchedule: options.watchRetrySchedule,
      degradedPollMs: options.degradedPollMs,
      onEvents: (events) => this.enqueueEvents(events),
      onRefresh: () => this.requestRefresh({ urgent: false }),
      onAttached: () => this.handleAttached(),
      isPermanentFailure: (error) => this.isPermanentWatchFailure(error),
      onError: options.onError,
    });
  }

  get status(): RootIndexStatus {
    return peek(this.currentStatus);
  }

  get statusChanges(): Readable<RootIndexStatus> {
    return this.currentStatus;
  }

  get watcherHealth(): WatchSupervisorHealth {
    return this.supervisor.health;
  }

  get watcherHealthChanges(): Readable<WatchSupervisorHealth> {
    return this.supervisor.healthChanges;
  }

  /**
   * Starts maintenance: the first listing begins as soon as the watcher attaches, fails to
   * attach, or `INITIAL_ATTACH_WAIT_MS` passes, whichever comes first.
   */
  start(): void {
    if (this.scope.state !== 'open' || this.initialRequested || this.initialTimer) return;
    if (this.attached) {
      this.requestInitialListing();
      return;
    }
    this.initialTimer = this.clock.schedule(INITIAL_ATTACH_WAIT_MS, () =>
      this.requestInitialListing()
    );
    observe(
      this.supervisor.healthChanges,
      (health) => {
        if (health.value === 'degraded') this.requestInitialListing();
      },
      { scope: this.scope, immediate: true }
    );
  }

  /** Searches the current table. Callers check `status` first; no table yields no hits. */
  search(query: string, kinds: readonly PathEntryKind[], limit: number): PathSearchHit[] {
    return this.table?.search(query, kinds, limit) ?? [];
  }

  private requestInitialListing(): void {
    if (this.initialRequested || this.scope.state !== 'open') return;
    this.initialRequested = true;
    this.initialTimer?.dispose();
    this.initialTimer = undefined;
    this.requestRefresh({ urgent: true });
  }

  private async handleAttached(): Promise<void> {
    this.attached = true;
    if (!this.initialRequested) {
      // Attached before the first listing began: that listing sees every later event.
      this.requestInitialListing();
      return;
    }
    if (!this.needsGapClose) return;
    // A listing ran (or runs) while nothing watched the root: list again once attached.
    this.requestRefresh({ urgent: true });
    while (this.refreshRun && this.scope.state === 'open') {
      await this.refreshRun.exit;
    }
  }

  private isPermanentWatchFailure(error: unknown): boolean {
    const expected = toExpectedRootOrIndexError(
      this.root,
      error,
      'File-search watcher could not attach to the root',
      'root'
    );
    if (expected?.type !== 'root-unavailable') return false;
    return expected.reason === 'not-found' || expected.reason === 'not-a-directory';
  }

  // ---------------------------------------------------------------------------------------------
  // Refresh scheduling

  private requestRefresh(request: RefreshRequest): void {
    if (this.scope.state !== 'open') return;
    if (this.refreshRun) {
      this.trailing = { urgent: (this.trailing?.urgent ?? false) || request.urgent };
      return;
    }
    this.scheduleRefresh(request);
  }

  private scheduleRefresh(request: RefreshRequest): void {
    if (this.scope.state !== 'open') return;
    const now = this.clock.now();
    const dueAt = Math.max(now, request.urgent ? 0 : this.nextAllowedAt, this.backoffUntil);
    if (this.refreshTimer?.active) {
      if (dueAt >= this.refreshTimerDueAt) return;
      this.refreshTimer.dispose();
    }
    this.refreshTimer = undefined;
    if (dueAt <= now) {
      this.startRefresh();
      return;
    }
    this.refreshTimerDueAt = dueAt;
    this.refreshTimer = this.clock.schedule(dueAt - now, () => {
      this.refreshTimer = undefined;
      this.startRefresh();
    });
  }

  private startRefresh(): void {
    if (this.refreshRun || this.scope.state !== 'open') return;
    this.trailing = undefined;
    const run = this.scope.run('refresh', (signal) => this.refreshOnce(signal));
    this.refreshRun = run;
    void run.exit.then(() => {
      if (this.refreshRun === run) this.refreshRun = undefined;
      const trailing = this.trailing;
      this.trailing = undefined;
      if (trailing && this.scope.state === 'open') this.scheduleRefresh(trailing);
    });
  }

  private async refreshOnce(signal: AbortSignal): Promise<void> {
    const startedAt = this.clock.now();
    const startedUnattached = !this.attached;
    if (startedUnattached) this.needsGapClose = true;
    this.beginListing();
    try {
      const maxEntries = this.options.maxEntries ?? DEFAULT_MAX_ROOT_ENTRIES;
      const listing = await this.options.runScan(signal, () =>
        this.options.lister.listAll({ signal, maxEntries })
      );
      const table = PathTable.fromFiles(listing.files, {
        caseInsensitive: this.options.caseInsensitive,
      });

      // A patch round already resolving against the old table finishes before the swap.
      if (this.activePatch) await waitWithSignal(this.activePatch, signal, 'Root index cancelled');
      if (signal.aborted) return;

      this.table = table;
      if (listing.truncated && !this.entryCapReported) {
        this.entryCapReported = true;
        this.options.onEntryCapReached?.(this.options.root.rootPath, maxEntries);
      }
      if (!startedUnattached) this.needsGapClose = false;
      this.consecutiveFailures = 0;
      this.backoffUntil = 0;
      this.nextAllowedAt = this.spacingAfter(startedAt);
      this.currentStatus.set({ kind: 'ready' });
    } catch (error) {
      if (signal.aborted || this.scope.state !== 'open') return;
      this.recordFailure(startedAt, error);
    } finally {
      this.endListing();
    }
  }

  private recordFailure(startedAt: number, error: unknown): void {
    const delayMs = this.retrySchedule.delayFor(this.consecutiveFailures) ?? REFRESH_MAX_SPACING_MS;
    this.consecutiveFailures += 1;
    const now = this.clock.now();
    this.backoffUntil = now + delayMs;
    this.nextAllowedAt = this.spacingAfter(startedAt);
    if (this.table) {
      // The previous listing stays searchable; a stale index beats an empty one.
      this.report('file-search refresh failed; keeping the previous listing', error);
    } else {
      this.currentStatus.set({ kind: 'failed', failure: this.classifyFailure(error) });
      this.report('file-search listing failed', error);
    }
    // The backoff timer owns retries: events never trigger a listing on their own after this.
    if (!this.trailing) this.trailing = { urgent: false };
  }

  private spacingAfter(startedAt: number): number {
    const end = this.clock.now();
    const duration = Math.max(0, end - startedAt);
    const spacing = Math.min(
      REFRESH_MAX_SPACING_MS,
      Math.max(REFRESH_MIN_INTERVAL_MS, duration * REFRESH_DURATION_FACTOR)
    );
    return end + spacing;
  }

  private beginListing(): void {
    this.listing = true;
    // Queued paths are already covered by the listing; replaying them afterwards is harmless.
    for (const path of this.pending) this.addReplayPath(path);
    this.pending.clear();
  }

  private endListing(): void {
    this.listing = false;
    if (this.replayOverflowed) {
      this.replayOverflowed = false;
      this.replay.clear();
      if (this.scope.state === 'open') {
        this.trailing = { urgent: this.trailing?.urgent ?? false };
      }
      return;
    }
    if (!this.table) {
      // Nothing to patch: the next listing sees the current state anyway.
      this.replay.clear();
      return;
    }
    for (const path of this.replay) this.pending.add(path);
    this.replay.clear();
    this.kickDrain();
  }

  private addReplayPath(path: PortableRelativePath): void {
    if (this.replayOverflowed) return;
    if (this.replay.size >= REPLAY_PATH_LIMIT) {
      this.replayOverflowed = true;
      this.replay.clear();
      return;
    }
    this.replay.add(path);
  }

  // ---------------------------------------------------------------------------------------------
  // Watcher events

  private enqueueEvents(events: WatchEvent[]): void {
    if (this.scope.state !== 'open' || events.length === 0) return;
    if (events.every((event) => event.kind === 'update') && this.status.kind === 'ready') return;

    const paths = affectedSubtrees(events, this.options.root.rootPath, this.options.exclusions);
    if (paths.length === 0) return;
    if (paths.some((entry) => entry === ROOT_RELATIVE_PATH)) {
      this.requestRefresh({ urgent: false });
      return;
    }
    if (this.listing) {
      for (const path of paths) this.addReplayPath(path);
      return;
    }
    // No table yet (waiting for the first listing, or it failed): the next listing covers it.
    if (!this.table) return;
    for (const path of paths) this.pending.add(path);
    this.kickDrain();
  }

  private kickDrain(): void {
    if (this.drainRun || this.pending.size === 0 || this.scope.state !== 'open') return;
    const run = this.scope.run('watch-patch', (signal) => this.drainLoop(signal));
    this.drainRun = run;
    void run.exit.then((exit) => {
      if (this.drainRun === run) this.drainRun = undefined;
      if (exit.kind === 'failure' && !this.scope.signal.aborted) {
        this.report('file-search watcher patch failed', exit.error);
      }
      if (this.scope.state === 'open' && !this.listing) this.kickDrain();
    });
  }

  private async drainLoop(signal: AbortSignal): Promise<void> {
    while (this.pending.size > 0 && !this.listing && this.table && !signal.aborted) {
      if (this.lastPatchAt !== undefined) {
        const waitMs = this.lastPatchAt + PATCH_MIN_GAP_MS - this.clock.now();
        if (waitMs > 0) await this.clock.sleep(waitMs, { signal });
        if (this.listing || !this.table) return;
      }
      const paths = reduceToSubtrees([...this.pending]);
      this.pending.clear();
      if (paths.length === 0) continue;
      const patch = this.patchOnce(paths, this.table, signal);
      this.activePatch = patch;
      try {
        await patch;
      } finally {
        if (this.activePatch === patch) this.activePatch = undefined;
        this.lastPatchAt = this.clock.now();
      }
    }
  }

  private async patchOnce(
    paths: PortableRelativePath[],
    table: PathTable,
    signal: AbortSignal
  ): Promise<void> {
    try {
      const resolution = await this.options.runScan(signal, () =>
        this.options.lister.resolveChanges(paths, {
          signal,
          isIndexedFile: (path) => table.hasFile(path),
        })
      );
      if (signal.aborted) return;
      if (resolution.kind === 'relist-required') {
        this.requestRefresh({ urgent: false });
        return;
      }
      // A listing swapped in meanwhile already reflects these paths.
      if (this.table !== table) return;
      if (resolution.patches.length > 0) table.apply(resolution.patches);
    } catch (error) {
      if (signal.aborted || this.scope.state !== 'open') return;
      this.report('file-search watcher patch failed', error);
      this.requestRefresh({ urgent: false });
    }
  }

  private report(context: string, error: unknown): void {
    this.options.onError?.(context, error);
  }

  private classifyFailure(error: unknown): RootIndexFailure {
    const expected = toExpectedRootOrIndexError(
      this.root,
      error,
      'The file-search index could not be built',
      'path-index'
    );
    return expected ? { expected } : { unexpected: error };
  }
}

/** Drops duplicates and paths below another path of the set. */
function reduceToSubtrees(paths: readonly PortableRelativePath[]): PortableRelativePath[] {
  const unique = new Set(paths);
  const ordered = [...unique].sort((left, right) => depth(left) - depth(right));
  return ordered.filter((candidate) => !hasAncestorIn(candidate, unique));
}

function hasAncestorIn(
  candidate: PortableRelativePath,
  set: ReadonlySet<PortableRelativePath>
): boolean {
  let index = candidate.lastIndexOf('/');
  while (index > 0) {
    if (set.has(candidate.slice(0, index) as PortableRelativePath)) return true;
    index = candidate.lastIndexOf('/', index - 1);
  }
  return false;
}

function depth(path: PortableRelativePath): number {
  return path === '' ? 0 : path.split('/').length;
}

/** Building/ready re-announcements are no-ops; failures always publish. */
function sameSteadyStatus(left: RootIndexStatus, right: RootIndexStatus): boolean {
  return left.kind === right.kind && left.kind !== 'failed';
}
