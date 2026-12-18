import { mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createScope } from '@emdash/shared/concurrency';
import { createManualClock, deferred, type ManualClock } from '@emdash/shared/testing';
import { afterEach, describe, expect, it } from 'vitest';
import type { HostAbsolutePath } from '#primitives/path/api';
import { DefaultFileSearchExclusions } from '../exclusions';
import { NodeFileSearchRootResolver } from '../root/root-identity';
import { FakeRootPathLister, type FakeListingStep } from '../testing/fake-path-lister';
import { hostPath as absolute } from '../testing/paths';
import {
  COLD_FAILURE_RETRY_MS,
  COLD_IDLE_TTL_MS,
  COLD_MAX_AGE_MS,
  COLD_SEARCH_WAIT_MS,
  ColdPathCache,
} from './cold-path-cache';

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe('ColdPathCache', () => {
  it('serves an unleased root from one shared listing', async () => {
    const root = absolute(await createRoot());
    const { cache, listers } = createCache(() => files(['src/app.ts', 'README.md']));

    const [first, second] = await Promise.all([
      cache.search(input(root, 'app')),
      cache.search(input(root, '')),
    ]);

    expect(first).toEqual({
      success: true,
      data: { hits: [{ path: 'src/app.ts', kind: 'file' }] },
    });
    expect(second).toMatchObject({ success: true, data: { hits: [{}, {}] } });
    expect(listers).toHaveLength(1);
    expect(listers[0]?.listCount).toBe(1);
  });

  it('answers index-not-ready when the listing outlasts the wait, then serves it', async () => {
    const root = absolute(await createRoot());
    const gate = deferred<void>();
    const { cache, clock } = createCache(() => ({
      kind: 'gate',
      release: gate.promise,
      then: files(['slow.ts']),
    }));

    const pending = cache.search(input(root, 'slow'));
    await settleResolution();
    await clock.advanceBy(COLD_SEARCH_WAIT_MS);
    await expect(pending).resolves.toMatchObject({
      success: false,
      error: { type: 'index-not-ready' },
    });

    gate.resolve();
    await expect(cache.search(input(root, 'slow'))).resolves.toEqual({
      success: true,
      data: { hits: [{ path: 'slow.ts', kind: 'file' }] },
    });
  });

  it('lists again after idle expiry and eviction', async () => {
    const root = absolute(await createRoot());
    const { cache, clock, listers } = createCache(() => files(['a.ts']));

    await cache.search(input(root, 'a'));
    await clock.advanceBy(COLD_IDLE_TTL_MS - 1);
    await cache.search(input(root, 'a'));
    expect(listers).toHaveLength(1);

    await clock.advanceBy(COLD_IDLE_TTL_MS);
    await cache.search(input(root, 'a'));
    expect(listers).toHaveLength(2);

    cache.evict(new NodeFileSearchRootResolver().comparisonKey(root));
    await cache.search(input(root, 'a'));
    expect(listers).toHaveLength(3);
  });

  it('re-lists an aged listing in the background while serving the old one', async () => {
    const root = absolute(await createRoot());
    const { cache, clock, listers } = createCache(() => files(['old.ts']));
    const search = () => cache.search({ ...input(root, ''), kinds: ['file' as const] });
    const paths = async () => {
      const result = await search();
      return result.success ? result.data.hits.map((hit) => hit.path) : result;
    };

    await expect(paths()).resolves.toEqual(['old.ts']);
    const lister = listers[0]!;
    const gate = deferred<void>();
    lister.script({ kind: 'gate', release: gate.promise, then: files(['new.ts']) });

    // Searched often enough never to idle out, but older than the max age.
    const ageWhileSearching = async () => {
      for (let elapsed = 0; elapsed < COLD_MAX_AGE_MS; elapsed += COLD_IDLE_TTL_MS / 2) {
        await clock.advanceBy(COLD_IDLE_TTL_MS / 2);
        await search();
      }
    };
    await ageWhileSearching();
    // Served from the old listing while one coalesced re-list runs.
    await expect(paths()).resolves.toEqual(['old.ts']);
    await expect(paths()).resolves.toEqual(['old.ts']);
    expect(lister.listCount).toBe(2);

    gate.resolve();
    await settleResolution();
    await expect(paths()).resolves.toEqual(['new.ts']);
    expect(listers).toHaveLength(1);

    // A failed re-list keeps the previous listing.
    lister.script({ kind: 'fail', error: new Error('boom') });
    await ageWhileSearching();
    await settleResolution();
    expect(lister.listCount).toBe(3);
    await expect(paths()).resolves.toEqual(['new.ts']);
  });

  it('keeps separate listings per exclusion set and drops the least recently used root', async () => {
    const roots = await Promise.all([createRoot(), createRoot(), createRoot()]);
    const { cache, listers } = createCache(() => files(['a.ts']), { maxRoots: 2 });

    await cache.search(input(absolute(roots[0] ?? ''), 'a'));
    await cache.search({ ...input(absolute(roots[0] ?? ''), 'a'), exclusions: ['dist'] });
    expect(listers).toHaveLength(2);

    await cache.search(input(absolute(roots[1] ?? ''), 'a'));
    await cache.search(input(absolute(roots[2] ?? ''), 'a'));
    expect(listers).toHaveLength(4);

    // roots[0] (both entries) fell out of the LRU.
    await cache.search(input(absolute(roots[0] ?? ''), 'a'));
    expect(listers).toHaveLength(5);
  });

  it('maps listing failures and retries them only after a pause', async () => {
    const root = absolute(await createRoot());
    const missing = Object.assign(new Error('gone'), { code: 'ENOENT' });
    let fail = true;
    const { cache, clock, listers } = createCache(() =>
      fail ? { kind: 'fail', error: missing } : files(['back.ts'])
    );

    await expect(cache.search(input(root, 'back'))).resolves.toMatchObject({
      success: false,
      error: { type: 'root-unavailable', reason: 'not-found' },
    });
    fail = false;
    await expect(cache.search(input(root, 'back'))).resolves.toMatchObject({ success: false });
    expect(listers).toHaveLength(1);

    await clock.advanceBy(COLD_FAILURE_RETRY_MS);
    await expect(cache.search(input(root, 'back'))).resolves.toEqual({
      success: true,
      data: { hits: [{ path: 'back.ts', kind: 'file' }] },
    });
  });

  it('returns root resolution errors without listing', async () => {
    const parent = await createRoot();
    const { cache, listers } = createCache(() => files([]));

    await expect(
      cache.search(input(absolute(path.join(parent, 'missing')), ''))
    ).resolves.toMatchObject({
      success: false,
      error: { type: 'root-unavailable', reason: 'not-found' },
    });
    expect(listers).toHaveLength(0);
  });
});

function files(paths: readonly string[]): FakeListingStep {
  return { kind: 'files', files: paths };
}

function input(root: HostAbsolutePath, query: string) {
  return { root, query, kinds: ['file' as const] };
}

function createCache(
  step: () => FakeListingStep,
  options: { maxRoots?: number } = {}
): { cache: ColdPathCache; clock: ManualClock; listers: FakeRootPathLister[] } {
  const scope = createScope({ label: 'cold-path-cache-test' });
  cleanups.push(() => scope.dispose());
  const clock = createManualClock();
  const listers: FakeRootPathLister[] = [];
  const cache = new ColdPathCache({
    resolver: new NodeFileSearchRootResolver(),
    compileExclusions: (patterns) =>
      new DefaultFileSearchExclusions({ caseSensitive: true, patterns }),
    defaultExclusionPatterns: [],
    createLister: () => {
      const lister = new FakeRootPathLister(step());
      listers.push(lister);
      return lister;
    },
    runScan: async (_signal, operation) => operation(),
    scope,
    clock,
    maxRoots: options.maxRoots,
  });
  return { cache, clock, listers };
}

/** Lets the async root resolution reach the listing wait before the clock moves. */
async function settleResolution(): Promise<void> {
  for (let index = 0; index < 20; index += 1) {
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

async function createRoot(): Promise<string> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'emdash-cold-path-cache-'));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  return realpath(directory);
}
