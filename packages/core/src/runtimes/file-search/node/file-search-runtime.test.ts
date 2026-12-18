import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ok } from '@emdash/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { IWatchService } from '#services/fs-watch/api';
import { FileSearchRuntime } from './file-search-runtime';
import { hostPath as absolute } from './testing/paths';

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe('FileSearchRuntime', () => {
  it('composes root lifecycle and path search behind a flat runtime API', async () => {
    const rootPath = await createRoot();
    await mkdir(path.join(rootPath, 'src'));
    await writeFile(path.join(rootPath, 'src', 'index.ts'), 'export {}');
    const watcher = new CountingWatchService();
    const runtime = createRuntime(watcher);
    const root = absolute(rootPath);

    // Attaching to the activeRoot status state IS acquiring the lease.
    const lease = runtime.activeRoots.acquireState({ root }, 'status');
    await lease.ready();
    expect(watcher.watchCount).toBe(1);

    await vi.waitFor(async () => {
      expect(
        await runtime.searchPaths({ root, query: 'index', kinds: ['file'], limit: 20 })
      ).toEqual({
        success: true,
        data: { hits: [{ path: 'src/index.ts', kind: 'file' }] },
      });
    });

    await lease.release();
    await expect(runtime.evictRoot({ root })).resolves.toEqual({
      success: true,
      data: undefined,
    });
    await expect(runtime.evictRoot({ root })).resolves.toEqual({
      success: true,
      data: undefined,
    });
  });

  it('keeps gitignored directories of a git root out of path search', async () => {
    const rootPath = await createRoot();
    git(rootPath, 'init', '--quiet');
    await writeFile(path.join(rootPath, '.gitignore'), 'Saved/\n');
    await mkdir(path.join(rootPath, 'Source'));
    await mkdir(path.join(rootPath, 'Saved', 'Voice'), { recursive: true });
    await writeFile(path.join(rootPath, 'Source', 'game.cpp'), 'int main() {}');
    await writeFile(path.join(rootPath, 'Saved', 'Voice', 'game.log'), 'log');
    const runtime = createRuntime();
    const root = absolute(rootPath);

    const lease = runtime.activeRoots.acquireState({ root }, 'status');
    await lease.ready();
    await vi.waitFor(async () => {
      expect(await runtime.searchPaths({ root, query: 'game', kinds: ['file'] })).toEqual({
        success: true,
        data: { hits: [{ path: 'Source/game.cpp', kind: 'file' }] },
      });
    });
    await lease.release();
  });

  it('serves path search for an unleased root through a cold listing without watchers', async () => {
    const rootPath = await createRoot();
    await writeFile(path.join(rootPath, 'restored.ts'), 'export {}');
    const watcher = new CountingWatchService();
    const runtime = createRuntime(watcher);
    const root = absolute(rootPath);

    await vi.waitFor(async () => {
      expect(await runtime.searchPaths({ root, query: '', kinds: ['file'] })).toEqual({
        success: true,
        data: { hits: [{ path: 'restored.ts', kind: 'file' }] },
      });
    });
    expect(watcher.watchCount).toBe(0);

    await expect(
      runtime.searchPaths({
        root: absolute(path.join(rootPath, 'missing')),
        query: '',
        kinds: ['file'],
      })
    ).resolves.toMatchObject({
      success: false,
      error: { type: 'root-unavailable', reason: 'not-found' },
    });
  });
});

class CountingWatchService implements IWatchService {
  watchCount = 0;

  watch() {
    this.watchCount += 1;
    return { ready: async () => ok(undefined), release: async () => {} };
  }

  async dispose(): Promise<void> {}
}

function createRuntime(watcher: IWatchService = new CountingWatchService()): FileSearchRuntime {
  const runtime = new FileSearchRuntime({ watcher });
  cleanups.push(() => runtime.dispose());
  return runtime;
}

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', args, { cwd, stdio: 'ignore' });
}

async function createRoot(): Promise<string> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'emdash-file-search-runtime-'));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  return realpath(directory);
}
