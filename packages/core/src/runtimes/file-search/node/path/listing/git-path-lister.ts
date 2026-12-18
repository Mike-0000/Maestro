import { stat } from 'node:fs/promises';
import path from 'node:path';
import { abortReason, throwIfAborted } from '@emdash/shared/scheduling';
import {
  parsePortableRelativePath,
  portableRelativePathParts,
  type PortableRelativePath,
} from '#primitives/path/api';
import { ExecError, type BoundExec } from '#services/exec/api';
import type { FileSearchExclusions } from '../../exclusions';
import type { PathIndexPatch } from '../index/path-index-store';
import {
  CHECK_IGNORE_ENV,
  GIT_CHECK_IGNORE_TIMEOUT_MS,
  GIT_DETECT_TIMEOUT_MS,
  GIT_LIST_TIMEOUT_MS,
} from './git-exec';
import {
  defaultCaseInsensitive,
  ExclusionFilter,
  FileCollector,
  foldPathKey,
  resolveChangesWith,
  SUBTREE_MAX_ENTRIES,
} from './listing-support';
import { NulRecordSplitter, splitNulRecords } from './nul-records';
import type { PathChangeResolution, PathListing } from './path-lister';

/** Nested repositories (untracked clones, submodules) are listed this many levels deep. */
const MAX_NESTED_REPOSITORY_DEPTH = 2;
/** Upper bound for the pathspec part of one `git ls-files` argv. */
const MAX_PATHSPEC_ARGV_CHARS = 8_000;

export type GitDetection =
  | Readonly<{ kind: 'git'; toplevel: string; prefix: string }>
  /** Not a work tree, or the root sits inside an ignored directory of one. */
  | Readonly<{ kind: 'not-git' }>
  /** git is missing, refused the repository (dubious ownership), timed out or failed. */
  | Readonly<{ kind: 'unavailable'; error: unknown }>;

/**
 * Decides whether the root is listed with git. The root may be a subdirectory of a work tree;
 * when that subdirectory is itself ignored (a scratch folder under `Saved/`), git would list
 * nothing, so the walker takes over.
 */
export async function detectGitRoot(git: BoundExec, signal: AbortSignal): Promise<GitDetection> {
  let stdout: string;
  try {
    ({ stdout } = await git.exec(
      [
        'rev-parse',
        '--is-inside-work-tree',
        '--is-inside-git-dir',
        '--show-toplevel',
        '--show-prefix',
      ],
      { signal, timeoutMs: GIT_DETECT_TIMEOUT_MS, windowsHide: true }
    ));
  } catch (error) {
    if (signal.aborted) throw abortReason(signal);
    return isNotAWorkTree(error) ? { kind: 'not-git' } : { kind: 'unavailable', error };
  }

  const lines = stdout.split('\n').map((line) => line.replace(/\r$/u, ''));
  const [insideWorkTree, insideGitDir, toplevel, prefix = ''] = lines;
  if (insideWorkTree !== 'true' || insideGitDir !== 'false' || !toplevel) {
    return { kind: 'not-git' };
  }
  if (prefix === '') return { kind: 'git', toplevel, prefix };

  try {
    await git.exec(['check-ignore', '-q', '--', prefix.replace(/\/+$/u, '')], {
      cwd: toplevel,
      env: CHECK_IGNORE_ENV,
      signal,
      timeoutMs: GIT_DETECT_TIMEOUT_MS,
      windowsHide: true,
    });
    return { kind: 'not-git' };
  } catch (error) {
    if (signal.aborted) throw abortReason(signal);
    if (error instanceof ExecError && error.exitCode === 1) {
      return { kind: 'git', toplevel, prefix };
    }
    return { kind: 'unavailable', error };
  }
}

function isNotAWorkTree(error: unknown): boolean {
  if (!(error instanceof ExecError) || error.exitCode !== 128) return false;
  return /not a git repository|must be run in a work tree/iu.test(error.stderr);
}

export type GitPathListerOptions = Readonly<{
  /** Canonical native root. */
  rootPath: string;
  exclusions: FileSearchExclusions;
  /** Hardened git exec bound to a working directory (see `createListingGitExec`). */
  createExec(cwd: string): BoundExec;
  /** `rev-parse --show-toplevel` of the root. */
  toplevel: string;
  /** `rev-parse --show-prefix` of the root ('' or ending in '/'). */
  prefix: string;
  caseInsensitive?: boolean;
  onError?: (context: string, error: unknown) => void;
}>;

/** One repository whose files appear in the listing: the root's own, or a nested one. */
type RepositoryScope = Readonly<{
  /** Working directory git runs in. */
  cwd: string;
  /** Root-relative path of `cwd` ('' for the root's repository). */
  relativePrefix: string;
  depth: number;
  /** Folded root-relative submodule paths of this repository (gitlinks are never files). */
  gitlinks: ReadonlySet<string>;
}>;

type ListingSink = {
  collector: FileCollector;
  /** Folded root-relative paths reported deleted from the work tree. */
  deleted: Set<string>;
  /** Folded root-relative fully ignored directories; undefined when not gathered. */
  ignoredDirectories: Set<string> | undefined;
  repositories: RepositoryScope[];
};

/**
 * Lists a git root as `git ls-files` sees it: tracked plus untracked-not-ignored files, minus
 * files deleted from the work tree and skip-worktree entries, with nested repositories and
 * submodules listed through their own git. Ignored directories are recorded so that watcher
 * events below them are dropped without spawning anything.
 */
export class GitPathLister {
  private readonly rootPath: string;
  private readonly exclusions: ExclusionFilter;
  private readonly createExec: (cwd: string) => BoundExec;
  private readonly toplevel: string;
  private readonly prefix: string;
  private readonly caseInsensitive: boolean;
  private readonly onError: ((context: string, error: unknown) => void) | undefined;
  private ignoredDirectories = new Set<string>();
  /** Deepest first, so the owning repository of a path is the first prefix match. */
  private repositories: RepositoryScope[] = [];

  constructor(options: GitPathListerOptions) {
    this.rootPath = options.rootPath;
    this.exclusions = new ExclusionFilter(options.exclusions);
    this.createExec = options.createExec;
    this.toplevel = options.toplevel;
    this.prefix = options.prefix;
    this.caseInsensitive = options.caseInsensitive ?? defaultCaseInsensitive();
    this.onError = options.onError;
  }

  /** Folded root-relative directories known to be ignored as a whole. */
  get ignoredDirectoryPrefixes(): ReadonlySet<string> {
    return this.ignoredDirectories;
  }

  async listAll(options: { signal: AbortSignal; maxEntries: number }): Promise<PathListing> {
    throwIfAborted(options.signal, 'Path listing cancelled');
    const sink: ListingSink = {
      collector: new FileCollector(options.maxEntries, this.caseInsensitive),
      deleted: new Set(),
      ignoredDirectories: new Set(),
      repositories: [],
    };
    const gitlinks = await this.readGitlinks(
      this.rootPath,
      path.join(this.toplevel, '.gitmodules'),
      this.prefix,
      '',
      options.signal
    );
    await this.listRepository(
      { cwd: this.rootPath, relativePrefix: '', depth: 0, gitlinks },
      undefined,
      sink,
      options.signal
    );
    sink.collector.remove(sink.deleted);
    this.ignoredDirectories = minimalPrefixes(sink.ignoredDirectories ?? new Set());
    this.repositories = sortDeepestFirst(sink.repositories);
    return {
      files: sink.collector.files,
      truncated: sink.collector.truncated,
      source: 'git',
    };
  }

  async resolveChanges(
    paths: readonly PortableRelativePath[],
    options: { signal: AbortSignal; isIndexedFile(path: PortableRelativePath): boolean }
  ): Promise<PathChangeResolution> {
    return resolveChangesWith(paths, {
      rootPath: this.rootPath,
      signal: options.signal,
      isIndexedFile: options.isIndexedFile,
      isKnownIgnored: (target) => this.hasIgnoredAncestorOrSelf(target),
      // git records a symlink as a blob, whatever it points at.
      classifySymlink: async () => 'file',
      filterNotIgnored: (files) => this.filterNotIgnored(files, options.signal),
      listDirectories: (directories) => this.listDirectories(directories, options.signal),
    });
  }

  private hasIgnoredAncestorOrSelf(target: PortableRelativePath): boolean {
    if (this.ignoredDirectories.size === 0) return false;
    const key = foldPathKey(target, this.caseInsensitive);
    let end = key.length;
    while (end > 0) {
      if (this.ignoredDirectories.has(key.slice(0, end))) return true;
      end = key.lastIndexOf('/', end - 1);
    }
    return false;
  }

  private async filterNotIgnored(
    files: readonly PortableRelativePath[],
    signal: AbortSignal
  ): Promise<PortableRelativePath[]> {
    const kept: PortableRelativePath[] = [];
    for (const [repository, members] of this.groupByRepository(files)) {
      const ignored = await this.checkIgnored(repository, members, signal);
      for (const file of members) {
        if (
          !ignored.has(foldPathKey(file, this.caseInsensitive)) &&
          !this.exclusions.excludes(file)
        ) {
          kept.push(file);
        }
      }
    }
    return kept;
  }

  private async listDirectories(
    directories: readonly PortableRelativePath[],
    signal: AbortSignal
  ): Promise<PathIndexPatch[]> {
    const patches: PathIndexPatch[] = [];
    for (const [repository, members] of this.groupByRepository(directories)) {
      const sink: ListingSink = {
        collector: new FileCollector(SUBTREE_MAX_ENTRIES, this.caseInsensitive),
        deleted: new Set(),
        ignoredDirectories: undefined,
        repositories: [],
      };
      const pathspecs = members.map((directory) => `${repositoryRelative(repository, directory)}/`);
      for (const chunk of chunkPathspecs(pathspecs)) {
        await this.listRepository(repository, chunk, sink, signal);
      }
      sink.collector.remove(sink.deleted);
      if (sink.repositories.length > 0) {
        const known = new Set(this.repositories.map((scope) => scope.relativePrefix));
        this.repositories = sortDeepestFirst([
          ...this.repositories,
          ...sink.repositories.filter((scope) => !known.has(scope.relativePrefix)),
        ]);
      }

      const byDirectory = new Map<string, PortableRelativePath[]>();
      for (const directory of members) {
        byDirectory.set(foldPathKey(directory, this.caseInsensitive), []);
      }
      for (const file of sink.collector.files) {
        const owner = owningDirectory(foldPathKey(file, this.caseInsensitive), byDirectory);
        if (owner) owner.push(file);
      }

      const empty = members.filter(
        (directory) => byDirectory.get(foldPathKey(directory, this.caseInsensitive))?.length === 0
      );
      // A new directory git lists nothing for may be ignored as a whole (a fresh `Build/`):
      // remember it so further churn inside it never spawns git again.
      const ignored = empty.length > 0 ? await this.checkIgnored(repository, empty, signal) : null;
      for (const directory of members) {
        const key = foldPathKey(directory, this.caseInsensitive);
        if (ignored?.has(key)) {
          this.ignoredDirectories.add(key);
          continue;
        }
        patches.push({
          kind: 'replace-subtree',
          path: directory,
          files: byDirectory.get(key) ?? [],
        });
      }
    }
    return patches;
  }

  /** Runs `git check-ignore` for root-relative paths owned by one repository. */
  private async checkIgnored(
    repository: RepositoryScope,
    targets: readonly PortableRelativePath[],
    signal: AbortSignal
  ): Promise<Set<string>> {
    const ignored = new Set<string>();
    if (targets.length === 0) return ignored;
    const relative = targets.map((target) => repositoryRelative(repository, target));
    let stdout = '';
    try {
      ({ stdout } = await this.createExec(repository.cwd).exec(['check-ignore', '--stdin', '-z'], {
        input: `${relative.join('\0')}\0`,
        env: CHECK_IGNORE_ENV,
        signal,
        timeoutMs: GIT_CHECK_IGNORE_TIMEOUT_MS,
        windowsHide: true,
      }));
    } catch (error) {
      if (signal.aborted) throw abortReason(signal);
      // Exit 1: none of the paths is ignored.
      if (!(error instanceof ExecError) || error.exitCode !== 1) throw error;
    }
    for (const record of splitNulRecords(stdout)) {
      const full = repository.relativePrefix ? `${repository.relativePrefix}/${record}` : record;
      ignored.add(foldPathKey(full, this.caseInsensitive));
    }
    return ignored;
  }

  /**
   * Lists one repository (all of it, or the `pathspecs` subtrees) into `sink`, then the nested
   * repositories and submodules it reported.
   */
  private async listRepository(
    repository: RepositoryScope,
    pathspecs: readonly string[] | undefined,
    sink: ListingSink,
    signal: AbortSignal
  ): Promise<void> {
    if (pathspecs === undefined) sink.repositories.push(repository);
    const exec = this.createExec(repository.cwd);
    const nested = new Set<string>();
    const listArgs = ['ls-files', '-z', '-t', '-c', '-o', '-d', '--exclude-standard'];
    if (pathspecs) listArgs.push('--', ...pathspecs);

    const splitter = new NulRecordSplitter();
    const accept = (records: readonly string[]): boolean => {
      for (const record of records) {
        if (!this.acceptRecord(record, repository, sink, nested)) return false;
      }
      return true;
    };
    const listing = exec
      .execStreaming(listArgs, (chunk) => accept(splitter.push(chunk)), {
        signal,
        timeoutMs: GIT_LIST_TIMEOUT_MS,
        windowsHide: true,
      })
      .then(() => {
        if (!sink.collector.truncated) accept(splitter.end());
      });
    const ignoredListing =
      pathspecs === undefined && sink.ignoredDirectories
        ? this.listIgnoredDirectories(exec, repository, sink.ignoredDirectories, signal)
        : Promise.resolve();
    await Promise.all([listing, ignoredListing]);

    for (const child of nested) {
      if (sink.collector.truncated) return;
      await this.listNestedRepository(repository, child, sink, signal);
    }
  }

  /** Returns false to stop the listing (entry cap reached). */
  private acceptRecord(
    record: string,
    repository: RepositoryScope,
    sink: ListingSink,
    nested: Set<string>
  ): boolean {
    if (record.length < 3 || record[1] !== ' ') return true;
    const tag = record[0];
    const relative = record.slice(2);
    const full = repository.relativePrefix ? `${repository.relativePrefix}/${relative}` : relative;
    switch (tag) {
      case 'H':
      case 'M':
      case '?':
        break;
      case 'R':
        sink.deleted.add(foldPathKey(full, this.caseInsensitive));
        return true;
      default:
        // S (skip-worktree / sparse), K and anything else: not a file in the work tree.
        return true;
    }
    if (full.endsWith('/')) {
      // An untracked directory git did not descend into: a nested repository.
      if (tag === '?') nested.add(full.slice(0, -1));
      return true;
    }
    if (repository.gitlinks.has(foldPathKey(full, this.caseInsensitive))) {
      // A submodule: listed through its own repository when it is checked out.
      nested.add(full);
      return true;
    }
    const parsed = parsePortableRelativePath(full);
    if (!parsed.success || this.exclusions.excludes(parsed.data)) return true;
    return sink.collector.add(parsed.data);
  }

  private async listNestedRepository(
    parent: RepositoryScope,
    child: string,
    sink: ListingSink,
    signal: AbortSignal
  ): Promise<void> {
    const parsed = parsePortableRelativePath(child);
    if (!parsed.success || parsed.data === '' || this.exclusions.excludes(parsed.data)) return;
    if (parent.depth + 1 > MAX_NESTED_REPOSITORY_DEPTH) return;
    const cwd = path.join(this.rootPath, ...portableRelativePathParts(parsed.data));
    if (!(await exists(path.join(cwd, '.git')))) return;
    try {
      const gitlinks = await this.readGitlinks(
        cwd,
        path.join(cwd, '.gitmodules'),
        '',
        parsed.data,
        signal
      );
      await this.listRepository(
        { cwd, relativePrefix: parsed.data, depth: parent.depth + 1, gitlinks },
        undefined,
        sink,
        signal
      );
    } catch (error) {
      if (signal.aborted) throw abortReason(signal);
      // A broken nested repository loses its files, not the whole root.
      this.onError?.('file-search nested repository listing failed', error);
    }
  }

  /** Records directories ignored as a whole; never fails the listing. */
  private async listIgnoredDirectories(
    exec: BoundExec,
    repository: RepositoryScope,
    into: Set<string>,
    signal: AbortSignal
  ): Promise<void> {
    const splitter = new NulRecordSplitter();
    const candidates: PortableRelativePath[] = [];
    const take = (records: readonly string[]): void => {
      for (const record of records) {
        if (!record.endsWith('/')) continue;
        const relative = record.slice(0, -1);
        const parsed = parsePortableRelativePath(
          repository.relativePrefix ? `${repository.relativePrefix}/${relative}` : relative
        );
        if (parsed.success && parsed.data !== '') candidates.push(parsed.data);
      }
    };
    try {
      await exec.execStreaming(
        ['ls-files', '-z', '-o', '-i', '--exclude-standard', '--directory'],
        (chunk) => take(splitter.push(chunk)),
        { signal, timeoutMs: GIT_LIST_TIMEOUT_MS, windowsHide: true }
      );
      take(splitter.end());
      // `--directory` also reports a directory whose current files all happen to be ignored
      // (`logs/` under `*.log`); a new non-ignored file there must still be indexed. Only
      // directories a rule matches themselves are ignored as a whole.
      for (const key of await this.checkIgnored(repository, candidates, signal)) into.add(key);
    } catch (error) {
      if (signal.aborted) throw abortReason(signal);
      // Only an optimization for watcher events; the listing itself is unaffected.
      this.onError?.('file-search ignored-directory listing failed', error);
    }
  }

  /**
   * Submodule paths of a repository, as folded root-relative paths. `.gitmodules` paths are
   * relative to the repository's top level; `toplevelPrefix` is the root's position in it.
   */
  private async readGitlinks(
    cwd: string,
    gitmodulesPath: string,
    toplevelPrefix: string,
    relativePrefix: string,
    signal: AbortSignal
  ): Promise<Set<string>> {
    const gitlinks = new Set<string>();
    if (!(await exists(gitmodulesPath))) return gitlinks;
    let stdout = '';
    try {
      ({ stdout } = await this.createExec(cwd).exec(
        ['config', '-z', '--file', gitmodulesPath, '--get-regexp', '^submodule\\..*\\.path$'],
        { signal, timeoutMs: GIT_DETECT_TIMEOUT_MS, windowsHide: true }
      ));
    } catch (error) {
      if (signal.aborted) throw abortReason(signal);
      if (!(error instanceof ExecError) || error.exitCode !== 1) {
        this.onError?.('file-search submodule configuration unreadable', error);
      }
      return gitlinks;
    }
    for (const record of splitNulRecords(stdout)) {
      const newline = record.indexOf('\n');
      if (newline === -1) continue;
      let value = record.slice(newline + 1).replace(/\/+$/u, '');
      if (toplevelPrefix) {
        if (!value.startsWith(toplevelPrefix)) continue;
        value = value.slice(toplevelPrefix.length);
      }
      if (!value) continue;
      const full = relativePrefix ? `${relativePrefix}/${value}` : value;
      gitlinks.add(foldPathKey(full, this.caseInsensitive));
    }
    return gitlinks;
  }

  private groupByRepository<T extends PortableRelativePath>(
    targets: readonly T[]
  ): Map<RepositoryScope, T[]> {
    const root: RepositoryScope = this.repositories.find(
      (repository) => repository.relativePrefix === ''
    ) ?? { cwd: this.rootPath, relativePrefix: '', depth: 0, gitlinks: new Set() };
    const groups = new Map<RepositoryScope, T[]>();
    for (const target of targets) {
      const key = foldPathKey(target, this.caseInsensitive);
      // A nested repository's own directory belongs to its parent (which reports it).
      const owner =
        this.repositories.find((repository) => {
          if (repository.relativePrefix === '') return false;
          const prefix = foldPathKey(repository.relativePrefix, this.caseInsensitive);
          return key.startsWith(`${prefix}/`);
        }) ?? root;
      const members = groups.get(owner);
      if (members) members.push(target);
      else groups.set(owner, [target]);
    }
    return groups;
  }
}

function repositoryRelative(repository: RepositoryScope, target: string): string {
  return repository.relativePrefix ? target.slice(repository.relativePrefix.length + 1) : target;
}

function owningDirectory<T>(fileKey: string, directories: ReadonlyMap<string, T>): T | undefined {
  let end = fileKey.lastIndexOf('/');
  while (end > 0) {
    const owner = directories.get(fileKey.slice(0, end));
    if (owner) return owner;
    end = fileKey.lastIndexOf('/', end - 1);
  }
  return undefined;
}

function chunkPathspecs(pathspecs: readonly string[]): string[][] {
  const chunks: string[][] = [];
  let current: string[] = [];
  let length = 0;
  for (const pathspec of pathspecs) {
    if (current.length > 0 && length + pathspec.length + 1 > MAX_PATHSPEC_ARGV_CHARS) {
      chunks.push(current);
      current = [];
      length = 0;
    }
    current.push(pathspec);
    length += pathspec.length + 1;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

/** Drops every entry that has an ancestor in the set. */
function minimalPrefixes(keys: ReadonlySet<string>): Set<string> {
  const sorted = [...keys].sort();
  const minimal = new Set<string>();
  for (const key of sorted) {
    let covered = false;
    let end = key.lastIndexOf('/');
    while (end > 0) {
      if (minimal.has(key.slice(0, end))) {
        covered = true;
        break;
      }
      end = key.lastIndexOf('/', end - 1);
    }
    if (!covered) minimal.add(key);
  }
  return minimal;
}

function sortDeepestFirst(repositories: readonly RepositoryScope[]): RepositoryScope[] {
  return [...repositories].sort(
    (left, right) => right.relativePrefix.length - left.relativePrefix.length
  );
}

async function exists(target: string): Promise<boolean> {
  try {
    await stat(target);
    return true;
  } catch {
    return false;
  }
}
