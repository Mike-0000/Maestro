import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { relativePath as relative } from '../../testing/paths';
import { IgnoreRules } from './ignore-rules';

const ROOT = path.resolve('/virtual-root');

function rulesFrom(files: Record<string, string>, caseInsensitive = false) {
  const errors: unknown[] = [];
  const rules = new IgnoreRules({
    rootPath: ROOT,
    caseInsensitive,
    onError: (_context, error) => errors.push(error),
    readFile: async (file) => {
      const key = path.relative(ROOT, file).split(path.sep).join('/');
      if (key === 'unreadable/.gitignore') {
        throw Object.assign(new Error('denied'), { code: 'EACCES' });
      }
      const content = files[key];
      if (content === undefined) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      return content;
    },
  });
  return { rules, errors };
}

describe('IgnoreRules', () => {
  it('lets deeper levels and later files override, including negations', async () => {
    const { rules } = rulesFrom({
      '.git/info/exclude': 'local.txt\n',
      '.gitignore': '*.log\nbuild/\n',
      '.ignore': '!important.log\n',
      'src/.gitignore': '!debug.log\n',
    });
    await rules.loadAncestors(relative('src/a/debug.log'));

    expect(rules.isIgnored(relative('local.txt'), false)).toBe(true);
    expect(rules.isIgnored(relative('trace.log'), false)).toBe(true);
    expect(rules.isIgnored(relative('important.log'), false)).toBe(false);
    expect(rules.isIgnored(relative('src/debug.log'), false)).toBe(false);
    expect(rules.isIgnored(relative('src/other.log'), false)).toBe(true);
    expect(rules.isIgnored(relative('build'), true)).toBe(true);
    expect(rules.isIgnored(relative('build'), false)).toBe(false);
    expect(rules.isIgnored(relative('src/index.ts'), false)).toBe(false);
  });

  it('anchors patterns to the directory of their ignore file', async () => {
    const { rules } = rulesFrom({ 'pkg/.gitignore': '/out\n' });
    await rules.loadAncestors(relative('pkg/sub/out'));

    expect(rules.isIgnored(relative('pkg/out'), true)).toBe(true);
    expect(rules.isIgnored(relative('pkg/sub/out'), true)).toBe(false);
    expect(rules.isIgnored(relative('out'), true)).toBe(false);
  });

  it('finds ignored ancestors', async () => {
    const { rules } = rulesFrom({ '.gitignore': 'Saved/\n' });
    await rules.loadAncestors(relative('Saved/Voice/build-1/blob.bin'));

    expect(rules.hasIgnoredAncestor(relative('Saved/Voice/build-1/blob.bin'))).toBe(true);
    expect(rules.hasIgnoredAncestor(relative('Saved'))).toBe(false);
    expect(rules.hasIgnoredAncestor(relative('src/a.ts'))).toBe(false);
  });

  it('folds case only when asked to', async () => {
    const sensitive = rulesFrom({ '.gitignore': 'Saved/\n' }).rules;
    const insensitive = rulesFrom({ '.gitignore': 'Saved/\n' }, true).rules;
    await sensitive.loadAncestors(relative('saved/x'));
    await insensitive.loadAncestors(relative('saved/x'));

    expect(sensitive.isIgnored(relative('saved'), true)).toBe(false);
    expect(insensitive.isIgnored(relative('saved'), true)).toBe(true);
  });

  it('skips unreadable ignore files and reports it once', async () => {
    const { rules, errors } = rulesFrom({ '.gitignore': '*.log\n' });
    await rules.loadAncestors(relative('unreadable/deep/a.log'));
    await rules.loadDirectory(relative('unreadable'));

    expect(rules.isIgnored(relative('unreadable/a.log'), false)).toBe(true);
    expect(errors).toHaveLength(1);
  });
});
