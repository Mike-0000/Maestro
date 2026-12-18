import { stat } from 'node:fs/promises';
import { abortReason } from '@emdash/shared/scheduling';
import type { EnvSource } from '#primitives/exec/api';
import type { PortableRelativePath } from '#primitives/path/api';
import type { FileSearchExclusions } from '../../exclusions';
import type { PathIndexPatch } from '../index/path-index-store';
import { createListingGitExec } from './git-exec';
import { detectGitRoot, GitPathLister } from './git-path-lister';
import { WalkPathLister } from './walk-path-lister';

/** Most files one root lists; the rest of the root stays unsearchable. */
export const DEFAULT_MAX_ROOT_ENTRIES = 200_000;

export type PathListing = Readonly<{
  /** Files only, exclusions and ignore rules applied, deduplicated. */
  files: PortableRelativePath[];
  /** The listing stopped at `maxEntries`. */
  truncated: boolean;
  source: 'git' | 'walk';
}>;

export type PathChangeResolution =
  | Readonly<{ kind: 'patches'; patches: PathIndexPatch[] }>
  | Readonly<{ kind: 'relist-required'; reason: string }>;

export interface RootPathLister {
  listAll(options: { signal: AbortSignal; maxEntries: number }): Promise<PathListing>;
  /** paths: deduped, ancestor-reduced, non-root, already exclusion-filtered. */
  resolveChanges(
    paths: readonly PortableRelativePath[],
    options: { signal: AbortSignal; isIndexedFile(path: PortableRelativePath): boolean }
  ): Promise<PathChangeResolution>;
}

export type CreateRootPathListerOptions = Readonly<{
  /** Canonical native root. */
  rootPath: string;
  exclusions: FileSearchExclusions;
  /** User shell env (the worker's userEnv dependency). */
  env: EnvSource;
  /** Default 'git'. */
  gitExecutable?: string;
  onError?: (context: string, error: unknown) => void;
}>;

export function createRootPathLister(options: CreateRootPathListerOptions): RootPathLister {
  return new DetectingRootPathLister(options);
}

/**
 * Picks git or the walker on every full listing (a root can become or stop being a work tree),
 * and routes incremental changes to whichever produced the current listing.
 */
class DetectingRootPathLister implements RootPathLister {
  private current: GitPathLister | WalkPathLister | undefined;
  /** Whether "git unavailable" was already reported since the last successful git listing. */
  private reportedGitUnavailable = false;

  constructor(private readonly options: CreateRootPathListerOptions) {}

  async listAll(listOptions: { signal: AbortSignal; maxEntries: number }): Promise<PathListing> {
    const { rootPath } = this.options;
    const metadata = await stat(rootPath);
    if (!metadata.isDirectory()) {
      throw Object.assign(new Error(`Not a directory: ${rootPath}`), { code: 'ENOTDIR' });
    }

    const git = createListingGitExec({
      cwd: rootPath,
      env: this.options.env,
      gitExecutable: this.options.gitExecutable,
    });
    const detection = await detectGitRoot(git, listOptions.signal);
    if (detection.kind === 'git') {
      const lister = new GitPathLister({
        rootPath,
        exclusions: this.options.exclusions,
        createExec: (cwd) => git.withCwd(cwd),
        toplevel: detection.toplevel,
        prefix: detection.prefix,
        onError: this.options.onError,
      });
      try {
        const listing = await lister.listAll(listOptions);
        this.current = lister;
        this.reportedGitUnavailable = false;
        return listing;
      } catch (error) {
        if (listOptions.signal.aborted) throw abortReason(listOptions.signal);
        this.reportUnavailable(error);
      }
    } else if (detection.kind === 'unavailable') {
      this.reportUnavailable(detection.error);
    }

    return this.listWalk(listOptions);
  }

  async resolveChanges(
    paths: readonly PortableRelativePath[],
    options: { signal: AbortSignal; isIndexedFile(path: PortableRelativePath): boolean }
  ): Promise<PathChangeResolution> {
    if (!this.current) return { kind: 'relist-required', reason: 'root not listed yet' };
    return this.current.resolveChanges(paths, options);
  }

  private async listWalk(listOptions: {
    signal: AbortSignal;
    maxEntries: number;
  }): Promise<PathListing> {
    const lister = new WalkPathLister({
      rootPath: this.options.rootPath,
      exclusions: this.options.exclusions,
      onError: this.options.onError,
    });
    const listing = await lister.listAll(listOptions);
    this.current = lister;
    return listing;
  }

  private reportUnavailable(error: unknown): void {
    if (this.reportedGitUnavailable) return;
    this.reportedGitUnavailable = true;
    this.options.onError?.('file-search git listing unavailable; walking the root', error);
  }
}
