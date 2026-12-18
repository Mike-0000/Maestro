import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { DefaultFileSearchExclusions } from '../../exclusions';
import { createRootPathLister, type CreateRootPathListerOptions } from './path-lister';

const execFileAsync = promisify(execFile);
const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true, maxRetries: 3 }))
  );
});

async function createRoot(): Promise<string> {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'emdash-path-lister-')));
  temporaryDirectories.push(root);
  return root;
}

async function write(root: string, file: string, content = 'x'): Promise<void> {
  const target = path.join(root, ...file.split('/'));
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, content);
}

function lister(rootPath: string, options: Partial<CreateRootPathListerOptions> = {}) {
  const errors: string[] = [];
  const created = createRootPathLister({
    rootPath,
    exclusions: new DefaultFileSearchExclusions(),
    env: async () => process.env,
    onError: (context) => errors.push(context),
    ...options,
  });
  return { lister: created, errors };
}

async function listAll(target: ReturnType<typeof createRootPathLister>) {
  const listing = await target.listAll({ signal: new AbortController().signal, maxEntries: 1_000 });
  return { ...listing, files: [...listing.files].sort() };
}

async function initRepo(root: string): Promise<void> {
  await execFileAsync('git', ['init', '-q', '-b', 'main'], { cwd: root });
}

describe('createRootPathLister', () => {
  it('lists git work trees with git', async () => {
    const root = await createRoot();
    await initRepo(root);
    await write(root, '.gitignore', 'Saved/\n');
    await write(root, 'src/a.ts');
    await write(root, 'Saved/b.bin');

    const { lister: target, errors } = lister(root);
    expect(await listAll(target)).toEqual({
      source: 'git',
      truncated: false,
      files: ['.gitignore', 'src/a.ts'],
    });
    expect(errors).toEqual([]);
  });

  it('walks plain directories without reporting an error', async () => {
    const root = await createRoot();
    await write(root, '.gitignore', 'Saved/\n');
    await write(root, 'src/a.ts');
    await write(root, 'Saved/b.bin');

    const { lister: target, errors } = lister(root);
    expect(await listAll(target)).toEqual({
      source: 'walk',
      truncated: false,
      files: ['.gitignore', 'src/a.ts'],
    });
    expect(errors).toEqual([]);
  });

  it('walks a root that sits inside an ignored directory of a repository', async () => {
    const repo = await createRoot();
    await initRepo(repo);
    await write(repo, '.gitignore', 'Saved/\n');
    await write(repo, 'Saved/scratch/notes.txt');

    const { lister: target, errors } = lister(path.join(repo, 'Saved', 'scratch'));
    expect(await listAll(target)).toEqual({
      source: 'walk',
      truncated: false,
      files: ['notes.txt'],
    });
    expect(errors).toEqual([]);
  });

  it('falls back to the walker when git is unavailable and reports it once', async () => {
    const root = await createRoot();
    await initRepo(root);
    await write(root, '.gitignore', 'Saved/\n');
    await write(root, 'src/a.ts');
    await write(root, 'Saved/b.bin');

    const { lister: target, errors } = lister(root, { gitExecutable: 'git-missing-xyz' });
    expect((await listAll(target)).source).toBe('walk');
    expect((await listAll(target)).files).toEqual(['.gitignore', 'src/a.ts']);
    expect(errors).toEqual(['file-search git listing unavailable; walking the root']);
  });

  it('fails for a missing root and asks for a listing before resolving changes', async () => {
    const root = await createRoot();
    const { lister: missing } = lister(path.join(root, 'missing'));
    await expect(listAll(missing)).rejects.toMatchObject({ code: 'ENOENT' });

    const { lister: fresh } = lister(root);
    expect(
      await fresh.resolveChanges([], {
        signal: new AbortController().signal,
        isIndexedFile: () => false,
      })
    ).toEqual({ kind: 'relist-required', reason: 'root not listed yet' });
  });
});
