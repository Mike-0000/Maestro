import type { Result } from '@emdash/shared';
import {
  createConcurrencyLimiter,
  createScope,
  type ConcurrencyLimiter,
  type Scope,
} from '@emdash/shared/concurrency';
import { DEFAULT_SEARCH_EXCLUDE } from '#primitives/exclusion-policy/api';
import type { EnvSource } from '#primitives/exec/api';
import type {
  ContentSearchError,
  ContentSearchInput,
  ContentSearchResult,
  EvictRootInput,
  FileSearchUnregisterRootError,
  PathSearchError,
  PathSearchInput,
  PathSearchResult,
} from '#runtimes/file-search/api';
import type { IWatchService } from '#services/fs-watch/api';
import { createActiveRootHost, type ActiveRootHost } from './api/active-root-host';
import type { ContentSearchContext } from './content/content-searcher';
import { RipgrepContentSearcher } from './content/ripgrep/ripgrep-content-searcher';
import { searchRootContent } from './content/root-content-search';
import { DefaultFileSearchExclusions } from './exclusions';
import { ColdPathCache } from './path/cold-path-cache';
import { createRootPathLister } from './path/listing/path-lister';
import { searchRootPaths } from './path/root-path-search';
import { InMemoryRootCatalog } from './root/in-memory-root-catalog';
import { createRegisteredRoot } from './root/registered-root';
import { NodeFileSearchRootResolver } from './root/root-identity';
import { FileSearchRootRegistry } from './root/root-registry';

const DEFAULT_MAX_CONCURRENT_SCANS = 2;
const DEFAULT_MAX_CONCURRENT_CONTENT_SEARCHES = 4;
const DEFAULT_MAX_CONCURRENT_WATCH_STARTS = 4;

export type FileSearchRuntimeOptions = Readonly<{
  watcher: IWatchService;
  ripgrepPath?: string;
  env?: EnvSource;
  maxConcurrentScans?: number;
  maxConcurrentContentSearches?: number;
  maxConcurrentWatchStarts?: number;
  onError?: (context: string, error: unknown) => void;
}>;

/** Host-scoped composition root for root lifecycle, path search, and content search. */
export class FileSearchRuntime {
  readonly activeRoots: ActiveRootHost;
  private readonly scope: Scope;
  private readonly roots: FileSearchRootRegistry;
  private readonly resolver: NodeFileSearchRootResolver;
  private readonly cold: ColdPathCache;
  private readonly contentLimiter: ConcurrencyLimiter;
  private readonly contentSearcher: RipgrepContentSearcher;
  private disposePromise: Promise<void> | undefined;

  constructor(options: FileSearchRuntimeOptions) {
    const onError = options.onError ?? (() => {});
    this.scope = createScope({
      label: 'file-search-runtime',
      onCleanupError: (error) => onError('file-search cleanup failed', error),
    });
    this.resolver = new NodeFileSearchRootResolver();

    try {
      const defaultContentExclusions = new DefaultFileSearchExclusions();
      const env = options.env ?? (async () => process.env);
      const compileExclusions = (patterns: readonly string[]) =>
        new DefaultFileSearchExclusions({ patterns });
      const scanLimiter = createConcurrencyLimiter(
        options.maxConcurrentScans ?? DEFAULT_MAX_CONCURRENT_SCANS
      );
      const watchLimiter = createConcurrencyLimiter(
        options.maxConcurrentWatchStarts ?? DEFAULT_MAX_CONCURRENT_WATCH_STARTS
      );
      this.contentLimiter = createConcurrencyLimiter(
        options.maxConcurrentContentSearches ?? DEFAULT_MAX_CONCURRENT_CONTENT_SEARCHES
      );
      this.contentSearcher = new RipgrepContentSearcher({
        executable: options.ripgrepPath,
        env,
        exclusions: defaultContentExclusions,
      });
      this.roots = new FileSearchRootRegistry({
        catalog: new InMemoryRootCatalog(),
        resolver: this.resolver,
        createRoot: (record, scope, rootExclusions, exclusionsFingerprint) =>
          createRegisteredRoot({
            record,
            watcher: options.watcher,
            env,
            exclusions: rootExclusions,
            exclusionsFingerprint,
            scope,
            scanLimiter,
            watchLimiter,
            onError,
          }),
        compileExclusions,
        defaultExclusionPatterns: DEFAULT_SEARCH_EXCLUDE,
        scope: this.scope,
        onError,
      });
      this.cold = new ColdPathCache({
        resolver: this.resolver,
        compileExclusions,
        defaultExclusionPatterns: DEFAULT_SEARCH_EXCLUDE,
        createLister: (rootPath, exclusions) =>
          createRootPathLister({ rootPath, exclusions, env, onError }),
        runScan: (signal, operation) => scanLimiter.run(signal, operation),
        scope: this.scope.child('file-search-cold-paths'),
        onError,
      });
      this.activeRoots = createActiveRootHost({ registry: this.roots, scope: this.scope });
    } catch (error) {
      void this.scope.dispose(error);
      throw error;
    }
  }

  evictRoot(input: EvictRootInput): Promise<Result<void, FileSearchUnregisterRootError>> {
    this.cold.evict(this.resolver.comparisonKey(input.root));
    return this.roots.evictRoot(input);
  }

  async searchPaths(input: PathSearchInput): Promise<Result<PathSearchResult, PathSearchError>> {
    const root = this.roots.resolveRegisteredRoot(input.root);
    if (root.success) return searchRootPaths(root.data, input);
    if (root.error.type !== 'root-not-registered') return root;
    return this.cold.search(input);
  }

  searchContent(
    input: ContentSearchInput,
    context: ContentSearchContext
  ): Promise<Result<ContentSearchResult, ContentSearchError>> {
    const root = this.roots.resolveRegisteredRoot(input.root);
    return root.success
      ? searchRootContent(root.data, input, context, {
          limiter: this.contentLimiter,
          searcher: this.contentSearcher,
        })
      : Promise.resolve(root);
  }

  dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise;
    this.disposePromise = this.disposeInternal();
    return this.disposePromise;
  }

  private async disposeInternal(): Promise<void> {
    try {
      await this.activeRoots.dispose();
      await this.roots.dispose();
    } finally {
      await this.scope.dispose(new Error('File-search runtime disposed'));
    }
  }
}
