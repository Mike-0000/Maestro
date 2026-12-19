import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { LOCAL_HOST_REF } from '@emdash/core/primitives/host/api';
import type { Secret } from '@emdash/shared';
import type { WireFile } from '@emdash/wire/rpc';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { WorkspaceIdentity } from '@core/features/workspaces/api/node/workspace-identity-service';
import type { ChorusHostServices } from '@core/primitives/chorus-host/api/host-services';
import type { SecretStore } from '@core/primitives/secrets/api/secret-store';
import type { ReviewRecord } from '../api/types';
import { getMediaGenRuntime, resetMediaGenRuntimeForTests } from './media-gen-runtime';
import { MediaStore } from './media-store';
import { createMediaGenWireController } from './wire-controller';

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');

let root: string;
let worktree: string;
let outside: string;
let dataDir: string;

beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'media-gen-controller-'));
  worktree = path.join(root, 'worktree');
  outside = path.join(root, 'outside');
  dataDir = path.join(root, 'data');
  await mkdir(path.join(worktree, 'art'), { recursive: true });
  await mkdir(outside, { recursive: true });
  await mkdir(dataDir, { recursive: true });
  await writeFile(path.join(worktree, 'art', 'logo.png'), PNG);
  await writeFile(path.join(outside, 'secret.png'), PNG);
  await mkdir(path.join(worktree, 'models'), { recursive: true });
  await writeFile(path.join(worktree, 'models', 'scene.gltf'), '{"asset":{"version":"2.0"}}');
  await writeFile(path.join(worktree, 'models', 'scene.bin'), Buffer.alloc(12));
});

function wireFile(data: Uint8Array): WireFile {
  return {
    name: 'view.png',
    mimeType: 'image/png',
    size: data.byteLength,
    stream: async function* () {
      yield data;
    },
    bytes: async () => data,
    file: async () => ({
      name: 'view.png',
      mimeType: 'image/png',
      size: data.byteLength,
      stream: async function* () {
        yield data;
      },
    }),
    cancel: () => {},
  };
}

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

afterEach(() => resetMediaGenRuntimeForTests());

function memorySecrets(): SecretStore {
  const values = new Map<string, Secret<string>>();
  return {
    getSecret: async (key) => values.get(key) ?? null,
    setSecret: async (key, value) => {
      values.set(key, value);
    },
    deleteSecret: async (key) => {
      values.delete(key);
    },
  };
}

function controller() {
  const identities: Record<string, WorkspaceIdentity> = {
    ws1: { workspaceId: 'ws1', host: LOCAL_HOST_REF, path: worktree, projectId: 'p1' },
  };
  return createMediaGenWireController({
    host: { secrets: memorySecrets(), dataDir } as unknown as ChorusHostServices,
    workspaceIdentity: {
      resolve: async (workspaceId) => identities[workspaceId] ?? null,
      resolveProject: async () => null,
    },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never,
  });
}

const ref = { projectId: 'p1', workspaceId: 'ws1' };

describe('createMediaGenWireController', () => {
  it('builds the shared runtime once', () => {
    controller();
    const first = getMediaGenRuntime();
    expect(first).not.toBeNull();
    controller();
    expect(getMediaGenRuntime()).toBe(first);
  });

  it('reads a media file inside the workspace', async () => {
    const result = (await controller().call('readAsset', { ...ref, path: 'art/logo.png' })) as {
      success: boolean;
      data: { meta: { name: string; mimeType: string; size: number } };
    };
    expect(result.success).toBe(true);
    expect(result.data.meta).toMatchObject({
      name: 'logo.png',
      mimeType: 'image/png',
      size: PNG.length,
    });
  });

  it('refuses a path outside the workspace and the project', async () => {
    const wire = controller();
    await expect(
      wire.call('readAsset', { ...ref, path: path.join(outside, 'secret.png') })
    ).resolves.toMatchObject({ success: false, error: { code: 'outside-roots' } });
    await expect(
      wire.call('readAsset', { ...ref, path: '../outside/secret.png' })
    ).resolves.toMatchObject({ success: false, error: { code: 'outside-roots' } });
    await expect(
      wire.call('readAsset', { projectId: 'p1', workspaceId: 'other', path: 'art/logo.png' })
    ).resolves.toMatchObject({ success: false, error: { code: 'unknown-workspace' } });
  });

  it('reports status without a key and answers late acknowledgements', async () => {
    const wire = controller();
    await expect(wire.call('getStatus', undefined)).resolves.toMatchObject({
      hasKey: false,
      overBudget: false,
      frameEngine: 'none',
    });
    await expect(
      wire.call('acknowledgeReviewRequest', {
        id: 'rq-missing',
        ack: { outcome: 'opened', message: 'Opened.' },
      })
    ).resolves.toEqual({ delivered: false });
    await expect(
      wire.call('reportAgentNotice', { id: 'n-missing', delivered: true })
    ).resolves.toEqual({ recorded: false });
  });

  it('serves a part a model refers to, but not through readAsset', async () => {
    const wire = controller();
    const part = (await wire.call('readModelPart', {
      ...ref,
      model: 'models/scene.gltf',
      uri: 'scene.bin',
    })) as { success: boolean; data: { meta: { name: string; mimeType: string; size: number } } };
    expect(part.success).toBe(true);
    expect(part.data.meta).toEqual({
      name: 'scene.bin',
      mimeType: 'application/octet-stream',
      size: 12,
    });
    await expect(
      wire.call('readAsset', { ...ref, path: 'models/scene.bin' })
    ).resolves.toMatchObject({ success: false, error: { code: 'not-media' } });
    await expect(
      wire.call('readModelPart', { ...ref, model: 'models/scene.gltf', uri: 'http://x.test/a.bin' })
    ).resolves.toMatchObject({ success: false, error: { code: 'invalid-path' } });
    await expect(
      wire.call('readModelPart', {
        ...ref,
        model: 'models/scene.gltf',
        uri: '../../outside/secret.png',
      })
    ).resolves.toMatchObject({ success: false, error: { code: 'outside-roots' } });
  });

  it('saves a pinned view snapshot of a pending review', async () => {
    const reviewId = 'r-20261218-abcdef';
    const review: ReviewRecord = {
      schemaVersion: 1,
      id: reviewId,
      title: 'Chair',
      createdAt: '2026-12-18T10:00:00.000Z',
      conversationId: 'c1',
      taskId: 't1',
      projectId: 'p1',
      workspaceId: 'ws1',
      agentName: 'Claude',
      round: 1,
      items: [{ id: '1', path: 'models/scene.gltf', kind: 'model' }],
      status: 'pending',
    };
    const written = await new MediaStore().writeReview(worktree, review);
    expect(written.success).toBe(true);
    const wire = controller();
    await expect(
      wire.call(
        'saveViewSnapshot',
        { ...ref, reviewId, itemId: '1' },
        { uploadFile: wireFile(PNG) }
      )
    ).resolves.toEqual({
      success: true,
      data: { snapshot: `.maestro/media/views/${reviewId}/item-1-1.png` },
    });
    await expect(
      wire.call(
        'saveViewSnapshot',
        { ...ref, reviewId, itemId: '1' },
        { uploadFile: wireFile(new Uint8Array([1, 2, 3])) }
      )
    ).resolves.toMatchObject({ success: false, error: { code: 'invalid-request' } });
  });
});
