import type { Stats } from 'node:fs';
import { lstat as lstatFromDisk, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { throwIfAborted } from '@emdash/shared/scheduling';
import { portableRelativePathParts, type PortableRelativePath } from '#primitives/path/api';
import type { FileSearchExclusions } from '../../exclusions';
import { containsNativePath } from '../../native-paths';
import { nodeErrorCode } from '../../node-errors';
import type { PathIndexPatch } from '../index/path-index-store';
import type { PathChangeResolution } from './path-lister';

/** More changed paths than this in one batch: a full listing is cheaper than patching. */
export const MAX_CHANGE_PATHS = 2_000;
/** More changed directories than this in one batch: a full listing is cheaper than patching. */
export const MAX_CHANGE_DIRECTORIES = 64;
const CHANGE_LSTAT_CONCURRENCY = 16;
/** Cap for the files listed below one changed directory. */
export const SUBTREE_MAX_ENTRIES = 200_000;

/** Errors on an entry below the root that mean "skip it", never "fail the listing". */
const SKIPPABLE_ENTRY_ERROR_CODES = new Set([
  'ENOENT',
  'ENOTDIR',
  'EACCES',
  'EPERM',
  'ELOOP',
  'EBADF',
  'EBUSY',
]);

/** lstat errors that mean the changed path is gone. */
const MISSING_ENTRY_ERROR_CODES = new Set(['ENOENT', 'ENOTDIR', 'EBADF']);

export function isSkippableEntryError(error: unknown): boolean {
  const code = nodeErrorCode(error);
  return code !== undefined && SKIPPABLE_ENTRY_ERROR_CODES.has(code);
}

/** Case folding of path keys, matching how the volume compares names. */
export function defaultCaseInsensitive(): boolean {
  return process.platform === 'win32' || process.platform === 'darwin';
}

export function foldPathKey(value: string, caseInsensitive: boolean): string {
  return caseInsensitive ? value.toLowerCase() : value;
}

export function parentOf(target: string): string {
  const separator = target.lastIndexOf('/');
  return separator === -1 ? '' : target.slice(0, separator);
}

/**
 * Applies the root's exclusion policy to many paths: `excludes()` checks every ancestor with
 * minimatch, so the verdict for a directory is computed once and shared by its files.
 */
export class ExclusionFilter {
  private readonly directories = new Map<string, boolean>();

  constructor(private readonly exclusions: FileSearchExclusions) {}

  excludes(file: PortableRelativePath): boolean {
    const directory = parentOf(file);
    if (directory !== '' && this.directoryExcluded(directory)) return true;
    return this.exclusions.excludes(file);
  }

  private directoryExcluded(directory: string): boolean {
    let excluded = this.directories.get(directory);
    if (excluded === undefined) {
      excluded = this.exclusions.excludes(directory as PortableRelativePath);
      this.directories.set(directory, excluded);
    }
    return excluded;
  }
}

/** Collects listed files: drops duplicates and stops at the entry cap. */
export class FileCollector {
  readonly files: PortableRelativePath[] = [];
  truncated = false;
  private readonly seen = new Set<string>();

  constructor(
    private readonly maxEntries: number,
    private readonly caseInsensitive: boolean
  ) {}

  /** Returns false once the cap is reached (the caller stops producing). */
  add(file: PortableRelativePath): boolean {
    if (this.truncated) return false;
    const key = foldPathKey(file, this.caseInsensitive);
    if (this.seen.has(key)) return true;
    if (this.files.length >= this.maxEntries) {
      this.truncated = true;
      return false;
    }
    this.seen.add(key);
    this.files.push(file);
    return true;
  }

  /** Removes files after the fact (git reports deletions separately from the index entries). */
  remove(keys: ReadonlySet<string>): void {
    if (keys.size === 0) return;
    const kept = this.files.filter((file) => !keys.has(foldPathKey(file, this.caseInsensitive)));
    this.files.length = 0;
    this.files.push(...kept);
  }
}

/** Resolves to the file kind of a symlink whose target stays inside the root, else null. */
export async function classifySafeSymlink(
  rootPath: string,
  absolutePath: string
): Promise<'file' | 'directory' | null> {
  try {
    const canonical = await realpath(absolutePath);
    if (!containsNativePath(rootPath, canonical)) return null;
    const metadata = await stat(absolutePath);
    if (metadata.isFile()) return 'file';
    if (metadata.isDirectory()) return 'directory';
    return null;
  } catch (error) {
    if (isSkippableEntryError(error)) return null;
    throw error;
  }
}

export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  run: (item: T) => Promise<R>
): Promise<R[]> {
  const results: R[] = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await run(items[index] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

export type ChangedEntryKind = 'missing' | 'file' | 'directory' | 'other' | 'unreadable';

export type ChangeResolutionStrategy = Readonly<{
  rootPath: string;
  signal: AbortSignal;
  lstat?: (absolutePath: string) => Promise<Stats>;
  /** Step 1: true when the path sits at or below a known ignored directory. No spawns. */
  isKnownIgnored(target: PortableRelativePath): boolean | Promise<boolean>;
  /** How a symlink is indexed: git lists symlinks as files, the walker only safe file links. */
  classifySymlink(absolutePath: string): Promise<'file' | 'other'>;
  /** Returns the subset of `files` that is not ignored. */
  filterNotIgnored(files: readonly PortableRelativePath[]): Promise<PortableRelativePath[]>;
  /** Lists every indexable file below each directory. */
  listDirectories(directories: readonly PortableRelativePath[]): Promise<PathIndexPatch[]>;
  isIndexedFile(target: PortableRelativePath): boolean;
}>;

/** Section 5.5 of the listing design, shared by the git and walk listers. */
export async function resolveChangesWith(
  paths: readonly PortableRelativePath[],
  strategy: ChangeResolutionStrategy
): Promise<PathChangeResolution> {
  throwIfAborted(strategy.signal, 'Path change resolution cancelled');
  const candidates: PortableRelativePath[] = [];
  for (const target of paths) {
    if (target === '') return { kind: 'relist-required', reason: 'root changed' };
    // Repository metadata is never listed (git skips it, the walker prunes it), whatever the
    // lease's exclusions say; git's own churn there must not reach the table.
    if (isInsideGitMetadata(target)) continue;
    if (!(await strategy.isKnownIgnored(target))) candidates.push(target);
  }
  if (candidates.length === 0) return { kind: 'patches', patches: [] };

  for (const target of candidates) {
    const name = portableRelativePathParts(target).at(-1);
    if (name === '.gitignore' || name === '.ignore') {
      return { kind: 'relist-required', reason: 'ignore rules changed' };
    }
  }
  if (candidates.length > MAX_CHANGE_PATHS) {
    return { kind: 'relist-required', reason: 'too many changes' };
  }

  const lstat = strategy.lstat ?? lstatFromDisk;
  const kinds = await mapWithConcurrency(candidates, CHANGE_LSTAT_CONCURRENCY, async (target) =>
    classifyChangedEntry(strategy, lstat, target)
  );
  throwIfAborted(strategy.signal, 'Path change resolution cancelled');

  const patches: PathIndexPatch[] = [];
  const files: PortableRelativePath[] = [];
  const directories: PortableRelativePath[] = [];
  candidates.forEach((target, index) => {
    switch (kinds[index]) {
      case 'missing':
      case 'other':
        patches.push({ kind: 'delete-subtree', path: target });
        break;
      case 'file':
        if (!strategy.isIndexedFile(target)) files.push(target);
        break;
      case 'directory':
        directories.push(target);
        break;
      default:
        // Unreadable right now (locked, permission): keep whatever is indexed.
        break;
    }
  });
  if (directories.length > MAX_CHANGE_DIRECTORIES) {
    return { kind: 'relist-required', reason: 'too many changes' };
  }

  if (files.length > 0) {
    for (const file of await strategy.filterNotIgnored(files)) {
      // Clears entries of a directory this file replaced, then adds the file.
      patches.push({ kind: 'delete-subtree', path: file }, { kind: 'upsert-file', path: file });
    }
  }
  if (directories.length > 0) patches.push(...(await strategy.listDirectories(directories)));
  throwIfAborted(strategy.signal, 'Path change resolution cancelled');
  return { kind: 'patches', patches };
}

function isInsideGitMetadata(target: PortableRelativePath): boolean {
  return portableRelativePathParts(target).some((part) => part.toLowerCase() === '.git');
}

async function classifyChangedEntry(
  strategy: ChangeResolutionStrategy,
  lstat: (absolutePath: string) => Promise<Stats>,
  target: PortableRelativePath
): Promise<ChangedEntryKind> {
  const absolutePath = path.join(strategy.rootPath, ...portableRelativePathParts(target));
  let metadata: Stats;
  try {
    metadata = await lstat(absolutePath);
  } catch (error) {
    const code = nodeErrorCode(error);
    if (code !== undefined && MISSING_ENTRY_ERROR_CODES.has(code)) return 'missing';
    if (isSkippableEntryError(error)) return 'unreadable';
    throw error;
  }
  if (metadata.isSymbolicLink()) return strategy.classifySymlink(absolutePath);
  if (metadata.isFile()) return 'file';
  if (metadata.isDirectory()) return 'directory';
  return 'other';
}
