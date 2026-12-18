import { describe, expect, it, vi } from 'vitest';
import { MEDIA_GEN_INSTRUCTIONS } from '@core/features/media-gen/api/tools/definitions';
import { MEDIA_TOOL_NAME_LIST } from '@core/features/media-gen/api/tools/tool-names';

const runtime = vi.hoisted(() => ({
  current: null as null | {
    settings: { toolsEnabled: () => boolean; ready?: () => Promise<void> };
    tools: Record<
      string,
      (scope: unknown, args: unknown) => Promise<{ ok: boolean; text: string }>
    >;
  },
}));

vi.mock('electron', () => ({ BrowserWindow: class {}, session: {}, app: {} }));
vi.mock('@core/features/media-gen/node/media-gen-runtime', () => ({
  getMediaGenRuntime: () => runtime.current,
}));

const { frameExtractor } = await import('@core/features/media-gen/node/frame-extractor-seam');
const { mediaSessionTools } = await import('./media-tools');

const scope = {
  conversationId: 'c1',
  projectId: 'p1',
  taskId: 't1',
  workspaceId: 'w1',
  name: 'Nova',
};

describe('mediaSessionTools', () => {
  it('offers the seven media tools with the instructions once', () => {
    expect(mediaSessionTools.map((tool) => tool.definition.name)).toEqual(MEDIA_TOOL_NAME_LIST);
    expect(mediaSessionTools.filter((tool) => tool.instructions)).toHaveLength(1);
    expect(mediaSessionTools[0]?.instructions).toBe(MEDIA_GEN_INSTRUCTIONS);
  });

  it('seeds the frame extractor when the module loads', () => {
    expect(frameExtractor()).toBeDefined();
  });

  it('is off and answers "still starting" before the runtime exists', async () => {
    runtime.current = null;
    const tool = mediaSessionTools[0];
    expect(tool?.enabled?.()).toBe(false);
    await expect(tool?.call(scope, {})).resolves.toEqual({
      content: [{ type: 'text', text: 'Maestro is still starting; try again in a moment.' }],
      isError: true,
    });
  });

  it('follows the settings and forwards calls to the runtime handler', async () => {
    const handler = vi.fn(async () => ({ ok: false, text: 'No such job.' }));
    let enabled = true;
    runtime.current = {
      settings: { toolsEnabled: () => enabled, ready: async () => {} },
      tools: Object.fromEntries(MEDIA_TOOL_NAME_LIST.map((name) => [name, handler])),
    };
    const tool = mediaSessionTools.find((entry) => entry.definition.name === 'media_job');
    expect(tool?.enabled?.()).toBe(true);
    enabled = false;
    expect(tool?.enabled?.()).toBe(false);
    await expect(tool?.call(scope, { job_id: 'g-1' })).resolves.toEqual({
      content: [{ type: 'text', text: 'No such job.' }],
      isError: true,
    });
    expect(handler).toHaveBeenCalledWith(scope, { job_id: 'g-1' });
  });

  it("shares one readiness wait that follows the settings' first read", async () => {
    const readies = new Set(mediaSessionTools.map((tool) => tool.ready));
    expect(readies.size).toBe(1);
    const ready = mediaSessionTools[0]?.ready;

    runtime.current = null;
    await expect(ready?.()).resolves.toBeUndefined();

    let finish: () => void = () => {};
    const settingsReady = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        })
    );
    runtime.current = {
      settings: { toolsEnabled: () => true, ready: settingsReady },
      tools: {},
    };
    let settled = false;
    const waiting = ready?.().then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settingsReady).toHaveBeenCalledTimes(1);
    expect(settled).toBe(false);
    finish();
    await waiting;
    expect(settled).toBe(true);
  });
});
