import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { LOCAL_HOST_REF } from '@emdash/core/primitives/host/api';
import type { Secret } from '@emdash/shared';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { WorkspaceIdentity } from '@core/features/workspaces/api/node/workspace-identity-service';
import type { ChorusHostServices } from '@core/primitives/chorus-host/api/host-services';
import type { SecretStore } from '@core/primitives/secrets/api/secret-store';
import { getMediaGenRuntime, resetMediaGenRuntimeForTests } from './media-gen-runtime';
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
});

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
});
