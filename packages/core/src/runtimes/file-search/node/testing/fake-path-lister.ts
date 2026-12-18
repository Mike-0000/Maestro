import { waitWithSignal } from '@emdash/shared/scheduling';
import type { PortableRelativePath } from '#primitives/path/api';
import type { PathIndexPatch } from '../path/index/path-index-store';
import type {
  PathChangeResolution,
  PathListing,
  RootPathLister,
} from '../path/listing/path-lister';

type ListAllOptions = Parameters<RootPathLister['listAll']>[0];
type ResolveOptions = Parameters<RootPathLister['resolveChanges']>[1];

export type FakeListingStep =
  | Readonly<{ kind: 'files'; files: readonly string[]; truncated?: boolean }>
  | Readonly<{ kind: 'fail'; error: unknown }>
  | Readonly<{ kind: 'gate'; release: Promise<void>; then: FakeListingStep }>;

export type FakeResolveHandler = (
  paths: readonly PortableRelativePath[],
  options: ResolveOptions
) => PathChangeResolution | Promise<PathChangeResolution>;

/**
 * Scriptable lister: each `listAll` consumes the next queued step (the last one repeats), and
 * `resolveChanges` defaults to upserting every path that is not indexed yet.
 */
export class FakeRootPathLister implements RootPathLister {
  readonly listCalls: ListAllOptions[] = [];
  readonly resolveCalls: PortableRelativePath[][] = [];
  private readonly steps: FakeListingStep[];
  resolve: FakeResolveHandler = (paths, options) => ({
    kind: 'patches',
    patches: paths
      .filter((path) => !options.isIndexedFile(path))
      .map((path): PathIndexPatch => ({ kind: 'upsert-file', path })),
  });

  constructor(...steps: FakeListingStep[]) {
    this.steps = steps.length > 0 ? steps : [{ kind: 'files', files: [] }];
  }

  get listCount(): number {
    return this.listCalls.length;
  }

  /** Replaces the remaining script; the last step repeats. */
  script(...steps: FakeListingStep[]): void {
    this.steps.splice(0, this.steps.length, ...steps);
  }

  async listAll(options: ListAllOptions): Promise<PathListing> {
    this.listCalls.push(options);
    const step = this.steps.length > 1 ? this.steps.shift() : this.steps[0];
    if (!step) throw new Error('FakeRootPathLister has no script');
    return runStep(step, options);
  }

  async resolveChanges(
    paths: readonly PortableRelativePath[],
    options: ResolveOptions
  ): Promise<PathChangeResolution> {
    this.resolveCalls.push([...paths]);
    return this.resolve(paths, options);
  }
}

async function runStep(step: FakeListingStep, options: ListAllOptions): Promise<PathListing> {
  switch (step.kind) {
    case 'files': {
      const files = step.files.slice(0, options.maxEntries) as PortableRelativePath[];
      return {
        files,
        truncated: step.truncated ?? step.files.length > options.maxEntries,
        source: 'walk',
      };
    }
    case 'fail':
      throw step.error;
    case 'gate':
      // Like a real listing, a gated one stops as soon as it is cancelled.
      await waitWithSignal(step.release, options.signal, 'Listing cancelled');
      return runStep(step.then, options);
  }
}
