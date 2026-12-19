import { mkdir, mkdtemp, realpath, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { hostRef, LOCAL_HOST_REF } from '@emdash/core/primitives/host/api';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { WorkspaceIdentity } from '@core/features/workspaces/api/node/workspace-identity-service';
import { MAX_IMAGE_BYTES } from '../api/types';
import { isPathInside, MediaAccess } from './media-access';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64'
);

let root: string;
let project: string;
let worktree: string;
let outside: string;
let access: MediaAccess;
/** False where the OS refuses to create a file symlink (Windows without developer mode). */
let fileLinks = true;

const ws = { projectId: 'p1', workspaceId: 'ws1' };

beforeAll(async () => {
  root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'media-access-')));
  project = path.join(root, 'project');
  worktree = path.join(root, 'worktrees', 'task');
  outside = path.join(root, 'outside');
  await mkdir(path.join(project, 'assets'), { recursive: true });
  await mkdir(path.join(worktree, 'art'), { recursive: true });
  await mkdir(path.join(worktree, 'folder.png'), { recursive: true });
  await mkdir(outside, { recursive: true });
  await writeFile(path.join(project, 'assets', 'logo.png'), PNG);
  await writeFile(path.join(worktree, 'art', 'hero.PNG'), PNG);
  await writeFile(path.join(worktree, 'clip.mp4'), 'not really a video');
  await writeFile(path.join(worktree, 'notes.md'), '# notes');
  await writeFile(path.join(worktree, 'huge.png'), '');
  await truncate(path.join(worktree, 'huge.png'), MAX_IMAGE_BYTES + 1);
  await writeFile(path.join(outside, 'secret.png'), PNG);
  await writeFile(path.join(outside, 'secret.txt'), 'secret');
  // A folder link inside the worktree that leads out of it (a junction on Windows).
  await symlink(outside, path.join(worktree, 'elsewhere'), 'junction');
  try {
    await symlink(path.join(outside, 'secret.txt'), path.join(worktree, 'alias.png'), 'file');
  } catch {
    fileLinks = false;
  }

  const identities: Record<string, WorkspaceIdentity> = {
    ws1: { workspaceId: 'ws1', host: LOCAL_HOST_REF, path: worktree, projectId: 'p1' },
    remote: {
      workspaceId: 'remote',
      host: hostRef('remote', 'ssh-1'),
      path: '/srv/repo',
      projectId: 'p1',
    },
    gone: {
      workspaceId: 'gone',
      host: LOCAL_HOST_REF,
      path: path.join(root, 'deleted'),
      projectId: 'p3',
    },
  };
  access = new MediaAccess({
    resolve: async (workspaceId) => identities[workspaceId] ?? null,
    resolveProject: async (projectId) =>
      projectId === 'p1'
        ? { workspaceId: 'repo', host: LOCAL_HOST_REF, path: project, projectId: 'p1' }
        : null,
  });
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

async function refusal(
  file: string,
  kinds: readonly ('image' | 'video')[] = ['image', 'video'],
  ref: { projectId: string; workspaceId: string } = ws
): Promise<string> {
  const result = await access.locate(ref, file, kinds);
  return result.success ? 'allowed' : result.error.code;
}

describe('isPathInside', () => {
  it('accepts the root and what is under it, and refuses a sibling with the same prefix', () => {
    expect(isPathInside('/repo', '/repo')).toBe(true);
    expect(isPathInside('/repo', '/repo/a/b.png')).toBe(true);
    expect(isPathInside('/repo', '/repo-other/a.png')).toBe(false);
    expect(isPathInside('C:\\repo', '\\\\.\\C:\\repo\\a.png')).toBe(false);
  });
});

describe('MediaAccess.locate', () => {
  it("reads a relative path against the agent's workspace and stores it relative", async () => {
    const result = await access.locate(ws, 'art/hero.PNG', ['image']);
    expect(result.success && result.data).toEqual({
      path: path.join(worktree, 'art', 'hero.PNG'),
      stored: 'art/hero.PNG',
      kind: 'image',
      size: PNG.length,
    });
  });

  it('allows an absolute path in the project folder and stores it absolute', async () => {
    const file = path.join(project, 'assets', 'logo.png');
    const result = await access.locate(ws, file, ['image']);
    expect(result.success && result.data.stored).toBe(file);
  });

  it('refuses a file outside both folders, absolute or by climbing out', async () => {
    expect(await refusal(path.join(outside, 'secret.png'))).toBe('outside-roots');
    expect(await refusal('../../outside/secret.png')).toBe('outside-roots');
  });

  it('refuses a file reached through a link that leaves the folder', async () => {
    expect(await refusal('elsewhere/secret.png')).toBe('outside-roots');
  });

  it('refuses a media name that is a link to another kind of file', async () => {
    if (!fileLinks) return;
    expect(await refusal('alias.png')).toBe('outside-roots');
  });

  it('refuses a file of the wrong kind before looking for it', async () => {
    expect(await refusal('notes.md')).toBe('not-media');
    expect(await refusal('clip.mp4', ['image'])).toBe('not-media');
    expect(await refusal(path.join(outside, 'secret.txt'))).toBe('not-media');
    expect(await refusal('clip.mp4', ['video'])).toBe('allowed');
  });

  it('reports a missing file, a folder with a media name, and an over-size file', async () => {
    expect(await refusal('nowhere.png')).toBe('not-found');
    expect(await refusal('folder.png')).toBe('invalid-path');
    expect(await refusal('huge.png')).toBe('too-large');
  });

  it('refuses an empty path and one with a null byte', async () => {
    expect(await refusal('   ')).toBe('invalid-path');
    expect(await refusal('a.png\0.txt')).toBe('invalid-path');
  });

  it('refuses a workspace it does not know, one of another project, and a remote one', async () => {
    expect(await refusal('art/hero.PNG', ['image'], { projectId: 'p1', workspaceId: 'nope' })).toBe(
      'unknown-workspace'
    );
    expect(await refusal('art/hero.PNG', ['image'], { projectId: 'p2', workspaceId: 'ws1' })).toBe(
      'unknown-workspace'
    );
    expect(await refusal('art/hero.PNG', ['image'], { projectId: 'p3', workspaceId: 'gone' })).toBe(
      'unknown-workspace'
    );
    expect(
      await refusal('art/hero.PNG', ['image'], { projectId: 'p1', workspaceId: 'remote' })
    ).toBe('remote-workspace');
  });

  it('reads the Git Bash spelling of a Windows path', async () => {
    if (process.platform !== 'win32') return;
    const drive = worktree.slice(0, 1).toLowerCase();
    const spelled = `/${drive}${worktree.slice(2).replaceAll('\\', '/')}/art/hero.PNG`;
    const result = await access.locate(ws, spelled, ['image']);
    expect(result.success && result.data.path).toBe(path.join(worktree, 'art', 'hero.PNG'));
  });

  it('refuses a Windows device path instead of failing on it', async () => {
    if (process.platform !== 'win32') return;
    expect(await refusal(`\\\\.\\${path.join(worktree, 'art', 'hero.PNG')}`)).toBe('outside-roots');
  });
});

describe('MediaAccess callers and stored paths', () => {
  it('resolves a local caller with its real workspace folder', async () => {
    const caller = { conversationId: 'c1', projectId: 'p1', taskId: 't1', name: 'Agent' };
    const result = await access.localCaller({ ...caller, workspaceId: 'ws1' });
    expect(result.success && result.data.workspacePath).toBe(worktree);
    const none = await access.localCaller(caller);
    expect(!none.success && none.error.code).toBe('unknown-workspace');
    const remote = await access.localCaller({ ...caller, workspaceId: 'remote' });
    expect(!remote.success && remote.error.code).toBe('remote-workspace');
  });

  it('checks a stored path again on every read', async () => {
    const relative = await access.resolveStored(ws, 'art/hero.PNG');
    expect(relative.success && relative.data.kind).toBe('image');
    const video = await access.resolveStored(ws, 'clip.mp4');
    expect(video.success && video.data.kind).toBe('video');
    const kept = await access.resolveStored(ws, path.join(outside, 'secret.png'));
    expect(!kept.success && kept.error.code).toBe('outside-roots');
  });
});

describe('MediaAccess and 3D models', () => {
  const MODEL = 'models/scene.gltf';
  const part = async (uri: string, model = MODEL) => {
    const result = await access.locatePart(ws, model, uri);
    return result.success ? 'allowed' : result.error.code;
  };

  beforeAll(async () => {
    const models = path.join(worktree, 'models');
    await mkdir(path.join(models, 'tex'), { recursive: true });
    await mkdir(path.join(worktree, 'textures'), { recursive: true });
    await writeFile(path.join(models, 'scene.gltf'), '{"asset":{"version":"2.0"}}');
    await writeFile(path.join(models, 'scene.bin'), Buffer.alloc(36));
    await writeFile(path.join(models, 'tex', 'a b.png'), PNG);
    await writeFile(path.join(models, 'albedo.ktx2'), Buffer.alloc(16));
    await writeFile(path.join(worktree, 'textures', 'shared.png'), PNG);
    await writeFile(path.join(models, 'big.png'), '');
    await truncate(path.join(models, 'big.png'), 30 * 1024 * 1024);
    await writeFile(path.join(models, 'big.glb'), '');
    await truncate(path.join(models, 'big.glb'), MAX_IMAGE_BYTES + 1);
    await writeFile(path.join(outside, 'secret.bin'), 'secret');
    if (fileLinks) {
      await symlink(path.join(outside, 'secret.bin'), path.join(models, 'link.bin'), 'file');
    }
  });

  it('locates .glb and .gltf as models, above the image limit', async () => {
    const result = await access.locate(ws, MODEL, ['model']);
    expect(result.success && result.data).toMatchObject({ stored: MODEL, kind: 'model' });
    const big = await access.locate(ws, 'models/big.glb', ['image', 'video', 'model']);
    expect(big.success && big.data.kind).toBe('model');
    expect(await refusal(MODEL)).toBe('not-media');
  });

  it('says a 3D model is wanted when the name is of another kind', async () => {
    const result = await access.locate(ws, 'notes.md', ['image', 'video', 'model']);
    expect(!result.success && result.error.message).toBe(
      '"notes.md" is not an image (.png, .jpg, .jpeg, .webp, .gif), a video (.mp4, .webm, .mov) or a 3D model (.glb, .gltf).'
    );
  });

  it('serves review items, but never a model part, through resolveStored', async () => {
    const model = await access.resolveStored(ws, MODEL);
    expect(model.success && model.data.kind).toBe('model');
    const bin = await access.resolveStored(ws, 'models/scene.bin');
    expect(!bin.success && bin.error.code).toBe('not-media');
  });

  it('resolves a part beside the model, percent-decoded, and one up a folder', async () => {
    const bin = await access.locatePart(ws, MODEL, 'scene.bin');
    expect(bin.success && bin.data).toEqual({
      path: path.join(worktree, 'models', 'scene.bin'),
      stored: 'models/scene.bin',
      kind: 'model-part',
      size: 36,
    });
    const texture = await access.locatePart(ws, MODEL, 'tex/a%20b.png');
    expect(texture.success && texture.data.stored).toBe('models/tex/a b.png');
    expect(await part('albedo.ktx2')).toBe('allowed');
    expect(await part('../textures/shared.png')).toBe('allowed');
  });

  it('makes a part locator that checks every URI like locatePart', async () => {
    const locator = await access.partLocator(ws, MODEL);
    if (!locator.success) throw new Error(locator.error.message);
    const bin = await locator.data('scene.bin');
    expect(bin.success && bin.data.stored).toBe('models/scene.bin');
    const net = await locator.data('https://example.com/a.png');
    expect(!net.success && net.error.code).toBe('invalid-path');
    const climb = await locator.data('../../../outside/secret.bin');
    expect(!climb.success && climb.error.code).toBe('outside-roots');
    const notModel = await access.partLocator(ws, 'art/hero.PNG');
    expect(!notModel.success && notModel.error.code).toBe('not-media');
  });

  it('allows a texture above the image limit, up to the model limit', async () => {
    expect(await refusal('models/big.png', ['image'])).toBe('too-large');
    const big = await access.locatePart(ws, MODEL, 'big.png');
    expect(big.success && big.data).toMatchObject({ kind: 'image', size: 30 * 1024 * 1024 });
  });

  it('refuses URIs with a scheme, absolute paths, NUL bytes and bad encoding', async () => {
    for (const uri of [
      'http://example.com/scene.bin',
      'https://example.com/a.png',
      'file:///etc/scene.bin',
      'data:application/octet-stream;base64,AAAA',
      'C:\\x.bin',
      'C:x.bin',
      '/etc/scene.bin',
      '\\\\server\\share\\a.bin',
      '%2Fetc%2Fscene.bin',
      'C%3A%5Cx.bin',
      'http%3A%2F%2Fexample.com%2Fa.png',
      'scene.bin\0.png',
      'scene%00.bin',
      'a%ZZ.bin',
      '   ',
    ]) {
      expect([uri, await part(uri)]).toEqual([uri, 'invalid-path']);
    }
  });

  it('refuses a part that climbs out of the folders, plainly, encoded or through a link', async () => {
    expect(await part('../../../outside/secret.bin')).toBe('outside-roots');
    expect(await part('..%2F..%2F..%2Foutside%2Fsecret.bin')).toBe('outside-roots');
    expect(await part('../elsewhere/secret.bin')).toBe('outside-roots');
    if (fileLinks) expect(await part('link.bin')).toBe('outside-roots');
  });

  it('refuses parts of other kinds, missing parts, and a model that is not one', async () => {
    expect(await part('scene.gltf')).toBe('not-media');
    expect(await part('../notes.md')).toBe('not-media');
    expect(await part('clip.mp4')).toBe('not-media');
    expect(await part('missing.bin')).toBe('not-found');
    expect(await part('scene.bin', 'art/hero.PNG')).toBe('not-media');
    expect(await part('scene.bin', 'models/none.gltf')).toBe('not-found');
    expect(await part('secret.bin', path.join(outside, 'scene.gltf'))).toBe('outside-roots');
  });
});
