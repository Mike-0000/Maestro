import { mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { err, ok, type Result } from '@emdash/shared';
import { createScope, type Scope } from '@emdash/shared/concurrency';
import { retrySchedules } from '@emdash/shared/scheduling';
import { createManualClock, deferred, type ManualClock } from '@emdash/shared/testing';
import { observe } from '@emdash/wire/state';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { IWatchService, WatchEvent, WatchHandle, WatchOptions } from '#services/fs-watch/api';
import { DefaultFileSearchExclusions } from '../../exclusions';
import { FakeRootPathLister, type FakeListingStep } from '../../testing/fake-path-lister';
import {
  INITIAL_ATTACH_WAIT_MS,
  PATCH_MIN_GAP_MS,
  REFRESH_DURATION_FACTOR,
  REFRESH_MIN_INTERVAL_MS,
  RootIndex,
} from './root-index';

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe('RootIndex', () => {
  it('lists once after the watcher attaches and becomes searchable', async () => {
    const attach = deferred<Result<void, unknown>>();
    const harness = await createHarness({
      steps: [files(['src/app.ts', 'README.md'])],
      watcher: new FakeWatchService(attach.promise),
    });

    await settle();
    expect(harness.lister.listCount).toBe(0);
    expect(harness.index.status).toEqual({ kind: 'building' });

    attach.resolve(ok(undefined));
    await waitForStatus(harness.index, 'ready');
    expect(paths(harness.index)).toEqual(['README.md', 'src/app.ts']);
    expect(harness.index.search('app', ['file', 'directory'], 10)).toEqual([
      { path: 'src/app.ts', kind: 'file' },
    ]);
    await vi.waitFor(() => expect(harness.index.watcherHealth).toBe('live'));

    // Attached before listing: no gap-closing second listing, however long we wait.
    await harness.clock.advanceBy(10 * REFRESH_MIN_INTERVAL_MS);
    await settle();
    expect(harness.lister.listCount).toBe(1);
  });

  it('starts the first listing after the attach wait and closes the gap once attached', async () => {
    const attach = deferred<Result<void, unknown>>();
    const harness = await createHarness({
      steps: [files(['a.ts'])],
      watcher: new FakeWatchService(attach.promise),
    });

    await harness.clock.advanceBy(INITIAL_ATTACH_WAIT_MS - 1);
    expect(harness.lister.listCount).toBe(0);
    await harness.clock.advanceBy(1);
    await waitForStatus(harness.index, 'ready');
    expect(harness.lister.listCount).toBe(1);

    attach.resolve(ok(undefined));
    // The gap-closing listing is urgent: it ignores the minimum interval.
    await vi.waitFor(() => expect(harness.lister.listCount).toBe(2));
    await vi.waitFor(() => expect(harness.index.watcherHealth).toBe('live'));
    await harness.clock.advanceBy(10 * REFRESH_MIN_INTERVAL_MS);
    await settle();
    expect(harness.lister.listCount).toBe(2);
  });

  it('lists immediately when the watcher cannot attach, and keeps polling through the scheduler', async () => {
    const failure = Object.assign(new Error('watch backend unavailable'), { code: 'EIO' });
    const harness = await createHarness({
      steps: [files(['a.ts'])],
      watcher: new FakeWatchService(err(failure)),
      watchRetrySchedule: retrySchedules.never(),
      degradedPollMs: 5,
    });

    await waitForStatus(harness.index, 'ready');
    expect(harness.index.watcherHealth).toBe('degraded');
    expect(harness.lister.listCount).toBe(1);

    // Many polls fire in real time, but listings follow the scheduler's spacing.
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(harness.lister.listCount).toBe(1);
    await harness.clock.advanceBy(REFRESH_MIN_INTERVAL_MS);
    await vi.waitFor(() => expect(harness.lister.listCount).toBe(2));
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(harness.lister.listCount).toBe(2);
  });

  it('does not retry watcher attachment for a definitively missing root', async () => {
    const missing = Object.assign(new Error('root missing'), { code: 'ENOENT' });
    const watcher = new FakeWatchService(err(missing));
    const harness = await createHarness({
      steps: [files([])],
      watcher,
      watchRetrySchedule: retrySchedules.fixed(1, 5),
    });

    await vi.waitFor(() => expect(harness.index.watcherHealth).toBe('degraded'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(watcher.watchCount).toBe(1);
  });

  it('patches the table from watcher events, at most one round per patch gap', async () => {
    const harness = await createHarness({ steps: [files(['src/old.ts', 'src/keep.ts'])] });
    await waitForStatus(harness.index, 'ready');
    harness.lister.resolve = (changed) => ({
      kind: 'patches',
      patches: changed.map((changedPath) =>
        changedPath === 'src/old.ts'
          ? { kind: 'delete-subtree' as const, path: changedPath }
          : { kind: 'upsert-file' as const, path: changedPath }
      ),
    });

    harness.watcher.emit([
      { kind: 'delete', path: harness.native('src/old.ts') },
      { kind: 'create', path: harness.native('src/new.ts') },
    ]);
    await vi.waitFor(() => expect(paths(harness.index)).toEqual(['src/keep.ts', 'src/new.ts']));

    harness.watcher.emit([{ kind: 'create', path: harness.native('lib/next.ts') }]);
    await settle();
    expect(harness.lister.resolveCalls).toHaveLength(1);
    await harness.clock.advanceBy(PATCH_MIN_GAP_MS);
    await vi.waitFor(() => expect(paths(harness.index)).toContain('lib/next.ts'));
    expect(harness.lister.resolveCalls).toEqual([['src/old.ts', 'src/new.ts'], ['lib/next.ts']]);
    expect(harness.lister.listCount).toBe(1);
  });

  it('ignores update-only batches and excluded paths once ready', async () => {
    const harness = await createHarness({
      steps: [files(['a.ts'])],
      patterns: ['node_modules'],
    });
    await waitForStatus(harness.index, 'ready');

    harness.watcher.emit([{ kind: 'update', path: harness.native('a.ts') }]);
    harness.watcher.emit([{ kind: 'create', path: harness.native('node_modules/x/index.js') }]);
    await settle();

    expect(harness.lister.resolveCalls).toEqual([]);
    expect(harness.lister.listCount).toBe(1);
  });

  it('never relists for changes the lister resolves as ignored', async () => {
    const harness = await createHarness({ steps: [files(['a.ts'])] });
    await waitForStatus(harness.index, 'ready');
    // A lister drops paths under ignored directories (e.g. Saved/) without patches.
    harness.lister.resolve = () => ({ kind: 'patches', patches: [] });

    for (let round = 0; round < 5; round += 1) {
      harness.watcher.emit([{ kind: 'create', path: harness.native(`Saved/build-${round}.log`) }]);
      await harness.clock.advanceBy(PATCH_MIN_GAP_MS);
      await settle();
    }
    await harness.clock.advanceBy(10 * REFRESH_MIN_INTERVAL_MS);
    await settle();

    expect(harness.lister.resolveCalls.length).toBeGreaterThan(0);
    expect(harness.lister.listCount).toBe(1);
    expect(paths(harness.index)).toEqual(['a.ts']);
  });

  it('replays events seen during a listing against the new table', async () => {
    const gate = deferred<void>();
    const harness = await createHarness({
      steps: [{ kind: 'gate', release: gate.promise, then: files(['listed.ts']) }],
    });
    await vi.waitFor(() => expect(harness.lister.listCount).toBe(1));

    harness.watcher.emit([{ kind: 'create', path: harness.native('late.ts') }]);
    await settle();
    expect(harness.lister.resolveCalls).toEqual([]);

    gate.resolve();
    await waitForStatus(harness.index, 'ready');
    await vi.waitFor(() => expect(paths(harness.index)).toEqual(['late.ts', 'listed.ts']));
    expect(harness.lister.listCount).toBe(1);
  });

  it('coalesces a resync storm into one rate-limited listing and one trailing listing', async () => {
    const harness = await createHarness({ steps: [files(['a.ts'])] });
    await waitForStatus(harness.index, 'ready');

    for (let count = 0; count < 100; count += 1) harness.watcher.resync();
    await settle();
    expect(harness.lister.listCount).toBe(1);
    await harness.clock.advanceBy(REFRESH_MIN_INTERVAL_MS - 1);
    expect(harness.lister.listCount).toBe(1);

    const gate = deferred<void>();
    harness.lister.script({ kind: 'gate', release: gate.promise, then: files(['a.ts']) });
    await harness.clock.advanceBy(1);
    await vi.waitFor(() => expect(harness.lister.listCount).toBe(2));

    // A storm during the listing queues exactly one trailing run.
    for (let count = 0; count < 100; count += 1) harness.watcher.resync();
    // The listing takes 4 s: the next one waits 5 x 4 s = 20 s after it ends.
    await harness.clock.advanceBy(4_000);
    gate.resolve();
    await vi.waitFor(() => expect(harness.index.status.kind).toBe('ready'));
    await settle();
    expect(harness.lister.listCount).toBe(2);

    await harness.clock.advanceBy(4_000 * REFRESH_DURATION_FACTOR - 1);
    expect(harness.lister.listCount).toBe(2);
    await harness.clock.advanceBy(1);
    await vi.waitFor(() => expect(harness.lister.listCount).toBe(3));
    await harness.clock.advanceBy(10 * REFRESH_MIN_INTERVAL_MS);
    await settle();
    expect(harness.lister.listCount).toBe(3);
  });

  it('relists once for root-level events', async () => {
    const harness = await createHarness({ steps: [files(['a.ts'])] });
    await waitForStatus(harness.index, 'ready');

    harness.watcher.emit([{ kind: 'create', path: harness.rootPath }]);
    harness.watcher.emit([{ kind: 'delete', path: harness.rootPath }]);
    await harness.clock.advanceBy(REFRESH_MIN_INTERVAL_MS);
    await vi.waitFor(() => expect(harness.lister.listCount).toBe(2));
    await harness.clock.advanceBy(10 * REFRESH_MIN_INTERVAL_MS);
    await settle();
    expect(harness.lister.listCount).toBe(2);
  });

  it('escalates relist-required and failed patch rounds to a rate-limited listing', async () => {
    const onError = vi.fn();
    const harness = await createHarness({ steps: [files(['a.ts'])], onError });
    await waitForStatus(harness.index, 'ready');

    harness.lister.resolve = () => ({ kind: 'relist-required', reason: 'ignore rules changed' });
    harness.watcher.emit([{ kind: 'create', path: harness.native('.gitignore') }]);
    await harness.clock.advanceBy(PATCH_MIN_GAP_MS);
    harness.lister.resolve = () => {
      throw new Error('git check-ignore failed');
    };
    harness.watcher.emit([{ kind: 'create', path: harness.native('b.ts') }]);
    await harness.clock.advanceBy(PATCH_MIN_GAP_MS);
    await settle();

    expect(harness.lister.resolveCalls).toHaveLength(2);
    expect(onError).toHaveBeenCalledWith('file-search watcher patch failed', expect.any(Error));
    expect(harness.lister.listCount).toBe(1);
    expect(harness.index.status).toEqual({ kind: 'ready' });

    await harness.clock.advanceBy(REFRESH_MIN_INTERVAL_MS);
    await vi.waitFor(() => expect(harness.lister.listCount).toBe(2));
    await harness.clock.advanceBy(10 * REFRESH_MIN_INTERVAL_MS);
    await settle();
    expect(harness.lister.listCount).toBe(2);
  });

  it('backs off after a failed first listing, ignores events meanwhile, and recovers', async () => {
    const missing = Object.assign(new Error('root missing'), { code: 'ENOENT' });
    const harness = await createHarness({
      steps: [
        { kind: 'fail', error: missing },
        { kind: 'fail', error: missing },
        files(['back.ts']),
      ],
      refreshRetrySchedule: retrySchedules.exponential({ initialMs: 20_000, maxMs: 300_000 }),
    });

    await waitForStatus(harness.index, 'failed');
    expect(harness.index.status).toMatchObject({
      kind: 'failed',
      failure: { expected: { type: 'root-unavailable', reason: 'not-found' } },
    });

    // Events and resyncs while failed never start a listing on their own.
    harness.watcher.emit([{ kind: 'create', path: harness.native('x.ts') }]);
    harness.watcher.emit([{ kind: 'create', path: harness.rootPath }]);
    harness.watcher.resync();
    await harness.clock.advanceBy(20_000 - 1);
    await settle();
    expect(harness.lister.listCount).toBe(1);
    expect(harness.lister.resolveCalls).toEqual([]);

    await harness.clock.advanceBy(1);
    await vi.waitFor(() => expect(harness.lister.listCount).toBe(2));
    await settle();
    // Second failure doubles the backoff.
    await harness.clock.advanceBy(40_000 - 1);
    await settle();
    expect(harness.lister.listCount).toBe(2);
    await harness.clock.advanceBy(1);
    await waitForStatus(harness.index, 'ready');
    expect(paths(harness.index)).toEqual(['back.ts']);
  });

  it('keeps the previous table searchable when a later listing fails', async () => {
    const onError = vi.fn();
    const harness = await createHarness({ steps: [files(['kept.ts'])], onError });
    await waitForStatus(harness.index, 'ready');
    const statuses: string[] = [];
    observe(harness.index.statusChanges, (snapshot) => statuses.push(snapshot.value.kind), {
      scope: harness.scope,
    });

    harness.lister.script({ kind: 'fail', error: new Error('git exploded') });
    harness.watcher.resync();
    await harness.clock.advanceBy(REFRESH_MIN_INTERVAL_MS);
    await vi.waitFor(() =>
      expect(onError).toHaveBeenCalledWith(
        'file-search refresh failed; keeping the previous listing',
        expect.any(Error)
      )
    );

    expect(harness.index.status).toEqual({ kind: 'ready' });
    expect(statuses.every((status) => status === 'ready')).toBe(true);
    expect(paths(harness.index)).toEqual(['kept.ts']);
  });

  it('reports the entry cap once per index lifetime', async () => {
    const capped: Array<[string, number]> = [];
    const harness = await createHarness({
      steps: [files(['a.ts', 'b.ts', 'c.ts', 'd.ts'])],
      maxEntries: 2,
      onEntryCapReached: (rootPath, max) => capped.push([rootPath, max]),
    });
    await waitForStatus(harness.index, 'ready');

    harness.watcher.resync();
    await harness.clock.advanceBy(REFRESH_MIN_INTERVAL_MS);
    await vi.waitFor(() => expect(harness.lister.listCount).toBe(2));
    await settle();

    expect(paths(harness.index)).toEqual(['a.ts', 'b.ts']);
    expect(capped).toEqual([[harness.rootPath, 2]]);
  });

  it('cancels in-flight work and ignores later events after disposal', async () => {
    const gate = deferred<void>();
    const harness = await createHarness({
      steps: [{ kind: 'gate', release: gate.promise, then: files(['a.ts']) }],
    });
    await vi.waitFor(() => expect(harness.lister.listCount).toBe(1));

    await harness.scope.dispose();
    expect(harness.lister.listCalls[0]?.signal.aborted).toBe(true);
    gate.resolve();
    harness.watcher.emit([{ kind: 'create', path: harness.rootPath }]);
    harness.watcher.resync();
    await harness.clock.advanceBy(10 * REFRESH_MIN_INTERVAL_MS);
    await settle();

    expect(harness.lister.listCount).toBe(1);
    expect(harness.index.status).toEqual({ kind: 'building' });
    expect(harness.watcher.releaseCount).toBe(1);
  });
});

type FakeReadyOutcome = Result<void, unknown> | Promise<Result<void, unknown>> | 'pending';

class FakeWatchService implements IWatchService {
  private onEvents: ((events: WatchEvent[]) => void) | undefined;
  private onResync: (() => void) | undefined;
  private readonly readyOutcomes: FakeReadyOutcome[];
  watchCount = 0;
  releaseCount = 0;

  /** Each attachment consumes the next outcome; the final outcome repeats. */
  constructor(...readyOutcomes: FakeReadyOutcome[]) {
    this.readyOutcomes = readyOutcomes.length > 0 ? readyOutcomes : [ok(undefined)];
  }

  watch(
    _root: string,
    onEvents: (events: WatchEvent[]) => void,
    options: WatchOptions = {}
  ): WatchHandle {
    const outcome =
      this.readyOutcomes[Math.min(this.watchCount, this.readyOutcomes.length - 1)] ?? ok(undefined);
    this.watchCount += 1;
    this.onEvents = onEvents;
    this.onResync = options.onResync;
    return {
      ready: () =>
        outcome === 'pending' ? new Promise<never>(() => {}) : Promise.resolve(outcome),
      release: async () => {
        this.releaseCount += 1;
      },
    };
  }

  emit(events: WatchEvent[]): void {
    this.onEvents?.(events);
  }

  resync(): void {
    this.onResync?.();
  }

  async dispose(): Promise<void> {}
}

type Harness = Readonly<{
  index: RootIndex;
  lister: FakeRootPathLister;
  watcher: FakeWatchService;
  clock: ManualClock;
  scope: Scope;
  rootPath: string;
  native(relative: string): string;
}>;

async function createHarness(options: {
  steps: FakeListingStep[];
  watcher?: FakeWatchService;
  patterns?: string[];
  maxEntries?: number;
  watchRetrySchedule?: ReturnType<typeof retrySchedules.never>;
  refreshRetrySchedule?: ReturnType<typeof retrySchedules.never>;
  degradedPollMs?: number;
  onError?: (context: string, error: unknown) => void;
  onEntryCapReached?: (rootPath: string, maxEntries: number) => void;
}): Promise<Harness> {
  const rootPath = await createRoot();
  const scope = createScope({ label: 'root-index-test' });
  cleanups.push(() => scope.dispose());
  const clock = createManualClock();
  const lister = new FakeRootPathLister(...options.steps);
  const watcher = options.watcher ?? new FakeWatchService();
  const index = new RootIndex({
    root: { id: 1, rootKey: 'root-key', rootPath },
    lister,
    watcher,
    exclusions: new DefaultFileSearchExclusions({
      caseSensitive: true,
      patterns: options.patterns ?? [],
    }),
    scope,
    clock,
    runScan: async (_signal, operation) => operation(),
    runWatchStart: async (_signal, operation) => operation(),
    watchRetrySchedule: options.watchRetrySchedule,
    refreshRetrySchedule:
      options.refreshRetrySchedule ??
      retrySchedules.exponential({ initialMs: 5_000, maxMs: 300_000 }),
    degradedPollMs: options.degradedPollMs,
    maxEntries: options.maxEntries,
    caseInsensitive: false,
    onError: options.onError,
    onEntryCapReached: options.onEntryCapReached,
  });
  index.start();
  return {
    index,
    lister,
    watcher,
    clock,
    scope,
    rootPath,
    native: (relative) => path.join(rootPath, ...relative.split('/')),
  };
}

function files(list: readonly string[]): FakeListingStep {
  return { kind: 'files', files: list };
}

function paths(index: RootIndex): string[] {
  return index
    .search('', ['file'], 100)
    .map((hit) => hit.path)
    .sort();
}

async function waitForStatus(index: RootIndex, kind: 'ready' | 'failed'): Promise<void> {
  await vi.waitFor(() => expect(index.status.kind).toBe(kind));
}

/** Lets queued promise chains (runs, limiter hops, patch rounds) run to quiescence. */
async function settle(): Promise<void> {
  for (let index = 0; index < 10; index += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

async function createRoot(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'emdash-root-index-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  return realpath(root);
}
