import { mkdir, mkdtemp, realpath, rm, truncate, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { LOCAL_HOST_REF } from '@emdash/core/primitives/host/api';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { MAX_GLTF_INSPECT_BYTES, MAX_MODEL_TOTAL_BYTES } from '../api/types';
import { MediaAccess } from './media-access';
import { inspectModel } from './model-inspect';
import type { LocatePart } from './ports';

/** A GLB with `json` as its JSON chunk. */
function glbOf(json: unknown): Uint8Array {
  const encoded = new TextEncoder().encode(JSON.stringify(json));
  const jsonLength = Math.ceil(encoded.byteLength / 4) * 4;
  const bytes = new Uint8Array(20 + jsonLength);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, 0x46546c67, true);
  view.setUint32(4, 2, true);
  view.setUint32(8, bytes.byteLength, true);
  view.setUint32(12, jsonLength, true);
  view.setUint32(16, 0x4e4f534a, true);
  bytes.fill(0x20, 20);
  bytes.set(encoded, 20);
  return bytes;
}

const triangle = {
  asset: { version: '2.0' },
  accessors: [{ count: 3 }],
  meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
  materials: [{}],
  animations: [{ name: 'Spin' }],
};

let root: string;
let worktree: string;
let access: MediaAccess;
const ws = { projectId: 'p1', workspaceId: 'ws1' };

beforeAll(async () => {
  root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'model-inspect-')));
  worktree = path.join(root, 'project', 'task');
  await mkdir(path.join(worktree, 'm', 'tex'), { recursive: true });
  await writeFile(path.join(root, 'outside.bin'), 'x');
  await writeFile(path.join(worktree, 'm', 'scene.bin'), Buffer.alloc(36));
  await writeFile(path.join(worktree, 'm', 'tex', 'base.png'), 'png');
  access = new MediaAccess({
    resolve: async (workspaceId) =>
      workspaceId === 'ws1'
        ? { workspaceId, host: LOCAL_HOST_REF, path: worktree, projectId: 'p1' }
        : null,
    resolveProject: async () => null,
  });
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function write(name: string, content: string | Uint8Array): Promise<void> {
  await writeFile(path.join(worktree, 'm', name), content);
}

async function inspect(name: string) {
  const stored = `m/${name}`;
  const located = await access.locate(ws, stored, ['model']);
  if (!located.success) throw new Error(located.error.message);
  const locator = await access.partLocator(ws, stored);
  if (!locator.success) throw new Error(locator.error.message);
  return inspectModel(located.data, locator.data);
}

function gltfWith(uris: { buffers?: string[]; images?: string[] }, extra: object = {}): string {
  return JSON.stringify({
    ...triangle,
    buffers: (uris.buffers ?? []).map((uri) => ({ uri, byteLength: 36 })),
    images: (uris.images ?? []).map((uri) => ({ uri })),
    ...extra,
  });
}

describe('inspectModel', () => {
  it('describes a valid GLB', async () => {
    await write('ok.glb', glbOf(triangle));
    const result = await inspect('ok.glb');
    expect(result.success && result.data).toEqual({
      modelInfo: {
        format: 'glb',
        triangles: 1,
        vertices: 3,
        meshes: 1,
        materials: 1,
        textures: 0,
        animations: ['Spin'],
        variants: [],
        extensionsUsed: [],
        totalBytes: glbOf(triangle).byteLength,
      },
    });
  });

  it('describes a .gltf whose parts are all beside it', async () => {
    await write('ok.gltf', gltfWith({ buffers: ['scene.bin'], images: ['tex/base.png'] }));
    const result = await inspect('ok.gltf');
    expect(result.success && result.data.modelInfo?.format).toBe('gltf');
  });

  it('counts each distinct part once in the total size', async () => {
    const json = gltfWith({
      buffers: ['scene.bin', './scene.bin'],
      images: ['tex/base.png', 'tex/b%61se.png', 'tex/base.png'],
    });
    await write('total.gltf', json);
    const result = await inspect('total.gltf');
    // The .gltf itself, the 36-byte buffer and the 3-byte texture.
    expect(result.success && result.data.modelInfo?.totalBytes).toBe(
      new TextEncoder().encode(json).byteLength + 36 + 3
    );
  });

  it('refuses a model whose parts are over the total limit together', async () => {
    await write('ok.gltf', gltfWith({ buffers: ['scene.bin'], images: ['tex/base.png'] }));
    const located = await access.locate(ws, 'm/ok.gltf', ['model']);
    if (!located.success) throw new Error(located.error.message);
    const half = Math.floor(MAX_MODEL_TOTAL_BYTES / 2);
    const locatePart = vi.fn<LocatePart>(async (uri) => ({
      success: true,
      data: { path: path.join(worktree, 'm', uri), stored: uri, kind: 'model-part', size: half },
    }));
    const result = await inspectModel(located.data, locatePart);
    expect(!result.success && result.error.code).toBe('invalid-model');
    expect(!result.success && result.error.message).toContain('in total');
    expect(locatePart).toHaveBeenCalledTimes(2);
  });

  it('refuses a model that refers to more than 4096 files, or has absurd counts', async () => {
    const images = Array.from({ length: 4097 }, (_, index) => `t/${index}.png`);
    await write('many.gltf', gltfWith({ images }));
    const many = await inspect('many.gltf');
    expect(!many.success && many.error.code).toBe('invalid-model');
    expect(!many.success && many.error.message).toContain('more than 4096 files');

    await write('absurd.gltf', gltfWith({}, { accessors: [{ count: 1e300 }] }));
    const absurd = await inspect('absurd.gltf');
    expect(!absurd.success && absurd.error.code).toBe('invalid-model');
  });

  it('refuses a GLB with bad magic, a short one and a truncated one', async () => {
    const bad = glbOf(triangle);
    bad[0] = 0x78;
    await write('bad.glb', bad);
    const badResult = await inspect('bad.glb');
    expect(!badResult.success && badResult.error.code).toBe('invalid-model');
    expect(!badResult.success && badResult.error.message).toContain('bad.glb');

    await write('short.glb', 'glTF');
    expect(await inspect('short.glb')).toMatchObject({ error: { code: 'invalid-model' } });

    await write('cut.glb', glbOf(triangle).subarray(0, 30));
    expect(await inspect('cut.glb')).toMatchObject({ error: { code: 'invalid-model' } });
  });

  it('refuses a model that is not glTF 2.0, or is not JSON', async () => {
    await write('v1.gltf', JSON.stringify({ asset: { version: '1.0' } }));
    expect(await inspect('v1.gltf')).toMatchObject({ error: { code: 'invalid-model' } });
    await write('junk.gltf', '{ not json');
    expect(await inspect('junk.gltf')).toMatchObject({ error: { code: 'invalid-model' } });
  });

  it('refuses a required extension the viewer cannot show', async () => {
    await write(
      'specgloss.glb',
      glbOf({ ...triangle, extensionsRequired: ['KHR_materials_pbrSpecularGlossiness'] })
    );
    const result = await inspect('specgloss.glb');
    expect(!result.success && result.error).toMatchObject({ code: 'invalid-model' });
    expect(!result.success && result.error.message).toContain(
      'KHR_materials_pbrSpecularGlossiness'
    );
  });

  it('refuses a missing texture and names the URI', async () => {
    await write('missing.gltf', gltfWith({ buffers: ['scene.bin'], images: ['tex/gone.png'] }));
    const result = await inspect('missing.gltf');
    expect(!result.success && result.error.code).toBe('not-found');
    expect(!result.success && result.error.message).toMatch(
      /^tex\/gone\.png, which this model refers to: There is no file at /u
    );
  });

  it('refuses network, absolute and escaping references', async () => {
    await write('net.gltf', gltfWith({ images: ['http://example.com/a.png'] }));
    expect(await inspect('net.gltf')).toMatchObject({ error: { code: 'invalid-path' } });
    await write('abs.gltf', gltfWith({ buffers: ['C:\\x.bin'] }));
    expect(await inspect('abs.gltf')).toMatchObject({ error: { code: 'invalid-path' } });
    await write('climb.gltf', gltfWith({ buffers: ['../../../outside.bin'] }));
    expect(await inspect('climb.gltf')).toMatchObject({ error: { code: 'outside-roots' } });
  });

  it('checks the URIs inside a GLB too', async () => {
    await write('ext.glb', glbOf({ ...triangle, images: [{ uri: 'tex/none.png' }] }));
    expect(await inspect('ext.glb')).toMatchObject({ error: { code: 'not-found' } });
  });

  it('skips parsing a .gltf above the inspection limit', async () => {
    await write('huge.gltf', '');
    await truncate(path.join(worktree, 'm', 'huge.gltf'), 40 * 1024 * 1024);
    const parse = vi.spyOn(JSON, 'parse');
    const result = await inspect('huge.gltf');
    expect(result).toEqual({ success: true, data: {} });
    expect(parse).not.toHaveBeenCalled();
  });

  it('skips parsing a GLB whose JSON chunk is above the inspection limit', async () => {
    const jsonBytes = MAX_GLTF_INSPECT_BYTES + 4;
    const header = new Uint8Array(20);
    const view = new DataView(header.buffer);
    view.setUint32(0, 0x46546c67, true);
    view.setUint32(4, 2, true);
    view.setUint32(8, 20 + jsonBytes, true);
    view.setUint32(12, jsonBytes, true);
    view.setUint32(16, 0x4e4f534a, true);
    await write('bigjson.glb', header);
    await truncate(path.join(worktree, 'm', 'bigjson.glb'), 20 + jsonBytes);
    const parse = vi.spyOn(JSON, 'parse');
    const result = await inspect('bigjson.glb');
    expect(result).toEqual({ success: true, data: {} });
    expect(parse).not.toHaveBeenCalled();
  });
});
