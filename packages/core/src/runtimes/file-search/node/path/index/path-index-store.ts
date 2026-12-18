import type { PortableRelativePath } from '#primitives/path/api';

/**
 * One incremental change to an in-memory path table. Paths are files only: directories are
 * derived from the files beneath them.
 */
export type PathIndexPatch =
  | Readonly<{ kind: 'upsert-file'; path: PortableRelativePath }>
  /** Removes `path` itself and everything below it. */
  | Readonly<{ kind: 'delete-subtree'; path: PortableRelativePath }>
  /** `delete-subtree`, then adds `files`: every file under `path` (or `path` itself). */
  | Readonly<{
      kind: 'replace-subtree';
      path: PortableRelativePath;
      files: readonly PortableRelativePath[];
    }>;
