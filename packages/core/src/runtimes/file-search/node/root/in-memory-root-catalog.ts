import type { StoredFileSearchRoot } from './registered-root';
import type { FileSearchRootUpsertResult, RootCatalogStore } from './root-registry';

/**
 * Process-local root catalog. Root ids are internal to one worker lifetime: path indexes live in
 * memory, so nothing outlives the process that could need a stable id.
 */
export class InMemoryRootCatalog implements RootCatalogStore {
  private readonly roots = new Map<string, StoredFileSearchRoot>();
  private nextId = 1;

  listRoots(): StoredFileSearchRoot[] {
    return [...this.roots.values()].sort((left, right) => left.id - right.id);
  }

  upsertRoot(input: { rootKey: string; rootPath: string }): FileSearchRootUpsertResult {
    const existing = this.roots.get(input.rootKey);
    if (!existing) {
      const root: StoredFileSearchRoot = {
        id: this.nextId++,
        rootKey: input.rootKey,
        rootPath: input.rootPath,
      };
      this.roots.set(root.rootKey, root);
      return { kind: 'created', root };
    }
    if (existing.rootPath === input.rootPath) return { kind: 'unchanged', root: existing };
    throw new Error(`Corrupt file-search root identity: ${input.rootKey}`);
  }

  deleteRoot(rootKey: string): void {
    this.roots.delete(rootKey);
  }
}
