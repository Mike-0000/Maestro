import { describe, expect, it } from 'vitest';
import { fileSearchComponent, fileSearchComponentConfigSchema } from './component';

describe('fileSearchComponentConfigSchema', () => {
  it('defines a file-search worker component with its runtime dependencies', () => {
    expect(fileSearchComponent.id).toBe('file-search');
    expect(Object.keys(fileSearchComponent.requirements)).toEqual(['watcher', 'userEnv']);
  });

  it('accepts an optional legacy database path and search-engine configuration', () => {
    expect(
      fileSearchComponentConfigSchema.parse({
        legacyDatabasePath: '/tmp/file-search.db',
        ripgrepPath: 'rg',
        maxConcurrentScans: 2,
        maxConcurrentContentSearches: 4,
      })
    ).toEqual({
      legacyDatabasePath: '/tmp/file-search.db',
      ripgrepPath: 'rg',
      maxConcurrentScans: 2,
      maxConcurrentContentSearches: 4,
    });
    expect(fileSearchComponentConfigSchema.parse({})).toEqual({});
    expect(() => fileSearchComponentConfigSchema.parse({ legacyDatabasePath: '' })).toThrow();
    expect(() =>
      fileSearchComponentConfigSchema.parse({ legacyDatabasePath: 'file-search.db' })
    ).toThrow('must be absolute');
    expect(() => fileSearchComponentConfigSchema.parse({ ripgrepPath: '' })).toThrow();
    expect(() =>
      fileSearchComponentConfigSchema.parse({ maxConcurrentContentSearches: 0 })
    ).toThrow();
  });

  it('ignores the retired databasePath setting from older callers', () => {
    expect(fileSearchComponentConfigSchema.parse({ databasePath: '/tmp/file-search.db' })).toEqual(
      {}
    );
  });
});
