import { describe, expect, it } from 'vitest';
import { InMemoryRootCatalog } from './in-memory-root-catalog';

describe('InMemoryRootCatalog', () => {
  it('creates rows with increasing ids and reports unchanged re-registrations', () => {
    const catalog = new InMemoryRootCatalog();

    const first = catalog.upsertRoot({ rootKey: 'a', rootPath: '/a' });
    const second = catalog.upsertRoot({ rootKey: 'b', rootPath: '/b' });
    const again = catalog.upsertRoot({ rootKey: 'a', rootPath: '/a' });

    expect(first).toEqual({ kind: 'created', root: { id: 1, rootKey: 'a', rootPath: '/a' } });
    expect(second).toEqual({ kind: 'created', root: { id: 2, rootKey: 'b', rootPath: '/b' } });
    expect(again).toEqual({ kind: 'unchanged', root: first.root });
    expect(catalog.listRoots().map((root) => root.rootKey)).toEqual(['a', 'b']);
  });

  it('rejects a key that maps to a different path', () => {
    const catalog = new InMemoryRootCatalog();
    catalog.upsertRoot({ rootKey: 'a', rootPath: '/a' });

    expect(() => catalog.upsertRoot({ rootKey: 'a', rootPath: '/other' })).toThrow(
      'Corrupt file-search root identity'
    );
  });

  it('never reuses an id after a row is deleted', () => {
    const catalog = new InMemoryRootCatalog();
    catalog.upsertRoot({ rootKey: 'a', rootPath: '/a' });
    catalog.deleteRoot('a');
    catalog.deleteRoot('missing');

    expect(catalog.listRoots()).toEqual([]);
    expect(catalog.upsertRoot({ rootKey: 'a', rootPath: '/a' }).root.id).toBe(2);
  });
});
