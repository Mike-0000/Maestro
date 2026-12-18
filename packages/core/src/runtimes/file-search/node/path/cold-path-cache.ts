import { err, ok, type Result } from '@emdash/shared';
import type { Run, Scope } from '@emdash/shared/concurrency';
import { systemClock, type Clock, type TimerHandle } from '@emdash/shared/scheduling';
import { canonicalExclusionPatterns } from '#primitives/exclusion-policy/api';
import {
  PATH_SEARCH_DEFAULT_LIMIT,
  type PathSearchError,
  type PathSearchInput,
  type PathSearchResult,
} from '#runtimes/file-search/api';
import { indexNotReady, toExpectedRootOrIndexError } from '../error-mapping';
import type { FileSearchExclusions } from '../exclusions';
import { hostAbsolutePathFromNative } from '../native-paths';
import type { NodeFileSearchRootResolver } from '../root/root-identity';
import { PathTable } from './index/path-table';
import {
  DEFAULT_MAX_ROOT_ENTRIES,
  type PathListing,
  type RootPathLister,
} from './listing/path-lister';

/** How long a cold search waits for its listing before answering `index-not-ready`. */
export const COLD_SEARCH_WAIT_MS = 1_500;
/** A cold listing unused for this long is dropped. */
export const COLD_IDLE_TTL_MS = 60_000;
/** Cold listings kept at once; the least recently used goes first. */
export const COLD_MAX_ROOTS = 4;
/** A failed cold listing is retried by the first search after this long. */
export const COLD_FAILURE_RETRY_MS = 5_000;
/**
 * A listing older than this is re-listed in the background by the next search, which still
 * answers from it: a root searched often enough never idles out, so age alone bounds staleness.
 */
export const COLD_MAX_AGE_MS = 300_000;

type RunLimited = <T>(signal: AbortSignal, operation: () => Promise<T>) => Promise<T>;

type ColdListingState =
  | Readonly<{ kind: 'listing' }>
  | Readonly<{ kind: 'ready'; table: PathTable; listedAt: number }>
  | Readonly<{ kind: 'failed'; error: unknown; failedAt: number }>;

type ColdEntry = {
  key: string;
  rootKey: string;
  rootPath: string;
  lister: RootPathLister;
  state: ColdListingState;
  settled: Promise<void>;
  run: Run<void>;
  /** The background re-list of an aged listing, at most one at a time. */
  refresh: Run<void> | undefined;
  idleTimer: TimerHandle | undefined;
};

export type ColdPathCacheOptions = Readonly<{
  resolver: NodeFileSearchRootResolver;
  compileExclusions(patterns: readonly string[]): FileSearchExclusions;
  defaultExclusionPatterns: readonly string[];
  createLister(rootPath: string, exclusions: FileSearchExclusions): RootPathLister;
  runScan: RunLimited;
  scope: Scope;
  clock?: Clock;
  waitMs?: number;
  idleTtlMs?: number;
  maxRoots?: number;
  maxEntries?: number;
  maxAgeMs?: number;
  onError?: (context: string, error: unknown) => void;
}>;

/**
 * Path search for roots nobody holds a lease on (for example a project lookup of an inactive
 * workspace): one-shot listings without a watcher, shared per root and exclusion set, kept for a
 * short idle time in a small LRU.
 */
export class ColdPathCache {
  private readonly entries = new Map<string, ColdEntry>();
  private readonly clock: Clock;

  constructor(private readonly options: ColdPathCacheOptions) {
    this.clock = options.clock ?? systemClock;
    options.scope.add(() => this.clear());
  }

  async search(input: PathSearchInput): Promise<Result<PathSearchResult, PathSearchError>> {
    const resolved = await this.options.resolver.resolve(input.root);
    if (!resolved.success) return resolved;
    if (this.options.scope.state !== 'open') {
      throw new Error('File-search cold path cache is disposed');
    }
    const patterns = canonicalExclusionPatterns(
      input.exclusions ?? this.options.defaultExclusionPatterns
    );
    const key = `${resolved.data.rootKey}\u0000${JSON.stringify(patterns)}`;

    let entry = this.entries.get(key);
    if (entry?.state.kind === 'failed') {
      if (this.clock.now() - entry.state.failedAt >= COLD_FAILURE_RETRY_MS) {
        this.remove(entry);
        entry = undefined;
      }
    }
    entry ??= this.create(key, resolved.data.rootKey, resolved.data.rootPath, patterns);
    this.touch(entry);

    if (entry.state.kind === 'listing') await this.waitBriefly(entry);
    else this.refreshIfAged(entry);
    return this.answer(entry.state, input);
  }

  /** Drops every cold listing of a root (all exclusion sets). */
  evict(rootKey: string): void {
    for (const entry of [...this.entries.values()]) {
      if (entry.rootKey === rootKey) this.remove(entry);
    }
  }

  clear(): void {
    for (const entry of [...this.entries.values()]) this.remove(entry);
  }

  /** Settles when the listing settles or the cold wait elapses, whichever is first. */
  private waitBriefly(entry: ColdEntry): Promise<void> {
    return new Promise((resolve) => {
      const timer = this.clock.schedule(this.options.waitMs ?? COLD_SEARCH_WAIT_MS, resolve, {
        unref: true,
      });
      void entry.settled.then(() => {
        timer.dispose();
        resolve();
      });
    });
  }

  /** Starts one background re-list of an aged listing; the old one serves until it succeeds. */
  private refreshIfAged(entry: ColdEntry): void {
    const state = entry.state;
    if (state.kind !== 'ready' || entry.refresh) return;
    if (this.clock.now() - state.listedAt < (this.options.maxAgeMs ?? COLD_MAX_AGE_MS)) return;
    const run = this.options.scope.run('cold-path-refresh', async (signal) => {
      try {
        const listing = await this.list(entry, signal);
        if (signal.aborted || this.entries.get(entry.key) !== entry) return;
        entry.state = {
          kind: 'ready',
          table: PathTable.fromFiles(listing.files),
          listedAt: this.clock.now(),
        };
      } catch (error) {
        if (signal.aborted) return;
        // Keep serving the previous listing; the next search after another max age retries.
        if (entry.state.kind === 'ready') {
          entry.state = { ...entry.state, listedAt: this.clock.now() };
        }
        this.options.onError?.('file-search cold re-listing failed', error);
      }
    });
    entry.refresh = run;
    void run.exit.then(() => {
      if (entry.refresh === run) entry.refresh = undefined;
    });
  }

  private async list(entry: ColdEntry, signal: AbortSignal): Promise<PathListing> {
    const maxEntries = this.options.maxEntries ?? DEFAULT_MAX_ROOT_ENTRIES;
    const listing = await this.options.runScan(signal, () =>
      entry.lister.listAll({ signal, maxEntries })
    );
    if (listing.truncated) {
      this.options.onError?.(
        'file-search root has more paths than the index keeps; the rest are not searchable',
        { rootPath: entry.rootPath, maxEntries }
      );
    }
    return listing;
  }

  private answer(
    state: ColdListingState,
    input: PathSearchInput
  ): Result<PathSearchResult, PathSearchError> {
    switch (state.kind) {
      case 'listing':
        return err(indexNotReady(input.root));
      case 'ready':
        return ok({
          hits: state.table.search(
            input.query,
            input.kinds,
            input.limit ?? PATH_SEARCH_DEFAULT_LIMIT
          ),
        });
      case 'failed': {
        const expected = toExpectedRootOrIndexError(
          input.root,
          state.error,
          'The file-search index could not be built',
          'path-index'
        );
        if (expected) return err(expected);
        throw state.error;
      }
    }
  }

  private create(
    key: string,
    rootKey: string,
    rootPath: string,
    patterns: readonly string[]
  ): ColdEntry {
    while (this.entries.size >= (this.options.maxRoots ?? COLD_MAX_ROOTS)) {
      const oldest = this.entries.values().next().value;
      if (!oldest) break;
      this.remove(oldest);
    }

    const lister = this.options.createLister(rootPath, this.options.compileExclusions(patterns));
    const entry = {
      key,
      rootKey,
      rootPath,
      lister,
      refresh: undefined,
      idleTimer: undefined,
    } as ColdEntry;
    entry.state = { kind: 'listing' };
    entry.run = this.options.scope.run('cold-path-listing', async (signal) => {
      try {
        const listing = await this.list(entry, signal);
        if (signal.aborted) return;
        entry.state = {
          kind: 'ready',
          table: PathTable.fromFiles(listing.files),
          listedAt: this.clock.now(),
        };
      } catch (error) {
        if (signal.aborted) return;
        entry.state = { kind: 'failed', error, failedAt: this.clock.now() };
        const expected = toExpectedRootOrIndexError(
          hostAbsolutePathFromNative(rootPath),
          error,
          'The file-search index could not be built',
          'path-index'
        );
        if (!expected) this.options.onError?.('file-search cold listing failed', error);
      }
    });
    entry.settled = entry.run.exit.then(() => undefined);
    this.entries.set(key, entry);
    return entry;
  }

  private touch(entry: ColdEntry): void {
    // Re-insert to keep Map order least-recently-used first.
    this.entries.delete(entry.key);
    this.entries.set(entry.key, entry);
    entry.idleTimer?.dispose();
    entry.idleTimer = this.clock.schedule(
      this.options.idleTtlMs ?? COLD_IDLE_TTL_MS,
      () => {
        if (this.entries.get(entry.key) === entry) this.remove(entry);
      },
      { unref: true }
    );
  }

  private remove(entry: ColdEntry): void {
    if (this.entries.get(entry.key) === entry) this.entries.delete(entry.key);
    entry.idleTimer?.dispose();
    entry.idleTimer = undefined;
    entry.run.cancel(new Error('File-search cold listing evicted'));
    entry.refresh?.cancel(new Error('File-search cold listing evicted'));
    entry.refresh = undefined;
  }
}
