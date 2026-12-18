import os from 'node:os';
import path from 'node:path';
import { ok } from '@emdash/shared';
import { createScope } from '@emdash/shared/concurrency';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HostAbsolutePath } from '#primitives/path/api';
import type { IWatchService } from '#services/fs-watch/api';
import { DefaultFileSearchExclusions } from '../exclusions';
import type { RegisteredRoot } from '../root/registered-root';
import { FakeRootPathLister, type FakeListingStep } from '../testing/fake-path-lister';
import { hostPath as absolute } from '../testing/paths';
import { RootIndex } from './index/root-index';
import { searchRootPaths } from './root-path-search';

const WORKSPACE = path.join(os.tmpdir(), 'emdash-root-path-search-workspace');
const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe('searchRootPaths', () => {
  it('reports a root that is still building as not ready', () => {
    const root = createRoot({ kind: 'gate', release: new Promise(() => {}), then: files([]) });

    expect(searchRootPaths(root, pathInput(absolute(WORKSPACE)))).toMatchObject({
      success: false,
      error: { type: 'index-not-ready' },
    });
  });

  it('serves hits from the in-memory table once the root is ready', async () => {
    const root = createRoot(files(['src/app.ts', 'src/button.tsx', 'README.md']));
    await vi.waitFor(() => expect(root.index.status.kind).toBe('ready'));

    expect(searchRootPaths(root, { ...pathInput(absolute(WORKSPACE)), query: 'button' })).toEqual({
      success: true,
      data: { hits: [{ path: 'src/button.tsx', kind: 'file' }] },
    });
  });

  it('maps expected listing failures while throwing invariant failures', async () => {
    const workspace = absolute(WORKSPACE);
    const missing = Object.assign(new Error('gone'), { code: 'ENOENT' });
    const failed = createRoot({ kind: 'fail', error: missing });
    await vi.waitFor(() => {
      expect(searchRootPaths(failed, pathInput(workspace))).toMatchObject({
        success: false,
        error: { type: 'root-unavailable', reason: 'not-found' },
      });
    });

    const invariant = new Error('path-index invariant failed');
    const broken = createRoot({ kind: 'fail', error: invariant });
    await vi.waitFor(() => expect(broken.index.status.kind).toBe('failed'));
    expect(() => searchRootPaths(broken, pathInput(workspace))).toThrow(invariant);
  });
});

class NoopWatchService implements IWatchService {
  watch() {
    return { ready: async () => ok(undefined), release: async () => {} };
  }

  async dispose(): Promise<void> {}
}

function files(paths: readonly string[]): FakeListingStep {
  return { kind: 'files', files: paths };
}

function createRoot(step: FakeListingStep): RegisteredRoot {
  const scope = createScope({ label: 'root-path-search-test' });
  cleanups.push(() => scope.dispose());
  const record = { id: 1, rootKey: 'root-key', rootPath: WORKSPACE };
  const index = new RootIndex({
    root: record,
    lister: new FakeRootPathLister(step),
    watcher: new NoopWatchService(),
    exclusions: new DefaultFileSearchExclusions({ caseSensitive: true }),
    scope,
    runScan: async (_signal, operation) => operation(),
    runWatchStart: async (_signal, operation) => operation(),
  });
  index.start();
  return { record, index, scope, exclusionsFingerprint: '[]' };
}

function pathInput(root: HostAbsolutePath) {
  return { root, query: '', kinds: ['file' as const] };
}
