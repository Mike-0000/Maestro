import type { Dirent, Stats } from 'node:fs';
import { lstat as lstatFromDisk, readdir as readdirFromDisk } from 'node:fs/promises';
import path from 'node:path';
import { throwIfAborted } from '@emdash/shared/scheduling';
import {
  joinPortableRelativePath,
  portableRelativePathParts,
  type PortableRelativePath,
} from '#primitives/path/api';
import type { FileSearchExclusions } from '../../exclusions';
import type { PathIndexPatch } from '../index/path-index-store';
import { IGNORE_FILE_NAMES, IgnoreRules } from './ignore-rules';
import {
  classifySafeSymlink,
  defaultCaseInsensitive,
  ExclusionFilter,
  FileCollector,
  isSkippableEntryError,
  resolveChangesWith,
  SUBTREE_MAX_ENTRIES,
} from './listing-support';
import type { PathChangeResolution, PathListing } from './path-lister';

/** Directories read at the same time by one walk. */
const WALK_READDIR_CONCURRENCY = 8;

export type WalkFileSystem = Readonly<{
  readdir: (directory: string) => Promise<Dirent[]>;
  lstat: (target: string) => Promise<Stats>;
  readFile: (file: string) => Promise<string>;
}>;

export type WalkPathListerOptions = Readonly<{
  /** Canonical native root. */
  rootPath: string;
  exclusions: FileSearchExclusions;
  caseInsensitive?: boolean;
  onError?: (context: string, error: unknown) => void;
  /** Test seam for filesystem failures. */
  fs?: Partial<WalkFileSystem>;
}>;

/**
 * Lists a root by walking it: files only (directories are derived by the table), exclusions
 * and `.gitignore`/`.ignore` rules applied, ignored and excluded directories pruned, directory
 * symlinks never followed, file symlinks kept only when they resolve inside the root. An entry
 * that vanishes or cannot be read below the root is skipped; only the root itself can fail.
 */
export class WalkPathLister {
  private readonly rootPath: string;
  private readonly exclusions: ExclusionFilter;
  private readonly caseInsensitive: boolean;
  private readonly onError: ((context: string, error: unknown) => void) | undefined;
  private readonly readdir: (directory: string) => Promise<Dirent[]>;
  private readonly lstat: (target: string) => Promise<Stats>;
  private readonly readFile: ((file: string) => Promise<string>) | undefined;
  private rules: IgnoreRules;

  constructor(options: WalkPathListerOptions) {
    this.rootPath = options.rootPath;
    this.exclusions = new ExclusionFilter(options.exclusions);
    this.caseInsensitive = options.caseInsensitive ?? defaultCaseInsensitive();
    this.onError = options.onError;
    this.readdir =
      options.fs?.readdir ?? ((directory) => readdirFromDisk(directory, { withFileTypes: true }));
    this.lstat = options.fs?.lstat ?? lstatFromDisk;
    this.readFile = options.fs?.readFile;
    this.rules = this.createRules();
  }

  async listAll(options: { signal: AbortSignal; maxEntries: number }): Promise<PathListing> {
    throwIfAborted(options.signal, 'Path listing cancelled');
    // Fresh rules per listing: ignore files may have changed since the last one.
    const rules = this.createRules();
    await rules.loadRootExtras();
    const collector = new FileCollector(options.maxEntries, this.caseInsensitive);
    await this.walk('' as PortableRelativePath, rules, collector, options.signal, true);
    this.rules = rules;
    return { files: collector.files, truncated: collector.truncated, source: 'walk' };
  }

  async resolveChanges(
    paths: readonly PortableRelativePath[],
    options: { signal: AbortSignal; isIndexedFile(path: PortableRelativePath): boolean }
  ): Promise<PathChangeResolution> {
    const rules = this.rules;
    return resolveChangesWith(paths, {
      rootPath: this.rootPath,
      signal: options.signal,
      lstat: this.lstat,
      isIndexedFile: options.isIndexedFile,
      isKnownIgnored: async (target) => {
        await rules.loadAncestors(target);
        return rules.hasIgnoredAncestor(target);
      },
      classifySymlink: async (absolutePath) =>
        (await classifySafeSymlink(this.rootPath, absolutePath)) === 'file' ? 'file' : 'other',
      filterNotIgnored: async (files) =>
        files.filter((file) => !this.exclusions.excludes(file) && !rules.isIgnored(file, false)),
      listDirectories: async (directories) => {
        const patches: PathIndexPatch[] = [];
        for (const directory of directories) {
          if (rules.isIgnored(directory, true)) continue;
          const collector = new FileCollector(SUBTREE_MAX_ENTRIES, this.caseInsensitive);
          await this.walk(directory, rules, collector, options.signal, false);
          patches.push({ kind: 'replace-subtree', path: directory, files: collector.files });
        }
        return patches;
      },
    });
  }

  private createRules(): IgnoreRules {
    return new IgnoreRules({
      rootPath: this.rootPath,
      caseInsensitive: this.caseInsensitive,
      readFile: this.readFile,
      onError: this.onError,
    });
  }

  private async walk(
    start: PortableRelativePath,
    rules: IgnoreRules,
    collector: FileCollector,
    signal: AbortSignal,
    startMustExist: boolean
  ): Promise<void> {
    const limiter = new Limiter(WALK_READDIR_CONCURRENCY);

    const visit = async (directory: PortableRelativePath, isStart: boolean): Promise<void> => {
      throwIfAborted(signal, 'Path listing cancelled');
      if (collector.truncated) return;
      const absoluteDirectory = path.join(this.rootPath, ...portableRelativePathParts(directory));
      let entries: Dirent[];
      try {
        entries = await limiter.run(() => this.readdir(absoluteDirectory));
      } catch (error) {
        if (!(isStart && startMustExist) && isSkippableEntryError(error)) return;
        throw error;
      }
      throwIfAborted(signal, 'Path listing cancelled');

      const ignoreFiles = entries
        .filter((entry) => (IGNORE_FILE_NAMES as readonly string[]).includes(entry.name))
        .map((entry) => entry.name);
      await rules.loadDirectory(directory, ignoreFiles);

      entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
      const children: PortableRelativePath[] = [];
      for (const entry of entries) {
        if (entry.name === '.git') continue;
        const joined = joinPortableRelativePath(directory, entry.name);
        if (!joined.success) continue;
        const child = joined.data;
        if (entry.isDirectory()) {
          if (!this.exclusions.excludes(child) && !rules.isIgnored(child, true)) {
            children.push(child);
          }
          continue;
        }
        let isFile = entry.isFile();
        if (!isFile && entry.isSymbolicLink()) {
          isFile =
            (await classifySafeSymlink(this.rootPath, path.join(absoluteDirectory, entry.name))) ===
            'file';
        }
        if (!isFile || this.exclusions.excludes(child) || rules.isIgnored(child, false)) continue;
        if (!collector.add(child)) return;
      }
      await Promise.all(children.map((child) => visit(child, false)));
    };

    await visit(start, true);
  }
}

class Limiter {
  private active = 0;
  private readonly waiting: (() => void)[] = [];

  constructor(private readonly limit: number) {}

  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.active >= this.limit) {
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    } else {
      this.active += 1;
    }
    try {
      return await task();
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.active -= 1;
    }
  }
}
