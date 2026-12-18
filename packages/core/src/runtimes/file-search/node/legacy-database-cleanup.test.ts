import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { removeLegacyFileSearchDatabase } from './legacy-database-cleanup';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe('removeLegacyFileSearchDatabase', () => {
  it('removes the database, its WAL/SHM/journal siblings and backups, and nothing else', async () => {
    const directory = await createDirectory();
    const databasePath = path.join(directory, 'emdash4-file-search.db');
    const legacy = [
      databasePath,
      `${databasePath}-wal`,
      `${databasePath}-shm`,
      `${databasePath}-journal`,
      `${databasePath}.backup-1-a`,
      `${databasePath}.backup-2-b`,
    ];
    const unrelated = [path.join(directory, 'emdash4.db'), path.join(directory, 'mementos.db')];
    for (const file of [...legacy, ...unrelated]) await fs.writeFile(file, 'x');

    const result = await removeLegacyFileSearchDatabase(databasePath);

    expect([...result.removed].sort()).toEqual([...legacy].sort());
    expect(result.deferred).toEqual([]);
    expect((await fs.readdir(directory)).sort()).toEqual(['emdash4.db', 'mementos.db']);
  });

  it('treats missing files and a missing directory as already clean', async () => {
    const directory = await createDirectory();
    const databasePath = path.join(directory, 'file-search.db');
    await fs.writeFile(`${databasePath}-wal`, 'x');

    await expect(removeLegacyFileSearchDatabase(databasePath)).resolves.toEqual({
      removed: [`${databasePath}-wal`],
      deferred: [],
    });
    await expect(
      removeLegacyFileSearchDatabase(path.join(directory, 'gone', 'file-search.db'))
    ).resolves.toEqual({ removed: [], deferred: [] });
  });

  it('defers locked files to the next start without throwing', async () => {
    const directory = await createDirectory();
    const databasePath = path.join(directory, 'file-search.db');
    await fs.writeFile(databasePath, 'x');
    await fs.writeFile(`${databasePath}-wal`, 'x');
    const onError = vi.fn();
    const rm = vi.fn(async (target: string) => {
      if (target === databasePath) {
        throw Object.assign(new Error('resource busy'), { code: 'EBUSY' });
      }
      if (target.endsWith('-shm')) throw Object.assign(new Error('odd'), { code: 'EIO' });
      await fs.rm(target);
    });

    const result = await removeLegacyFileSearchDatabase(databasePath, {
      rm: rm as unknown as typeof fs.rm,
      onError,
    });

    expect(result).toEqual({ removed: [`${databasePath}-wal`], deferred: [databasePath] });
    expect(onError).toHaveBeenCalledOnce();
    await expect(fs.stat(databasePath)).resolves.toBeTruthy();
  });

  it('skips in-memory and relative database paths', async () => {
    const rm = vi.fn();
    const deps = { rm: rm as unknown as typeof fs.rm };

    await expect(removeLegacyFileSearchDatabase(':memory:', deps)).resolves.toEqual({
      removed: [],
      deferred: [],
    });
    await expect(removeLegacyFileSearchDatabase('file-search.db', deps)).resolves.toEqual({
      removed: [],
      deferred: [],
    });
    expect(rm).not.toHaveBeenCalled();
  });
});

async function createDirectory(): Promise<string> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'emdash-file-search-legacy-'));
  cleanups.push(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}
