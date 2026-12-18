import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import type { BoundExec } from '#services/exec/api';
import { DefaultFileSearchExclusions } from '../../exclusions';
import { relativePath as relative } from '../../testing/paths';
import { createListingGitExec } from './git-exec';
import { detectGitRoot, GitPathLister } from './git-path-lister';

const execFileAsync = promisify(execFile);
const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true, maxRetries: 3 }))
  );
});

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync(
    'git',
    ['-c', 'user.email=test@example.com', '-c', 'user.name=Test', ...args],
    { cwd }
  );
  return stdout;
}

async function write(root: string, file: string, content = 'x'): Promise<void> {
  const target = path.join(root, ...file.split('/'));
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, content);
}

async function makeRepo(): Promise<string> {
  const repo = await realpath(await mkdtemp(path.join(tmpdir(), 'emdash-git-lister-')));
  temporaryDirectories.push(repo);
  await git(repo, 'init', '-q', '-b', 'main');
  await git(repo, 'config', 'core.autocrlf', 'false');
  return repo;
}

async function commitAll(repo: string): Promise<void> {
  await git(repo, 'add', '-A');
  await git(repo, 'commit', '-q', '-m', 'init');
}

/** A git lister for `root`, counting every git process it starts. */
async function createLister(root: string, exclusions = new DefaultFileSearchExclusions()) {
  const counter = { spawns: 0 };
  const env = async () => process.env;
  const detection = await detectGitRoot(
    createListingGitExec({ cwd: root, env }),
    new AbortController().signal
  );
  if (detection.kind !== 'git') throw new Error(`expected a git root, got ${detection.kind}`);
  const lister = new GitPathLister({
    rootPath: root,
    exclusions,
    toplevel: detection.toplevel,
    prefix: detection.prefix,
    createExec: (cwd) => countingExec(createListingGitExec({ cwd, env }), counter),
  });
  return { lister, counter };
}

function countingExec(base: BoundExec, counter: { spawns: number }): BoundExec {
  return {
    file: base.file,
    cwd: base.cwd,
    env: base.env,
    exec: (args, options) => {
      counter.spawns += 1;
      return base.exec(args, options);
    },
    execStreaming: (args, onStdout, options) => {
      counter.spawns += 1;
      return base.execStreaming(args, onStdout, options);
    },
    execBuffer: (args, options) => {
      counter.spawns += 1;
      return base.execBuffer(args, options);
    },
    spawn: (args, options) => {
      counter.spawns += 1;
      return base.spawn(args, options);
    },
    withCwd: (cwd) => countingExec(base.withCwd(cwd), counter),
  };
}

async function listFiles(lister: GitPathLister, maxEntries = 200_000) {
  const listing = await lister.listAll({ signal: new AbortController().signal, maxEntries });
  return { ...listing, files: [...listing.files].sort() };
}

function resolve(lister: GitPathLister, paths: string[], indexed: string[] = []) {
  const indexedSet = new Set(indexed);
  return lister.resolveChanges(paths.map(relative), {
    signal: new AbortController().signal,
    isIndexedFile: (target) => indexedSet.has(target),
  });
}

describe('detectGitRoot', () => {
  it('reports a work tree root, a subdirectory prefix and non-repositories', async () => {
    const repo = await makeRepo();
    await write(repo, 'pkg/src/a.ts');
    const env = async () => process.env;
    const signal = new AbortController().signal;

    const top = await detectGitRoot(createListingGitExec({ cwd: repo, env }), signal);
    expect(top).toMatchObject({ kind: 'git', prefix: '' });
    const sub = await detectGitRoot(
      createListingGitExec({ cwd: path.join(repo, 'pkg'), env }),
      signal
    );
    expect(sub).toMatchObject({ kind: 'git', prefix: 'pkg/' });

    const plain = await realpath(await mkdtemp(path.join(tmpdir(), 'emdash-git-lister-plain-')));
    temporaryDirectories.push(plain);
    expect(await detectGitRoot(createListingGitExec({ cwd: plain, env }), signal)).toEqual({
      kind: 'not-git',
    });
  });

  it('treats a root inside an ignored directory as not git', async () => {
    const repo = await makeRepo();
    await write(repo, '.gitignore', 'Saved/\n');
    await write(repo, 'Saved/scratch/notes.txt');
    const detection = await detectGitRoot(
      createListingGitExec({
        cwd: path.join(repo, 'Saved', 'scratch'),
        env: async () => process.env,
      }),
      new AbortController().signal
    );
    expect(detection).toEqual({ kind: 'not-git' });
  });

  it('reports a missing git executable as unavailable', async () => {
    const repo = await makeRepo();
    const detection = await detectGitRoot(
      createListingGitExec({
        cwd: repo,
        env: async () => process.env,
        gitExecutable: 'git-missing-xyz',
      }),
      new AbortController().signal
    );
    expect(detection.kind).toBe('unavailable');
  });
});

describe('GitPathLister.listAll', () => {
  it('lists tracked and untracked files but never ignored, deleted or skip-worktree ones', async () => {
    const repo = await makeRepo();
    await write(repo, '.gitignore', 'Saved/\nIntermediate/\n*.log\n');
    await write(repo, 'src/index.ts');
    await write(repo, 'src/deleted.ts');
    await write(repo, 'src/sparse.ts');
    await write(repo, 'docs/my notes.md');
    await write(repo, 'docs/café.md');
    await write(repo, '-leading-dash.txt');
    await commitAll(repo);
    await git(repo, 'update-index', '--skip-worktree', 'src/sparse.ts');
    await rm(path.join(repo, 'src', 'deleted.ts'));
    await write(repo, 'src/untracked.ts');
    await write(repo, 'debug.log');
    await write(repo, 'Saved/Voice/build-1/blob.bin');
    await write(repo, 'Intermediate/Build/obj.o');
    await write(repo, 'node_modules/pkg/index.js');
    await write(repo, 'dist/bundle.js');

    const { lister } = await createLister(repo);
    const listing = await listFiles(lister);

    expect(listing).toEqual({
      source: 'git',
      truncated: false,
      files: [
        '-leading-dash.txt',
        '.gitignore',
        'docs/café.md',
        'docs/my notes.md',
        'src/index.ts',
        'src/untracked.ts',
      ],
    });
    const fold = (value: string) =>
      process.platform === 'win32' || process.platform === 'darwin' ? value.toLowerCase() : value;
    expect([...lister.ignoredDirectoryPrefixes].sort()).toEqual(
      ['Intermediate', 'Saved'].map(fold).sort()
    );
  });

  it('lists a repository subdirectory with root-relative paths', async () => {
    const repo = await makeRepo();
    await write(repo, '.gitignore', 'Saved/\n');
    await write(repo, 'outside.ts');
    await write(repo, 'game/Source/main.cpp');
    await write(repo, 'game/Saved/log.txt');
    await commitAll(repo);
    await write(repo, 'game/Source/new.cpp');

    const { lister } = await createLister(path.join(repo, 'game'));
    expect((await listFiles(lister)).files).toEqual(['Source/main.cpp', 'Source/new.cpp']);
  });

  it('lists nested untracked repositories and submodules with their prefix', async () => {
    const repo = await makeRepo();
    await write(repo, 'main.ts');
    await commitAll(repo);

    const nested = path.join(repo, 'vendor', 'clone');
    await mkdir(nested, { recursive: true });
    await git(nested, 'init', '-q', '-b', 'main');
    await write(nested, '.gitignore', 'out-of-tree/\n');
    await write(nested, 'lib.ts');
    await write(nested, 'out-of-tree/big.bin');

    const library = await makeRepo();
    await write(library, 'module.ts');
    await commitAll(library);
    await git(
      repo,
      '-c',
      'protocol.file.allow=always',
      'submodule',
      'add',
      '-q',
      library,
      'modules/library'
    );
    await git(repo, 'commit', '-q', '-m', 'submodule');

    const { lister } = await createLister(repo);
    expect((await listFiles(lister)).files).toEqual([
      '.gitmodules',
      'main.ts',
      'modules/library/module.ts',
      'vendor/clone/.gitignore',
      'vendor/clone/lib.ts',
    ]);
  });

  it('stops at the entry cap and reports truncation', async () => {
    const repo = await makeRepo();
    for (let index = 0; index < 50; index += 1) await write(repo, `files/f${index}.txt`);

    const { lister } = await createLister(repo);
    const listing = await listFiles(lister, 10);
    expect(listing.truncated).toBe(true);
    expect(listing.files).toHaveLength(10);
  });

  it('applies lease exclusions on top of git', async () => {
    const repo = await makeRepo();
    await write(repo, 'src/a.ts');
    await write(repo, 'generated/b.ts');
    const { lister } = await createLister(
      repo,
      new DefaultFileSearchExclusions({ patterns: ['generated'] })
    );
    expect((await listFiles(lister)).files).toEqual(['src/a.ts']);
  });
});

describe('GitPathLister.resolveChanges', () => {
  async function listedRepo() {
    const repo = await makeRepo();
    await write(repo, '.gitignore', 'Saved/\n*.log\nBuild/\n');
    await write(repo, 'src/index.ts');
    await write(repo, 'Saved/Voice/a.bin');
    await commitAll(repo);
    const created = await createLister(repo);
    await listFiles(created.lister);
    created.counter.spawns = 0;
    return { repo, ...created };
  }

  it('upserts new files and skips ignored ones', async () => {
    const { repo, lister } = await listedRepo();
    await write(repo, 'src/new.ts');
    await write(repo, 'src/trace.log');
    await write(repo, 'src/index.ts', 'changed');

    expect(
      await resolve(lister, ['src/new.ts', 'src/trace.log', 'src/index.ts'], ['src/index.ts'])
    ).toEqual({
      kind: 'patches',
      patches: [
        { kind: 'delete-subtree', path: 'src/new.ts' },
        { kind: 'upsert-file', path: 'src/new.ts' },
      ],
    });
  });

  it('drops events below known ignored directories without starting git', async () => {
    const { repo, lister, counter } = await listedRepo();
    await write(repo, 'Saved/Voice/build-2/blob.bin');
    await write(repo, 'Saved/other.bin');

    const result = await resolve(lister, ['Saved/Voice/build-2', 'Saved/other.bin']);
    expect(result).toEqual({ kind: 'patches', patches: [] });
    expect(counter.spawns).toBe(0);
  });

  it('drops repository metadata events even when exclusions allow .git', async () => {
    const repo = await makeRepo();
    await write(repo, 'src/index.ts');
    await commitAll(repo);
    const { lister, counter } = await createLister(
      repo,
      new DefaultFileSearchExclusions({ patterns: [] })
    );
    await listFiles(lister);
    counter.spawns = 0;
    await write(repo, '.git/ORIG_HEAD');

    expect(await resolve(lister, ['.git/ORIG_HEAD', '.git/logs'])).toEqual({
      kind: 'patches',
      patches: [],
    });
    expect(counter.spawns).toBe(0);
  });

  it('still indexes new files in a directory that only held ignored files', async () => {
    const repo = await makeRepo();
    await write(repo, '.gitignore', '*.log\n');
    await write(repo, 'src/index.ts');
    await write(repo, 'logs/a.log');
    await commitAll(repo);
    const { lister } = await createLister(repo);
    await listFiles(lister);
    expect([...lister.ignoredDirectoryPrefixes]).not.toContain('logs');

    await write(repo, 'logs/notes.txt');
    expect(await resolve(lister, ['logs/notes.txt'])).toEqual({
      kind: 'patches',
      patches: [
        { kind: 'delete-subtree', path: 'logs/notes.txt' },
        { kind: 'upsert-file', path: 'logs/notes.txt' },
      ],
    });
  });

  it('replaces new directories and deletes vanished paths', async () => {
    const { repo, lister } = await listedRepo();
    await write(repo, 'pkg/a.ts');
    await write(repo, 'pkg/deep/b.ts');
    await write(repo, 'pkg/deep/c.log');
    await rm(path.join(repo, 'src'), { recursive: true });

    expect(await resolve(lister, ['pkg', 'src'])).toEqual({
      kind: 'patches',
      patches: [
        { kind: 'delete-subtree', path: 'src' },
        { kind: 'replace-subtree', path: 'pkg', files: ['pkg/a.ts', 'pkg/deep/b.ts'] },
      ],
    });
  });

  it('learns a new ignored directory so later churn inside it spawns nothing', async () => {
    const { repo, lister, counter } = await listedRepo();
    await write(repo, 'Build/obj/a.o');

    expect(await resolve(lister, ['Build'])).toEqual({ kind: 'patches', patches: [] });
    expect(counter.spawns).toBeGreaterThan(0);

    counter.spawns = 0;
    await write(repo, 'Build/obj/b.o');
    expect(await resolve(lister, ['Build/obj/b.o'])).toEqual({ kind: 'patches', patches: [] });
    expect(counter.spawns).toBe(0);
  });

  it('requires a full listing when ignore rules change or too much changed', async () => {
    const { repo, lister, counter } = await listedRepo();
    await write(repo, '.gitignore', 'Saved/\n');
    expect(await resolve(lister, ['.gitignore'])).toEqual({
      kind: 'relist-required',
      reason: 'ignore rules changed',
    });

    const many = Array.from({ length: 2_001 }, (_, index) => `src/file-${index}.ts`);
    expect(await resolve(lister, many)).toEqual({
      kind: 'relist-required',
      reason: 'too many changes',
    });

    const directories = Array.from({ length: 65 }, (_, index) => `dirs/d${index}`);
    await Promise.all(
      directories.map((directory) => mkdir(path.join(repo, directory), { recursive: true }))
    );
    expect(await resolve(lister, directories)).toEqual({
      kind: 'relist-required',
      reason: 'too many changes',
    });
    expect(counter.spawns).toBe(0);
  });
});
