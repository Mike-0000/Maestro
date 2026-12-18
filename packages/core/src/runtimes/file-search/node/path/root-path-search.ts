import { err, ok, type Result } from '@emdash/shared';
import {
  PATH_SEARCH_DEFAULT_LIMIT,
  type PathSearchError,
  type PathSearchInput,
  type PathSearchResult,
} from '#runtimes/file-search/api';
import { indexNotReady } from '../error-mapping';
import type { RegisteredRoot } from '../root/registered-root';

/** Executes one synchronous path-index query against a registered root. */
export function searchRootPaths(
  root: RegisteredRoot,
  input: PathSearchInput
): Result<PathSearchResult, PathSearchError> {
  const status = root.index.status;
  switch (status.kind) {
    case 'building':
      return err(indexNotReady(input.root));
    case 'failed': {
      const failure = status.failure;
      if ('expected' in failure) return err(failure.expected);
      throw failure.unexpected;
    }
    case 'ready':
      break;
  }

  return ok({
    hits: root.index.search(input.query, input.kinds, input.limit ?? PATH_SEARCH_DEFAULT_LIMIT),
  });
}
