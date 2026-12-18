import type { ConcurrencyLimiter, Scope } from '@emdash/shared/concurrency';
import type { EnvSource } from '#primitives/exec/api';
import type { IWatchService } from '#services/fs-watch/api';
import type { FileSearchExclusions } from '../exclusions';
import { RootIndex } from '../path/index/root-index';
import { createRootPathLister } from '../path/listing/path-lister';

export type StoredFileSearchRoot = Readonly<{
  id: number;
  rootKey: string;
  rootPath: string;
}>;

export type RegisteredRoot = Readonly<{
  record: StoredFileSearchRoot;
  index: RootIndex;
  scope: Scope;
  /** Stable identity string for the exclusion set used to build this root's index. */
  exclusionsFingerprint: string;
}>;

export type CreateRegisteredRootOptions = Readonly<{
  record: StoredFileSearchRoot;
  watcher: IWatchService;
  env: EnvSource;
  exclusions: FileSearchExclusions;
  exclusionsFingerprint: string;
  scope: Scope;
  scanLimiter: ConcurrencyLimiter;
  watchLimiter: ConcurrencyLimiter;
  onError?: (context: string, error: unknown) => void;
}>;

/** Builds one registered root and starts its path-index maintenance in the background. */
export function createRegisteredRoot(options: CreateRegisteredRootOptions): RegisteredRoot {
  const lister = createRootPathLister({
    rootPath: options.record.rootPath,
    exclusions: options.exclusions,
    env: options.env,
    onError: options.onError,
  });
  const index = new RootIndex({
    root: options.record,
    lister,
    watcher: options.watcher,
    exclusions: options.exclusions,
    scope: options.scope,
    runScan: (signal, operation) => options.scanLimiter.run(signal, operation),
    runWatchStart: (signal, operation) => options.watchLimiter.run(signal, operation),
    onError: options.onError,
    onEntryCapReached: (rootPath, maxEntries) =>
      options.onError?.(
        'file-search root has more paths than the index keeps; the rest are not searchable',
        { rootPath, maxEntries }
      ),
  });
  index.start();
  return {
    record: options.record,
    index,
    scope: options.scope,
    exclusionsFingerprint: options.exclusionsFingerprint,
  };
}
