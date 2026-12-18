import fs from 'node:fs/promises';
import path from 'node:path';
import { nodeErrorCode } from './node-errors';

export type LegacyDatabaseCleanupResult = Readonly<{
  /** Files that existed and were deleted. */
  removed: string[];
  /** Files that are still in use or not deletable now; the next start tries again. */
  deferred: string[];
}>;

export type LegacyDatabaseCleanupDeps = Readonly<{
  rm?: typeof fs.rm;
  readdir?: (directory: string) => Promise<string[]>;
  onError?: (context: string, error: unknown) => void;
}>;

const RETRY_NEXT_START_CODES = new Set(['EBUSY', 'EPERM', 'EACCES']);

/**
 * Deletes the SQLite path index earlier versions persisted (`*-file-search.db` with its WAL,
 * shared-memory, journal and backup siblings). Best effort: never throws, a missing file is not
 * an error, and a locked file stays for the next start.
 */
export async function removeLegacyFileSearchDatabase(
  databasePath: string,
  deps: LegacyDatabaseCleanupDeps = {}
): Promise<LegacyDatabaseCleanupResult> {
  const removed: string[] = [];
  const deferred: string[] = [];
  if (databasePath === ':memory:' || !path.isAbsolute(databasePath)) return { removed, deferred };

  const rm = deps.rm ?? fs.rm;
  const readdir = deps.readdir ?? ((directory: string) => fs.readdir(directory));
  const targets = [
    databasePath,
    `${databasePath}-wal`,
    `${databasePath}-shm`,
    `${databasePath}-journal`,
    ...(await listBackups(databasePath, readdir, deps.onError)),
  ];

  for (const target of targets) {
    try {
      // No `force`: a missing file must surface as ENOENT so `removed` lists real deletions.
      await rm(target);
      removed.push(target);
    } catch (error) {
      const code = nodeErrorCode(error);
      if (code === 'ENOENT') continue;
      if (code !== undefined && RETRY_NEXT_START_CODES.has(code)) {
        deferred.push(target);
        continue;
      }
      deps.onError?.('file-search legacy database file could not be removed', error);
    }
  }
  return { removed, deferred };
}

async function listBackups(
  databasePath: string,
  readdir: (directory: string) => Promise<string[]>,
  onError: LegacyDatabaseCleanupDeps['onError']
): Promise<string[]> {
  const directory = path.dirname(databasePath);
  const prefix = `${path.basename(databasePath)}.backup-`;
  try {
    const names = await readdir(directory);
    return names
      .filter((name) => name.startsWith(prefix))
      .sort()
      .map((name) => path.join(directory, name));
  } catch (error) {
    if (nodeErrorCode(error) !== 'ENOENT') {
      onError?.('file-search legacy database directory could not be read', error);
    }
    return [];
  }
}
