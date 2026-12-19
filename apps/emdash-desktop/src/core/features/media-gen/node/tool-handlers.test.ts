import path from 'node:path';
import { err, ok } from '@emdash/shared';
import { describe, expect, it, vi } from 'vitest';
import type { ReviewAck } from '../api/contract';
import { MEDIA_TOOL_NAME_LIST, MEDIA_TOOL_NAMES } from '../api/tools/tool-names';
import {
  DEFAULT_MEDIA_SETTINGS,
  type FrameExtractionResult,
  type GenerationRecord,
  type MediaJob,
  type MediaModel,
  type ReviewRecord,
} from '../api/types';
import type {
  FrameExtractorPort,
  GenerationPort,
  LocalCaller,
  MediaAccessPort,
  MediaCaller,
  MediaSettingsPort,
  MediaStorePort,
} from './ports';
import {
  createMediaToolHandlers,
  MEDIA_TOOLS_DISABLED_MESSAGE,
  MODEL_LIST_TIMEOUT_MESSAGE,
} from './tool-handlers';

const WORKSPACE = path.resolve('/repo');
const caller: MediaCaller = {
  conversationId: 'c1',
  projectId: 'p1',
  taskId: 't1',
  workspaceId: 'w1',
  name: 'Claude',
};
const local: LocalCaller = { ...caller, workspaceId: 'w1', workspacePath: WORKSPACE };

function job(status: GenerationRecord['status'], kind: 'image' | 'video' = 'image'): MediaJob {
  return {
    record: {
      schemaVersion: 1,
      id: 'g-20261218-3fa9c1',
      kind,
      status,
      createdAt: 'x',
      conversationId: 'c1',
      taskId: 't1',
      projectId: 'p1',
      request: { prompt: 'p', model: 'm', n: 1, references: [] },
      outputs: [],
      costUsd: null,
    },
    folder: path.join(WORKSPACE, '.maestro', 'media', 'generations', 'g-20261218-3fa9c1'),
    outputs: status === 'completed' ? [{ index: 1, path: path.join(WORKSPACE, 'g-1.png') }] : [],
    failed: [],
    progress: status === 'running' ? 10 : null,
    statusDetail: null,
    estimatedCostUsd: null,
    frames: null,
    framesError: null,
  };
}

const frames: FrameExtractionResult = {
  engine: 'chromium',
  folder: path.join(WORKSPACE, 'frames'),
  durationSeconds: 8,
  width: 640,
  height: 360,
  frameCount: 32,
  effectiveFps: 4,
  timestamps: [0, 0.25],
  sheets: [{ path: 'sheet-1.jpg', firstFrame: 1, lastFrame: 16, columns: 4, rows: 4 }],
  frames: [],
  labels: true,
};

const model: MediaModel = {
  id: DEFAULT_MEDIA_SETTINGS.defaultImageModel,
  name: 'Gemini image',
  kind: 'image',
  priceNote: '$0.04 per image',
  aspectRatios: [],
  resolutions: [],
  durations: [],
  maxReferenceImages: 4,
  firstFrame: false,
  lastFrame: false,
  audio: false,
  seed: true,
};

const review: ReviewRecord = {
  schemaVersion: 1,
  id: 'r-20261218-ab12cd',
  title: 'Logo options',
  createdAt: 'x',
  conversationId: 'c1',
  taskId: 't1',
  projectId: 'p1',
  workspaceId: 'w1',
  agentName: 'Claude',
  round: 1,
  items: [{ id: '1', path: 'art/a.png', kind: 'image' }],
  status: 'pending',
};

function setup(options: { enabled?: boolean; now?: () => number } = {}) {
  const settings: MediaSettingsPort = {
    read: async () => DEFAULT_MEDIA_SETTINGS,
    update: async () => DEFAULT_MEDIA_SETTINGS,
    hasKey: async () => true,
    key: async () => null,
    setKey: async () => undefined,
    toolsEnabled: () => options.enabled ?? true,
    usageToday: async () => ({ day: 'x', usd: 0, images: 0, videos: 0 }),
    addUsage: async () => undefined,
  };
  const access: MediaAccessPort = {
    localCaller: async (from) => {
      if (!from.workspaceId) {
        return err({ code: 'unknown-workspace', message: 'This session has no workspace.' });
      }
      if (from.workspaceId === 'remote') {
        return err({ code: 'remote-workspace', message: 'Media tools need a local workspace.' });
      }
      return ok(local);
    },
    workspacePath: async () => ok(WORKSPACE),
    locate: vi.fn(async (_ref, file: string) =>
      file.endsWith('.mp4')
        ? ok({ path: path.join(WORKSPACE, file), stored: file, kind: 'video' as const, size: 1 })
        : err({ code: 'not-media' as const, message: 'That is not a video.' })
    ),
    resolveStored: async () => err({ code: 'not-found', message: 'x' }),
    locatePart: async () => err({ code: 'not-found', message: 'x' }),
    partLocator: async () => err({ code: 'not-found', message: 'x' }),
  };
  const generation: GenerationPort = {
    startImage: vi.fn(async () => ok(job('running'))),
    startVideo: vi.fn(async () => ok(job('running', 'video'))),
    job: vi.fn(async () => ok(job('completed'))),
    cancel: vi.fn(async () => ok(job('cancelled'))),
    listModels: vi.fn(async () =>
      ok([
        { ...model, id: 'other/model', name: 'Other' },
        { ...model, id: DEFAULT_MEDIA_SETTINGS.fallbackImageModel, name: 'Fallback' },
        model,
      ])
    ),
  };
  const store: MediaStorePort = {
    ensureMediaDir: async () => ok(path.join(WORKSPACE, '.maestro', 'media')),
    readGeneration: async () => null,
    generationForPath: async () => null,
    readReview: async () => null,
    writeReview: async () => ok(undefined),
    listReviews: async () => [],
    writeViewSnapshot: async () => ok('.maestro/media/views/r-20261218-000000/item-1-1.png'),
  };
  const extractor: FrameExtractorPort = {
    extract: vi.fn(async () => ok(frames)),
    engine: async () => 'chromium',
  };
  const reviews = {
    present: vi.fn(async () =>
      ok({ review, ack: { outcome: 'opened', message: 'Opened the review.' } as ReviewAck })
    ),
    feedback: vi.fn(async () => ok(review)),
  };
  const deps = {
    settings,
    access,
    generation,
    reviews,
    store,
    frames: () => extractor,
    randomHex: () => 'abcdef',
    ...(options.now ? { now: options.now } : {}),
  };
  const handlers = createMediaToolHandlers(deps);
  return { handlers, deps, generation, reviews, extractor, access };
}

const happyArgs: Record<string, Record<string, unknown>> = {
  [MEDIA_TOOL_NAMES.generateImage]: { prompt: 'a fox' },
  [MEDIA_TOOL_NAMES.generateVideo]: { prompt: 'a walk cycle' },
  [MEDIA_TOOL_NAMES.job]: { job_id: 'g-20261218-3fa9c1' },
  [MEDIA_TOOL_NAMES.listModels]: { kind: 'image' },
  [MEDIA_TOOL_NAMES.extractFrames]: { path: 'clip.mp4' },
  [MEDIA_TOOL_NAMES.presentReview]: { title: 'Logo options', items: [{ path: 'art/a.png' }] },
  [MEDIA_TOOL_NAMES.getFeedback]: { review_id: 'r-20261218-ab12cd' },
};

describe('media tool handlers', () => {
  it('has one handler per tool', () => {
    const { handlers } = setup();
    expect(Object.keys(handlers).sort()).toEqual([...MEDIA_TOOL_NAME_LIST].sort());
  });

  it.each(MEDIA_TOOL_NAME_LIST)('%s refuses when the tools are disabled', async (name) => {
    const { handlers } = setup({ enabled: false });
    expect(await handlers[name](caller, happyArgs[name] ?? {})).toEqual({
      ok: false,
      text: MEDIA_TOOLS_DISABLED_MESSAGE,
    });
  });

  it.each(MEDIA_TOOL_NAME_LIST.filter((name) => name !== MEDIA_TOOL_NAMES.listModels))(
    '%s refuses a session without a workspace and a remote workspace',
    async (name) => {
      const { handlers } = setup();
      const { workspaceId: _ignored, ...noWorkspace } = caller;
      expect(await handlers[name](noWorkspace, happyArgs[name] ?? {})).toEqual({
        ok: false,
        text: 'This session has no workspace.',
      });
      expect(
        await handlers[name]({ ...caller, workspaceId: 'remote' }, happyArgs[name] ?? {})
      ).toEqual({ ok: false, text: 'Media tools need a local workspace.' });
    }
  );

  it('returns argument errors as refusals', async () => {
    const { handlers, generation } = setup();
    const result = await handlers.media_generate_image(caller, {});
    expect(result.ok).toBe(false);
    expect(result.text).toContain('prompt');
    expect(generation.startImage).not.toHaveBeenCalled();
  });

  it('media_generate_image starts the job and waits for it', async () => {
    const { handlers, generation } = setup();
    const result = await handlers.media_generate_image(caller, { prompt: 'a fox', n: 2 });
    expect(generation.startImage).toHaveBeenCalledWith(local, {
      prompt: 'a fox',
      n: 2,
      referenceImages: [],
    });
    expect(generation.job).toHaveBeenCalledWith(local, 'g-20261218-3fa9c1', 45_000);
    expect(result.ok).toBe(true);
    expect(result.text).toContain('"status": "completed"');
  });

  it('media_generate_image with wait_seconds 0 returns the running job', async () => {
    const { handlers, generation } = setup();
    const result = await handlers.media_generate_image(caller, {
      prompt: 'a fox',
      wait_seconds: 0,
    });
    expect(generation.job).not.toHaveBeenCalled();
    expect(result.text).toContain('"status": "running"');
  });

  it('media_generate_video passes notify and waits 20 s by default', async () => {
    const { handlers, generation } = setup();
    vi.mocked(generation.job).mockResolvedValueOnce(ok(job('running', 'video')));
    const result = await handlers.media_generate_video(caller, { prompt: 'walk', notify: true });
    expect(vi.mocked(generation.startVideo).mock.calls[0]?.[1]).toMatchObject({
      prompt: 'walk',
      notify: true,
      generateAudio: false,
    });
    expect(generation.job).toHaveBeenCalledWith(local, 'g-20261218-3fa9c1', 20_000);
    expect(result.ok).toBe(true);
  });

  it('media_generate_* reports a refused start', async () => {
    const { handlers, generation } = setup();
    vi.mocked(generation.startImage).mockResolvedValueOnce(
      err({ code: 'over-budget', message: "Today's media budget is spent." })
    );
    expect(await handlers.media_generate_image(caller, { prompt: 'p' })).toEqual({
      ok: false,
      text: "Today's media budget is spent.",
    });
  });

  it('media_job while running gives the job_id and the next line', async () => {
    const { handlers, generation } = setup();
    vi.mocked(generation.job).mockResolvedValueOnce(ok(job('running', 'video')));
    const result = await handlers.media_job(caller, {
      job_id: 'g-20261218-3fa9c1',
      wait_seconds: 5,
    });
    expect(generation.job).toHaveBeenCalledWith(local, 'g-20261218-3fa9c1', 5_000);
    expect(result.ok).toBe(true);
    expect(result.text).toContain('"job_id": "g-20261218-3fa9c1"');
    expect(result.text).toContain('Call media_job with this job_id to wait for it.');
  });

  it('media_job cancels', async () => {
    const { handlers, generation } = setup();
    const result = await handlers.media_job(caller, {
      job_id: 'g-20261218-3fa9c1',
      cancel: true,
    });
    expect(generation.cancel).toHaveBeenCalledWith(local, 'g-20261218-3fa9c1');
    expect(result.text).toContain('was cancelled');
  });

  it('media_list_models lists without a workspace and marks the default', async () => {
    const { handlers } = setup();
    const { workspaceId: _ignored, ...noWorkspace } = caller;
    const result = await handlers.media_list_models(noWorkspace, { kind: 'image', limit: 2 });
    expect(result.ok).toBe(true);
    expect(DEFAULT_MEDIA_SETTINGS.defaultImageModel).toBe('google/gemini-nano-banana-3');
    expect(DEFAULT_MEDIA_SETTINGS.fallbackImageModel).toBe('openai/gpt-image-2.6-sunburst');
    const json = JSON.parse(result.text.slice(result.text.indexOf('\n') + 1)) as {
      default: string;
      fallback: string;
      models: { id: string; is_default?: boolean; is_fallback?: boolean }[];
    };
    expect(json.default).toBe('google/gemini-nano-banana-3');
    expect(json.fallback).toBe('openai/gpt-image-2.6-sunburst');
    expect(json.models).toMatchObject([
      { id: 'google/gemini-nano-banana-3', is_default: true },
      { id: 'openai/gpt-image-2.6-sunburst', is_fallback: true },
    ]);
    expect(result.text).toContain('(of 3;');
    expect(result.text).not.toContain('other/model');
  });

  it('media_list_models gives video the video default and no fallback', async () => {
    const { handlers, generation } = setup();
    vi.mocked(generation.listModels).mockResolvedValueOnce(
      ok([{ ...model, id: 'bytedance/seedance-2.5', kind: 'video' as const }])
    );
    const result = await handlers.media_list_models(caller, { kind: 'video' });
    expect(result.text).toContain('"default": "bytedance/seedance-2.5"');
    expect(result.text).not.toContain('"fallback"');
    expect(result.text).not.toContain('is_fallback');
  });

  it('media_extract_frames locates the video, makes a folder and extracts', async () => {
    const { handlers, extractor, access } = setup();
    const result = await handlers.media_extract_frames(caller, { path: 'clip.mp4', fps: 8 });
    expect(access.locate).toHaveBeenCalledWith({ projectId: 'p1', workspaceId: 'w1' }, 'clip.mp4', [
      'video',
    ]);
    const outDir = path.join(WORKSPACE, '.maestro', 'media', 'frames', 'clip-abcdef');
    const input = vi.mocked(extractor.extract).mock.calls[0]?.[0];
    expect(input).toMatchObject({ videoPath: path.join(WORKSPACE, 'clip.mp4'), outDir });
    expect(input?.options.fps).toBe(8);
    expect(input?.signal).toBeInstanceOf(AbortSignal);
    expect(result.ok).toBe(true);
    expect(result.text).toContain('"frame_count": 32');
  });

  it('media_extract_frames refuses a non-video and a missing extractor', async () => {
    const { handlers, deps } = setup();
    expect(await handlers.media_extract_frames(caller, { path: 'a.png' })).toEqual({
      ok: false,
      text: 'That is not a video.',
    });
    const bare = createMediaToolHandlers({ ...deps, frames: () => undefined });
    const result = await bare.media_extract_frames(caller, { path: 'clip.mp4' });
    expect(result.ok).toBe(false);
    expect(result.text).toContain('cannot extract frames');
  });

  it.each(['cancelled', 'timeout'] as const)(
    'media_extract_frames tells the agent to ask for less when extraction is %s',
    async (code) => {
      const { handlers, extractor } = setup();
      vi.mocked(extractor.extract).mockResolvedValueOnce(
        err({ code, message: 'The extraction was stopped.' })
      );
      const result = await handlers.media_extract_frames(caller, { path: 'clip.mp4' });
      expect(result).toEqual({
        ok: false,
        text: 'Extracting the frames took too long (The extraction was stopped). Try again with a lower max_frames, or a narrower start_seconds/end_seconds window.',
      });
    }
  );

  it('media_extract_frames gives up after 45 s', async () => {
    vi.useFakeTimers();
    try {
      const { handlers, extractor } = setup();
      vi.mocked(extractor.extract).mockImplementationOnce(
        (input) =>
          new Promise((resolve) => {
            input.signal?.addEventListener('abort', () =>
              resolve(err({ code: 'cancelled', message: 'Stopped' }))
            );
          })
      );
      const pending = handlers.media_extract_frames(caller, { path: 'clip.mp4' });
      await vi.advanceTimersByTimeAsync(44_999);
      expect(vi.mocked(extractor.extract).mock.calls[0]?.[0].signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      const result = await pending;
      expect(result.ok).toBe(false);
      expect(result.text).toContain('Try again with a lower max_frames');
    } finally {
      vi.useRealTimers();
    }
  });

  it('media_present_review presents and returns absolute item paths', async () => {
    const { handlers, reviews } = setup();
    const result = await handlers.media_present_review(caller, {
      title: 'Logo options',
      items: [{ path: 'art/a.png', label: 'A' }],
    });
    expect(reviews.present).toHaveBeenCalledWith(local, {
      title: 'Logo options',
      items: [{ path: 'art/a.png', label: 'A' }],
    });
    expect(result.ok).toBe(true);
    expect(result.text.startsWith('Opened the review.\n')).toBe(true);
    expect(result.text).toContain(JSON.stringify(path.join(WORKSPACE, 'art', 'a.png')));
  });

  it('media_present_review is an error result when no window showed the board', async () => {
    const { handlers, reviews } = setup();
    reviews.present.mockResolvedValueOnce(
      ok({ review, ack: { outcome: 'failed' as const, message: 'Saved, but not shown.' } })
    );
    const result = await handlers.media_present_review(
      caller,
      happyArgs.media_present_review ?? {}
    );
    expect(result.ok).toBe(false);
    expect(result.text).toContain('"review_id": "r-20261218-ab12cd"');
  });

  it('media_get_feedback waits as asked and says when feedback is pending', async () => {
    const { handlers, reviews } = setup();
    const result = await handlers.media_get_feedback(caller, {
      review_id: 'r-20261218-ab12cd',
      wait_seconds: 30,
    });
    expect(reviews.feedback).toHaveBeenCalledWith(local, 'r-20261218-ab12cd', 30_000);
    expect(result.ok).toBe(true);
    expect(result.text).toContain('has not sent feedback yet');
  });
});

describe('media tool call deadline', () => {
  function clock() {
    let ms = 1_000_000;
    return {
      now: () => ms,
      advance: (by: number) => {
        ms += by;
      },
    };
  }

  it('caps the wait after a slow start to the time left', async () => {
    const time = clock();
    const { handlers, generation } = setup({ now: time.now });
    vi.mocked(generation.startImage).mockImplementationOnce(async () => {
      time.advance(40_000);
      return ok(job('running'));
    });
    await handlers.media_generate_image(caller, { prompt: 'p' });
    expect(generation.job).toHaveBeenCalledWith(local, 'g-20261218-3fa9c1', 8_000);
  });

  it('returns the running job with its id when no time is left', async () => {
    const time = clock();
    const { handlers, generation } = setup({ now: time.now });
    vi.mocked(generation.startVideo).mockImplementationOnce(async () => {
      time.advance(50_000);
      return ok(job('running', 'video'));
    });
    const result = await handlers.media_generate_video(caller, { prompt: 'p', wait_seconds: 50 });
    expect(generation.job).not.toHaveBeenCalled();
    expect(result.ok).toBe(true);
    expect(result.text).toContain('"job_id": "g-20261218-3fa9c1"');
    expect(result.text).toContain('Call media_job with this job_id');
  });

  it('caps media_job and media_get_feedback waits at 48 s', async () => {
    const time = clock();
    const { handlers, generation, reviews } = setup({ now: time.now });
    await handlers.media_job(caller, { job_id: 'g-20261218-3fa9c1', wait_seconds: 50 });
    expect(generation.job).toHaveBeenCalledWith(local, 'g-20261218-3fa9c1', 48_000);
    await handlers.media_get_feedback(caller, {
      review_id: 'r-20261218-ab12cd',
      wait_seconds: 50,
    });
    expect(reviews.feedback).toHaveBeenCalledWith(local, 'r-20261218-ab12cd', 48_000);
  });

  it('gives up on a model list that does not answer in time', async () => {
    vi.useFakeTimers();
    try {
      const { handlers, generation } = setup({ now: () => 0 });
      vi.mocked(generation.listModels).mockImplementationOnce(() => new Promise(() => undefined));
      const pending = handlers.media_list_models(caller, { kind: 'image' });
      await vi.advanceTimersByTimeAsync(48_000);
      expect(await pending).toEqual({ ok: false, text: MODEL_LIST_TIMEOUT_MESSAGE });
    } finally {
      vi.useRealTimers();
    }
  });
});
