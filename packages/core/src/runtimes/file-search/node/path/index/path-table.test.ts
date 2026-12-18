import { describe, expect, it } from 'vitest';
import type { PortableRelativePath } from '#primitives/path/api';
import { relativePath as relative } from '../../testing/paths';
import { PathTable, type PathTableOptions } from './path-table';

describe('PathTable', () => {
  it('uses path order for empty text and reproduces the old store ranking for terms', () => {
    const table = tableOf(
      [
        'packages/core/src/ButtonManager.ts',
        'packages/core/src/manager.ts',
        'packages/chat-ui/src/button.tsx',
        'packages/core/src/components/index.ts',
      ],
      { caseInsensitive: false }
    );

    expect(table.search('', ['directory'], 20)).toEqual([
      { path: 'packages', kind: 'directory' },
      { path: 'packages/chat-ui', kind: 'directory' },
      { path: 'packages/chat-ui/src', kind: 'directory' },
      { path: 'packages/core', kind: 'directory' },
      { path: 'packages/core/src', kind: 'directory' },
      { path: 'packages/core/src/components', kind: 'directory' },
    ]);
    expect(table.search('BU', ['file'], 20)).toEqual([
      { path: 'packages/chat-ui/src/button.tsx', kind: 'file' },
      { path: 'packages/core/src/ButtonManager.ts', kind: 'file' },
    ]);
    expect(table.search('core button', ['file'], 20)).toEqual([
      { path: 'packages/core/src/ButtonManager.ts', kind: 'file' },
    ]);
    expect(table.search('core bu', ['file'], 20)).toEqual([
      { path: 'packages/core/src/ButtonManager.ts', kind: 'file' },
    ]);
    expect(table.search('  ', ['file'], 2)).toEqual([
      { path: 'packages/chat-ui/src/button.tsx', kind: 'file' },
      { path: 'packages/core/src/ButtonManager.ts', kind: 'file' },
    ]);
  });

  it('treats FTS syntax and separators-only queries as literal text', () => {
    const table = tableOf(['src/core"button.ts', 'src/NEAR(core).ts', 'src/core*.ts', 'a-b.ts']);

    expect(table.search('core"button', ['file'], 20)).toEqual([
      { path: 'src/core"button.ts', kind: 'file' },
    ]);
    expect(table.search('NEAR(core)', ['file'], 20)).toEqual([
      { path: 'src/NEAR(core).ts', kind: 'file' },
    ]);
    expect(table.search('core*', ['file'], 20)).toEqual([{ path: 'src/core*.ts', kind: 'file' }]);
    // No terms survive the split: the whole query is one substring.
    expect(table.search(' - ', ['file'], 20)).toEqual([{ path: 'a-b.ts', kind: 'file' }]);
  });

  it('ranks basename matches, then shorter basenames, shorter paths, and folded path', () => {
    const table = tableOf(
      [
        'button/zz/other.ts',
        'deep/nested/button.ts',
        'b/button.ts',
        'B/button.ts',
        'a/button.ts',
        'src/buttons.ts',
      ],
      { caseInsensitive: false }
    );

    expect(table.search('button', ['file'], 20).map((hit) => hit.path)).toEqual([
      'a/button.ts',
      'B/button.ts',
      'b/button.ts',
      'deep/nested/button.ts',
      'src/buttons.ts',
      'button/zz/other.ts',
    ]);
    // Two basename hits beat one even with a longer basename.
    const multi = tableOf(['core/manager.ts', 'x/core-manager-long.ts']);
    expect(multi.search('core manager', ['file'], 20).map((hit) => hit.path)).toEqual([
      'x/core-manager-long.ts',
      'core/manager.ts',
    ]);
  });

  it('filters by kind, mixes kinds in one ranking, and honors the limit', () => {
    const table = tableOf(['src/button/index.ts', 'src/button.ts', 'lib/other.ts']);

    expect(table.search('button', ['directory'], 20)).toEqual([
      { path: 'src/button', kind: 'directory' },
    ]);
    expect(table.search('button', ['file', 'directory'], 20)).toEqual([
      { path: 'src/button', kind: 'directory' },
      { path: 'src/button.ts', kind: 'file' },
      { path: 'src/button/index.ts', kind: 'file' },
    ]);
    expect(table.search('', ['file', 'directory'], 3)).toEqual([
      { path: 'lib', kind: 'directory' },
      { path: 'lib/other.ts', kind: 'file' },
      { path: 'src', kind: 'directory' },
    ]);
    expect(table.search('button', ['file'], 1)).toEqual([{ path: 'src/button.ts', kind: 'file' }]);
    expect(table.search('button', ['file'], 0)).toEqual([]);
    expect(() => table.search('button', [], 20)).toThrow('At least one path kind is required');
  });

  it('derives directories with ref-counts and never reports the root', () => {
    const table = tableOf(['a/b/one.ts', 'a/b/two.ts', 'a/three.ts', 'top.ts']);
    expect(table.fileCount).toBe(4);
    expect(table.hasDirectory(relative('a'))).toBe(true);
    expect(table.hasDirectory(relative('a/b'))).toBe(true);
    expect(table.hasDirectory(relative(''))).toBe(false);
    expect(table.hasDirectory(relative('top.ts'))).toBe(false);

    table.apply([{ kind: 'delete-subtree', path: relative('a/b/one.ts') }]);
    expect(table.hasDirectory(relative('a/b'))).toBe(true);
    table.apply([{ kind: 'delete-subtree', path: relative('a/b/two.ts') }]);
    expect(table.hasDirectory(relative('a/b'))).toBe(false);
    expect(table.hasDirectory(relative('a'))).toBe(true);
    table.apply([{ kind: 'delete-subtree', path: relative('a/three.ts') }]);
    expect(table.hasDirectory(relative('a'))).toBe(false);
    expect(table.search('', ['file', 'directory'], 20)).toEqual([{ path: 'top.ts', kind: 'file' }]);
  });

  it('applies file and subtree patches in order', () => {
    const table = tableOf(['src/old.ts', 'src/sub/deep.ts', 'keep.ts']);

    table.apply([
      { kind: 'replace-subtree', path: relative('src'), files: [relative('src/new.ts')] },
      { kind: 'upsert-file', path: relative('added.ts') },
      { kind: 'upsert-file', path: relative('added.ts') },
      { kind: 'delete-subtree', path: relative('keep.ts') },
      { kind: 'delete-subtree', path: relative('missing/path') },
    ]);

    expect(table.search('', ['file', 'directory'], 20)).toEqual([
      { path: 'added.ts', kind: 'file' },
      { path: 'src', kind: 'directory' },
      { path: 'src/new.ts', kind: 'file' },
    ]);
    expect(table.hasDirectory(relative('src/sub'))).toBe(false);
    expect(table.fileCount).toBe(2);

    table.apply([{ kind: 'delete-subtree', path: relative('') }]);
    expect(table.fileCount).toBe(0);
    expect(table.search('', ['file', 'directory'], 20)).toEqual([]);
  });

  it('rejects replacement files outside the subtree without changing anything', () => {
    const table = tableOf(['src/a.ts', 'srcx/b.ts']);

    expect(() =>
      table.apply([
        { kind: 'delete-subtree', path: relative('src') },
        { kind: 'replace-subtree', path: relative('src'), files: [relative('srcx/c.ts')] },
      ])
    ).toThrow("Replacement entry 'srcx/c.ts' is outside subtree 'src'");
    expect(() => table.apply([{ kind: 'upsert-file', path: relative('') }])).toThrow();
    expect(table.fileCount).toBe(2);
    expect(table.hasFile(relative('src/a.ts'))).toBe(true);

    // The subtree path itself (a file replacing a directory) and root replacement are allowed.
    table.apply([{ kind: 'replace-subtree', path: relative('src'), files: [relative('src')] }]);
    expect(table.hasFile(relative('src'))).toBe(true);
    expect(table.hasDirectory(relative('src'))).toBe(false);
    table.apply([{ kind: 'replace-subtree', path: relative(''), files: [relative('only.ts')] }]);
    expect(table.search('', ['file'], 20)).toEqual([{ path: 'only.ts', kind: 'file' }]);
  });

  it('resolves file/directory conflicts in favor of the newest file', () => {
    const table = tableOf(['thing/inner.ts', 'other.ts']);

    table.apply([{ kind: 'upsert-file', path: relative('thing') }]);
    expect(table.hasFile(relative('thing'))).toBe(true);
    expect(table.hasFile(relative('thing/inner.ts'))).toBe(false);
    expect(table.hasDirectory(relative('thing'))).toBe(false);

    table.apply([{ kind: 'upsert-file', path: relative('other.ts/child.ts') }]);
    expect(table.hasFile(relative('other.ts'))).toBe(false);
    expect(table.hasDirectory(relative('other.ts'))).toBe(true);
    expect(table.fileCount).toBe(2);
  });

  it('treats wildcard and prefix-sharing names literally when deleting a subtree', () => {
    const table = tableOf(['wild%/deleted.ts', 'wild-card/kept.ts', 'wild%x/kept.ts']);

    table.apply([{ kind: 'delete-subtree', path: relative('wild%') }]);
    expect(table.search('', ['file', 'directory'], 20)).toEqual([
      { path: 'wild%x', kind: 'directory' },
      { path: 'wild%x/kept.ts', kind: 'file' },
      { path: 'wild-card', kind: 'directory' },
      { path: 'wild-card/kept.ts', kind: 'file' },
    ]);
  });

  it('folds case for lookups and dedupe when case-insensitive', () => {
    const folded = tableOf(['Src/Button.ts', 'src/button.ts'], { caseInsensitive: true });
    expect(folded.fileCount).toBe(1);
    expect(folded.hasFile(relative('SRC/BUTTON.TS'))).toBe(true);
    expect(folded.hasDirectory(relative('src'))).toBe(true);

    folded.apply([{ kind: 'upsert-file', path: relative('src/BUTTON.ts') }]);
    expect(folded.search('', ['file'], 20)).toEqual([{ path: 'src/BUTTON.ts', kind: 'file' }]);
    folded.apply([{ kind: 'delete-subtree', path: relative('SRC') }]);
    expect(folded.fileCount).toBe(0);
    expect(folded.hasDirectory(relative('Src'))).toBe(false);

    const exact = tableOf(['Src/Button.ts', 'src/button.ts'], { caseInsensitive: false });
    expect(exact.fileCount).toBe(2);
    expect(exact.hasFile(relative('SRC/BUTTON.TS'))).toBe(false);
    expect(exact.search('', ['file'], 20)).toEqual([
      { path: 'Src/Button.ts', kind: 'file' },
      { path: 'src/button.ts', kind: 'file' },
    ]);
    // Matching is case-insensitive in both modes.
    expect(exact.search('BUTTON', ['file'], 20)).toHaveLength(2);
  });

  it('keeps directories consistent for names whose lowercase changes length', () => {
    // 'İ' (U+0130) lowercases to two UTF-16 units.
    const table = tableOf(['İİ/dir/file.ts'], { caseInsensitive: true });
    expect(table.hasDirectory(relative('İİ'))).toBe(true);
    expect(table.hasDirectory(relative('İİ/dir'))).toBe(true);
    expect(table.search('', ['directory'], 20).map((hit) => hit.path)).toEqual(['İİ', 'İİ/dir']);
    table.apply([{ kind: 'delete-subtree', path: relative('İİ') }]);
    expect(table.fileCount).toBe(0);
    expect(table.hasDirectory(relative('İİ/dir'))).toBe(false);
  });

  it('applies a large replace-subtree patch and a large initial listing', () => {
    const table = PathTable.fromFiles([
      relative('big/stale.ts'),
      ...manyFiles('appended', LARGE_ENTRY_COUNT),
    ]);
    table.apply([
      {
        kind: 'replace-subtree',
        path: relative('big'),
        files: manyFiles('big', LARGE_ENTRY_COUNT),
      },
    ]);

    expect(table.fileCount).toBe(LARGE_ENTRY_COUNT * 2);
    expect(table.hasFile(relative('big/stale.ts'))).toBe(false);
    expect(table.search('', ['file'], 200)).toHaveLength(200);
    expect(table.search('file-06999', ['file'], 5)).toEqual([
      { path: 'big/file-06999.ts', kind: 'file' },
      { path: 'appended/file-06999.ts', kind: 'file' },
    ]);
    expect(table.search('big file-06999', ['file'], 5)).toEqual([
      { path: 'big/file-06999.ts', kind: 'file' },
    ]);
  });

  it('searches 200k paths with two terms quickly', () => {
    const files: PortableRelativePath[] = [];
    for (let index = 0; index < 200_000; index += 1) {
      const area = `area-${index % 97}`;
      const module = `module-${index % 1_013}`;
      files.push(relative(`packages/${area}/src/${module}/component-${index}.tsx`));
    }
    const table = PathTable.fromFiles(files, { caseInsensitive: true });
    expect(table.fileCount).toBe(200_000);

    table.search('module comp', ['file'], 20); // warm up
    // Both terms match every path: the worst case for ranking and top-K selection.
    const started = performance.now();
    const hits = table.search('src component', ['file'], 20);
    const elapsed = performance.now() - started;

    expect(hits).toHaveLength(20);
    expect(hits[0]).toEqual({ path: 'packages/area-0/src/module-0/component-0.tsx', kind: 'file' });
    console.info(`PathTable 200k-path two-term search: ${elapsed.toFixed(1)} ms`);
    // Typically single-digit ms; the bound only catches pathological regressions on slow CI.
    expect(elapsed).toBeLessThan(500);
  });
});

/** Matches the old store's large-batch tests (more rows than one SQL statement could bind). */
const LARGE_ENTRY_COUNT = 7_000;

function manyFiles(directory: string, count: number): PortableRelativePath[] {
  return Array.from({ length: count }, (_, index) =>
    relative(`${directory}/file-${String(index).padStart(5, '0')}.ts`)
  );
}

function tableOf(paths: readonly string[], options?: PathTableOptions): PathTable {
  return PathTable.fromFiles(
    paths.map((path) => relative(path)),
    options
  );
}
