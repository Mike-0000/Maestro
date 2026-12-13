import {
  link,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { hostRef, LOCAL_HOST_REF } from '@emdash/core/primitives/host/api';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { WorkspaceIdentity } from '@core/features/workspaces/api/node/workspace-identity-service';
import { MAX_EDITABLE_BYTES, MAX_IMAGE_BYTES, WorkspaceFileAccess } from './workspace-file-access';

let root: string;
let project: string;
let worktree: string;
let outside: string;
let access: WorkspaceFileAccess;
/** False where the OS refuses to create a file symlink (Windows without developer mode). */
let fileLinks = true;

const ws = { projectId: 'p1', workspaceId: 'ws1' };

beforeAll(async () => {
  // The real path: a temp folder is often reached through a link or a short name.
  root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'workspace-file-access-')));
  project = path.join(root, 'project');
  worktree = path.join(root, 'worktrees', 'task');
  outside = path.join(root, 'outside');
  await mkdir(path.join(project, 'config'), { recursive: true });
  await mkdir(path.join(worktree, 'src'), { recursive: true });
  await mkdir(outside, { recursive: true });
  await writeFile(path.join(project, 'config', 'app.toml'), 'key = ""\n');
  await writeFile(path.join(worktree, '.env.example'), 'API_KEY=\n');
  await writeFile(path.join(worktree, 'src', 'index.ts'), 'export {};\n');
  await writeFile(path.join(worktree, 'big.txt'), 'x'.repeat(MAX_EDITABLE_BYTES + 1));
  await writeFile(path.join(worktree, 'image.bin'), Buffer.from([0x89, 0x50, 0x00, 0x47]));
  // A screenshot: binary, and larger than a text file may be.
  const png = Buffer.alloc(MAX_EDITABLE_BYTES + 1024);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]).copy(png);
  await writeFile(path.join(worktree, 'shot.PNG'), png);
  await writeFile(path.join(worktree, 'huge.jpg'), Buffer.alloc(MAX_IMAGE_BYTES + 1));
  await writeFile(path.join(worktree, 'page.html'), '<h1>Hi</h1>\n');
  await writeFile(path.join(outside, 'secret.txt'), 'secret');
  await writeFile(path.join(outside, 'pic.png'), png);
  // A folder link inside the worktree that leads out of it (a junction on Windows).
  await symlink(outside, path.join(worktree, 'elsewhere'), 'junction');
  try {
    await symlink(path.join(outside, 'secret.txt'), path.join(worktree, 'alias.txt'), 'file');
  } catch {
    fileLinks = false;
  }

  const identities: Record<string, WorkspaceIdentity> = {
    ws1: { workspaceId: 'ws1', host: LOCAL_HOST_REF, path: worktree, projectId: 'p1' },
    remote: {
      workspaceId: 'remote',
      host: hostRef('remote', 'ssh-1'),
      path: '/srv/worktrees/task',
      projectId: 'p2',
    },
    gone: {
      workspaceId: 'gone',
      host: LOCAL_HOST_REF,
      path: path.join(root, 'deleted'),
      projectId: 'p3',
    },
  };
  access = new WorkspaceFileAccess({
    resolve: async (workspaceId) => identities[workspaceId] ?? null,
    resolveProject: async (projectId) => {
      if (projectId === 'p1') {
        return { workspaceId: 'repo', host: LOCAL_HOST_REF, path: project, projectId };
      }
      if (projectId === 'p2') {
        return {
          workspaceId: 'repo2',
          host: hostRef('remote', 'ssh-1'),
          path: '/srv/repo',
          projectId,
        };
      }
      return null;
    },
  });
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

async function refusal(
  input: { path: string; create?: boolean },
  workspace: { projectId: string; workspaceId: string } = ws
): Promise<string> {
  const result = await access.checkFile({ ...workspace, ...input });
  if (result.success) throw new Error(`Expected ${input.path} to be refused`);
  return result.error.code;
}

describe('WorkspaceFileAccess.checkFile', () => {
  it("reads a relative path against the agent's working directory, dotfiles included", async () => {
    expect(await access.checkFile({ ...ws, path: '.env.example' })).toEqual({
      success: true,
      data: { path: path.join(worktree, '.env.example'), name: '.env.example', created: false },
    });
    const nested = await access.checkFile({ ...ws, path: './src/index.ts' });
    expect(nested.success && nested.data.path).toBe(path.join(worktree, 'src', 'index.ts'));
  });

  it('allows an absolute path inside the workspace or the project folder', async () => {
    const inWorkspace = await access.checkFile({
      ...ws,
      path: path.join(worktree, 'src', 'index.ts'),
    });
    expect(inWorkspace.success).toBe(true);
    const inProject = await access.checkFile({
      ...ws,
      path: path.join(project, 'config', 'app.toml'),
    });
    expect(inProject.success && inProject.data.path).toBe(path.join(project, 'config', 'app.toml'));
  });

  it('refuses a file outside both folders, absolute or by climbing out', async () => {
    expect(await refusal({ path: path.join(outside, 'secret.txt') })).toBe('outside-roots');
    expect(await refusal({ path: '../../outside/secret.txt' })).toBe('outside-roots');
    expect(await refusal({ path: '/etc/passwd' })).toBe('outside-roots');
  });

  it('refuses a file reached through a link that leaves the folders', async () => {
    expect(await refusal({ path: 'elsewhere/secret.txt' })).toBe('outside-roots');
    if (fileLinks) expect(await refusal({ path: 'alias.txt' })).toBe('outside-roots');
  });

  it('refuses a folder, a binary file and a file too large for the editor', async () => {
    expect(await refusal({ path: 'src' })).toBe('not-a-file');
    expect(await refusal({ path: '.' })).toBe('not-a-file');
    expect(await refusal({ path: 'image.bin' })).toBe('binary');
    expect(await refusal({ path: 'big.txt' })).toBe('too-large');
  });

  it('opens an image for viewing up to the image limit, and an HTML page as text', async () => {
    expect(await access.checkFile({ ...ws, path: 'shot.PNG' })).toEqual({
      success: true,
      data: { path: path.join(worktree, 'shot.PNG'), name: 'shot.PNG', created: false },
    });
    expect((await access.checkFile({ ...ws, path: 'page.html' })).success).toBe(true);
    expect(await refusal({ path: 'huge.jpg' })).toBe('too-large');
    expect(await refusal({ path: 'elsewhere/pic.png' })).toBe('outside-roots');
    expect(await refusal({ path: path.join(outside, 'pic.png') })).toBe('outside-roots');
  });

  it('never creates an image', async () => {
    expect(await refusal({ path: 'new.png', create: true })).toBe('create-failed');
    expect(await refusal({ path: 'new.png' })).toBe('not-found');
  });

  it('reports a missing file, and refuses empty paths and NUL bytes', async () => {
    expect(await refusal({ path: '.env.local' })).toBe('not-found');
    expect(await refusal({ path: 'src/index.ts/nope' })).toBe('not-found');
    expect(await refusal({ path: '   ' })).toBe('invalid-path');
    expect(await refusal({ path: 'a\0b' })).toBe('invalid-path');
  });

  it('refuses an unknown workspace, one from another project and one no longer on disk', async () => {
    expect(await refusal({ path: 'a' }, { projectId: 'p1', workspaceId: 'nope' })).toBe(
      'unknown-workspace'
    );
    expect(await refusal({ path: 'a' }, { projectId: 'p2', workspaceId: 'ws1' })).toBe(
      'unknown-workspace'
    );
    expect(await refusal({ path: 'a' }, { projectId: 'p3', workspaceId: 'gone' })).toBe(
      'unknown-workspace'
    );
  });

  it('creates a missing .env file empty and private', async () => {
    const result = await access.checkFile({ ...ws, path: '.env.local', create: true });
    const file = path.join(worktree, '.env.local');
    expect(result).toEqual({
      success: true,
      data: { path: file, name: '.env.local', created: true },
    });
    expect(await readFile(file, 'utf8')).toBe('');
    if (process.platform !== 'win32') expect((await stat(file)).mode & 0o777).toBe(0o600);

    // An existing file is opened as it is, not created again.
    const again = await access.checkFile({ ...ws, path: '.env.local', create: true });
    expect(again.success && again.data.created).toBe(false);
  });

  it('creates other files with the default mode', async () => {
    const result = await access.checkFile({
      ...ws,
      path: path.join(project, 'config', 'local.toml'),
      create: true,
    });
    expect(result.success && result.data.created).toBe(true);
    if (process.platform !== 'win32') {
      expect((await stat(path.join(project, 'config', 'local.toml'))).mode & 0o777).not.toBe(0o600);
    }
  });

  it('never creates folders, or files outside the folders', async () => {
    expect(await refusal({ path: 'missing/.env.local', create: true })).toBe('create-failed');
    expect(await refusal({ path: path.join(outside, '.env'), create: true })).toBe('outside-roots');
    expect(await refusal({ path: 'elsewhere/.env', create: true })).toBe('outside-roots');
    await expect(stat(path.join(outside, '.env'))).rejects.toThrow();
    await expect(stat(path.join(worktree, 'missing'))).rejects.toThrow();
  });

  it('never writes through a dangling link', async () => {
    if (!fileLinks) return;
    const target = path.join(outside, 'planted.env');
    await symlink(target, path.join(worktree, '.env.dangling'), 'file');
    expect(await refusal({ path: '.env.dangling', create: true })).toBe('create-failed');
    await expect(stat(target)).rejects.toThrow();
  });

  it('checks a remote workspace by its path only, in the remote style', async () => {
    const remote = { projectId: 'p2', workspaceId: 'remote' };
    expect(await access.checkFile({ ...remote, path: '.env.local', create: true })).toEqual({
      success: true,
      data: { path: '/srv/worktrees/task/.env.local', name: '.env.local', created: false },
    });
    const inProject = await access.checkFile({ ...remote, path: '/srv/repo/config/app.toml' });
    expect(inProject.success).toBe(true);
    expect(await refusal({ path: '../../../etc/passwd' }, remote)).toBe('outside-roots');
    expect(await refusal({ path: '/srv/repo-other/x' }, remote)).toBe('outside-roots');
  });

  it('refuses a file with other hard links, which may live outside the folders', async () => {
    await link(path.join(outside, 'secret.txt'), path.join(worktree, 'hard.txt'));
    expect(await refusal({ path: 'hard.txt' })).toBe('outside-roots');
  });
});

describe('WorkspaceFileAccess.checkFile with folders recorded behind symlinks', () => {
  let linkedWorktree: string;
  let linkedProject: string;
  let linked: WorkspaceFileAccess;

  beforeAll(async () => {
    // As with /home -> /var/home: the registry records the linked spelling of both folders.
    linkedWorktree = path.join(root, 'linked-worktree');
    linkedProject = path.join(root, 'linked-project');
    await symlink(worktree, linkedWorktree, 'junction');
    await symlink(project, linkedProject, 'junction');
    linked = new WorkspaceFileAccess({
      resolve: async (workspaceId) =>
        workspaceId === 'ws1'
          ? { workspaceId, host: LOCAL_HOST_REF, path: linkedWorktree, projectId: 'p1' }
          : null,
      resolveProject: async (projectId) =>
        projectId === 'p1'
          ? { workspaceId: 'repo', host: LOCAL_HOST_REF, path: linkedProject, projectId }
          : null,
    });
  });

  it('returns the recorded spelling, however the path was written', async () => {
    const expected = path.join(linkedWorktree, 'src', 'index.ts');
    for (const requested of ['src/index.ts', expected, path.join(worktree, 'src', 'index.ts')]) {
      const result = await linked.checkFile({ ...ws, path: requested });
      expect(result.success && result.data.path).toBe(expected);
    }
    const inProject = await linked.checkFile({
      ...ws,
      path: path.join(project, 'config', 'app.toml'),
    });
    expect(inProject.success && inProject.data.path).toBe(
      path.join(linkedProject, 'config', 'app.toml')
    );
  });

  it('reports a created file in the recorded spelling', async () => {
    const result = await linked.checkFile({ ...ws, path: 'src/.env.test', create: true });
    expect(result).toEqual({
      success: true,
      data: {
        path: path.join(linkedWorktree, 'src', '.env.test'),
        name: '.env.test',
        created: true,
      },
    });
    expect(await readFile(path.join(worktree, 'src', '.env.test'), 'utf8')).toBe('');
  });

  it('still refuses a link that leads out of the folders', async () => {
    const result = await linked.checkFile({ ...ws, path: 'elsewhere/secret.txt' });
    expect(!result.success && result.error.code).toBe('outside-roots');
  });
});
