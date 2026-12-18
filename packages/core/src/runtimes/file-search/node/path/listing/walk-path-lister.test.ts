import type { Dirent } from 'node:fs';
import { mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DefaultFileSearchExclusions } from '../../exclusions';
import { relativePath as relative } from '../../testing/paths';
import { WalkPathLister, type WalkFileSystem } from './walk-path-lister';

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true, maxRetries: 3 }))
  );
});

async function createRoot(): Promise<string> {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'emdash-walk-lister-')));
  temporaryDirectories.push(root);
  return root;
}

async function write(root: string, file: string, content = 'x'): Promise<void> {
  const target = path.join(root, ...file.split('/'));
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, content);
}

function createLister(root: string, fs?: Partial<WalkFileSystem>, patterns?: string[]) {
  return new WalkPathLister({
    rootPath: root,
    exclusions: new DefaultFileSearchExclusions(patterns ? { patterns } : {}),
    fs,
  });
}

async function listFiles(lister: WalkPathLister, maxEntries = 200_000) {
  const listing = await lister.listAll({ signal: new AbortController().signal, maxEntries });
  return { ...listing, files: [...listing.files].sort() };
}

const readDirents = (directory: string): Promise<Dirent[]> =>
  readdir(directory, { withFileTypes: true });

function codeError(code: string): Error {
  return Object.assign(new Error(code), { code });
}

describe('WalkPathLister.listAll', () => {
  it('honors nested .gitignore and .ignore files, negations and exclusions', async () => {
    const root = await createRoot();
    await write(root, '.gitignore', 'Saved/\n*.log\n!keep.log\n');
    await write(root, '.ignore', 'Intermediate/\n');
    await write(root, 'src/index.ts');
    await write(root, 'src/trace.log');
    await write(root, 'src/keep.log');
    await write(root, 'src/generated/.gitignore', '*\n!.gitignore\n!wanted.ts\n');
    await write(root, 'src/generated/wanted.ts');
    await write(root, 'src/generated/unwanted.ts');
    await write(root, 'Saved/Voice/blob.bin');
    await write(root, 'Intermediate/obj.o');
    await write(root, 'node_modules/pkg/index.js');
    await write(root, '.git/HEAD', 'ref: refs/heads/main\n');
    await write(root, '.git/info/exclude', 'local-only.txt\n');
    await write(root, 'local-only.txt');

    expect(await listFiles(createLister(root, undefined, []))).toEqual({
      source: 'walk',
      truncated: false,
      files: [
        '.gitignore',
        '.ignore',
        'node_modules/pkg/index.js',
        'src/generated/.gitignore',
        'src/generated/wanted.ts',
        'src/index.ts',
        'src/keep.log',
      ],
    });
    expect((await listFiles(createLister(root))).files).not.toContain('node_modules/pkg/index.js');
  });

  it('never reads ignored directories', async () => {
    const root = await createRoot();
    await write(root, '.gitignore', 'Saved/\n');
    await write(root, 'Saved/Voice/build-1/blob.bin');
    await write(root, 'src/a.ts');
    const read: string[] = [];
    const lister = createLister(root, {
      readdir: (directory) => {
        read.push(path.relative(root, directory));
        return readDirents(directory);
      },
    });

    expect((await listFiles(lister)).files).toEqual(['.gitignore', 'src/a.ts']);
    expect(read.sort()).toEqual(['', 'src']);
  });

  it('skips child directories that vanish or fail with EBADF/EBUSY while listing', async () => {
    const root = await createRoot();
    await write(root, 'keep/a.ts');
    await write(root, 'vanishing/b.ts');
    await write(root, 'locked/c.ts');
    await write(root, 'busy/d.ts');
    const lister = createLister(root, {
      readdir: async (directory) => {
        const name = path.relative(root, directory);
        if (name === 'vanishing') throw codeError('ENOENT');
        if (name === 'locked') throw codeError('EBADF');
        if (name === 'busy') throw codeError('EBUSY');
        return readDirents(directory);
      },
    });

    expect((await listFiles(lister)).files).toEqual(['keep/a.ts']);
  });

  it('fails when the root itself is missing', async () => {
    const root = await createRoot();
    await expect(listFiles(createLister(path.join(root, 'missing')))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('stops at the entry cap', async () => {
    const root = await createRoot();
    for (let index = 0; index < 30; index += 1) await write(root, `f${index}.txt`);
    const listing = await listFiles(createLister(root), 5);
    expect(listing.truncated).toBe(true);
    expect(listing.files).toHaveLength(5);
  });

  it.skipIf(process.platform === 'win32')(
    'keeps safe file symlinks and skips directory symlinks and root escapes',
    async () => {
      const parent = await createRoot();
      const root = path.join(parent, 'workspace');
      await write(root, 'real-file.ts');
      await write(root, 'real-dir/child.ts');
      await write(parent, 'outside/secret.ts');
      await symlink('real-file.ts', path.join(root, 'file-link'));
      await symlink('real-dir', path.join(root, 'directory-link'));
      await symlink(path.join(parent, 'outside', 'secret.ts'), path.join(root, 'outside-link'));
      await symlink('missing', path.join(root, 'broken-link'));

      expect((await listFiles(createLister(root))).files).toEqual([
        'file-link',
        'real-dir/child.ts',
        'real-file.ts',
      ]);
    }
  );
});

describe('WalkPathLister.resolveChanges', () => {
  async function listedRoot() {
    const root = await createRoot();
    await write(root, '.gitignore', 'Saved/\n*.log\n');
    await write(root, 'src/index.ts');
    await write(root, 'Saved/a.bin');
    const lister = createLister(root);
    await listFiles(lister);
    return { root, lister };
  }

  function resolve(lister: WalkPathLister, paths: string[], indexed: string[] = []) {
    const indexedSet = new Set(indexed);
    return lister.resolveChanges(paths.map(relative), {
      signal: new AbortController().signal,
      isIndexedFile: (target) => indexedSet.has(target),
    });
  }

  it('patches new files and directories and skips ignored ones', async () => {
    const { root, lister } = await listedRoot();
    await write(root, 'src/new.ts');
    await write(root, 'src/debug.log');
    await write(root, 'Saved/b.bin');
    await write(root, 'pkg/.gitignore', 'out/\n');
    await write(root, 'pkg/a.ts');
    await write(root, 'pkg/out/gen.ts');

    expect(
      await resolve(
        lister,
        ['src/new.ts', 'src/debug.log', 'src/index.ts', 'Saved/b.bin', 'pkg'],
        ['src/index.ts']
      )
    ).toEqual({
      kind: 'patches',
      patches: [
        { kind: 'delete-subtree', path: 'src/new.ts' },
        { kind: 'upsert-file', path: 'src/new.ts' },
        { kind: 'replace-subtree', path: 'pkg', files: ['pkg/.gitignore', 'pkg/a.ts'] },
      ],
    });
  });

  it('deletes vanished paths and escalates when ignore files change', async () => {
    const { root, lister } = await listedRoot();
    await rm(path.join(root, 'src'), { recursive: true });
    expect(await resolve(lister, ['src'])).toEqual({
      kind: 'patches',
      patches: [{ kind: 'delete-subtree', path: 'src' }],
    });
    expect(await resolve(lister, ['.gitignore'])).toEqual({
      kind: 'relist-required',
      reason: 'ignore rules changed',
    });
  });
});
