import { mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { LOCAL_HOST_REF } from '@emdash/core/primitives/host/api';
import { err, ok, secret } from '@emdash/shared';
import type { Logger } from '@emdash/shared/logger';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_FRAME_OPTIONS,
  DEFAULT_MEDIA_SETTINGS,
  type FrameExtractionResult,
  type GenerationRecord,
  type MediaJob,
  type MediaSettings,
  type MediaUsage,
} from '../api/types';
import { GenerationService } from './generation-service';
import { MediaAccess } from './media-access';
import { MediaStore } from './media-store';
import { OpenRouterMediaClient } from './openrouter/media-client';
import type { FrameExtractorPort, LocalCaller, MediaSettingsPort, NoticePort } from './ports';

const KEY_VALUE = 'sk-or-v1-generation-test-key-42';
const BASE = 'https://openrouter.ai/api/v1';
const NOW = new Date('2026-12-18T10:00:00.000Z');
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64'
);
const MP4 = Buffer.from('\0\0\0\x18ftypisom-fake-video-bytes', 'latin1');
const POLLING = 'https://eu.openrouter.ai/api/v1/videos/job-1';
const CONTENT = `${POLLING}/content?index=0`;

const VIDEO_CATALOG = {
  data: [
    {
      id: 'google/veo-3.1',
      name: 'Google: Veo 3.1',
      supported_durations: [4, 6, 8],
      supported_resolutions: ['720p', '1080p'],
      supported_aspect_ratios: ['16:9'],
      supported_frame_images: ['first_frame', 'last_frame'],
      generate_audio: true,
      seed: true,
      pricing_skus: {
        duration_seconds_with_audio: '0.40',
        duration_seconds_without_audio: '0.20',
      },
    },
    {
      id: 'test/silent',
      name: 'Silent',
      supported_durations: [2, 4],
      generate_audio: false,
      seed: false,
      pricing_skus: { duration_seconds: '0.01' },
    },
  ],
};

const DEFAULT_IMAGE = DEFAULT_MEDIA_SETTINGS.defaultImageModel;
const FALLBACK_IMAGE = DEFAULT_MEDIA_SETTINGS.fallbackImageModel;
const IMAGE_CATALOG = {
  data: [
    { id: DEFAULT_IMAGE, name: 'Default', supported_parameters: {} },
    { id: FALLBACK_IMAGE, name: 'Fallback', supported_parameters: {} },
  ],
};

type Seen = { url: string; method: string; headers: Record<string, string>; body: unknown };
type Handler = (seen: Seen, init: RequestInit) => Response | Promise<Response>;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function imageResponse(cost = 0.04): Response {
  return json({
    created: 1,
    data: [{ b64_json: PNG.toString('base64'), media_type: 'image/png' }],
    usage: { cost },
  });
}

function fakeSettings(overrides: Partial<MediaSettings> = {}, key: string | null = KEY_VALUE) {
  let settings: MediaSettings = { ...DEFAULT_MEDIA_SETTINGS, ...overrides };
  let usage: MediaUsage = { day: '2026-12-18', usd: 0, images: 0, videos: 0 };
  const port: MediaSettingsPort & {
    setUsage(next: Partial<MediaUsage>): void;
    usage(): MediaUsage;
  } = {
    read: async () => settings,
    update: async (patch) => (settings = { ...settings, ...patch }),
    hasKey: async () => key !== null,
    key: async () => (key === null ? null : secret(key, 'openrouter')),
    setKey: async (value) => {
      key = value;
    },
    toolsEnabled: () => settings.enabled && key !== null,
    usageToday: async () => usage,
    addUsage: async (delta) => {
      usage = {
        ...usage,
        usd: usage.usd + delta.usd,
        images: usage.images + (delta.images ?? 0),
        videos: usage.videos + (delta.videos ?? 0),
      };
    },
    setUsage: (next) => {
      usage = { ...usage, ...next };
    },
    usage: () => usage,
  };
  return port;
}

function spyLogger() {
  const lines: unknown[][] = [];
  const logger: Logger = {
    level: 'debug',
    debug: (...args) => void lines.push(args),
    info: (...args) => void lines.push(args),
    warn: (...args) => void lines.push(args),
    error: (...args) => void lines.push(args),
    child: () => logger,
  };
  return { logger, lines };
}

let workspace: string;
let caller: LocalCaller;
let access: MediaAccess;

beforeEach(async () => {
  workspace = await realpath(await mkdtemp(path.join(os.tmpdir(), 'media-gen-')));
  await writeFile(path.join(workspace, 'ref.png'), PNG);
  await writeFile(path.join(workspace, 'notes.md'), '# not an image');
  caller = {
    conversationId: 'c1',
    projectId: 'p1',
    taskId: 't1',
    workspaceId: 'ws1',
    name: 'Agent',
    workspacePath: workspace,
  };
  access = new MediaAccess({
    resolve: async (id) =>
      id === 'ws1'
        ? { workspaceId: 'ws1', host: LOCAL_HOST_REF, path: workspace, projectId: 'p1' }
        : null,
    resolveProject: async () => null,
  });
});

afterEach(async () => {
  vi.useRealTimers();
  await rm(workspace, { recursive: true, force: true });
});

function setup(
  handler: Handler,
  options: {
    settings?: ReturnType<typeof fakeSettings>;
    frames?: FrameExtractorPort;
    notices?: NoticePort;
    imageCatalog?: unknown;
    /** `pricing` by model id for `GET /models?output_modalities=image`. */
    imagePrices?: Record<string, unknown>;
    now?: () => Date;
    /** While true, every catalog request fails with a 500. */
    catalogDown?: () => boolean;
  } = {}
) {
  const calls: Seen[] = [];
  const fetchImpl = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const headers = Object.fromEntries(
      Object.entries((init.headers ?? {}) as Record<string, string>).map(([k, v]) => [
        k.toLowerCase(),
        v,
      ])
    );
    const seen: Seen = {
      url: String(input),
      method: init.method ?? 'GET',
      headers,
      body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
    };
    calls.push(seen);
    const isCatalog =
      seen.url === `${BASE}/videos/models` ||
      seen.url === `${BASE}/images/models` ||
      seen.url.startsWith(`${BASE}/models?`);
    if (isCatalog && options.catalogDown?.()) return json({ error: { message: 'down' } }, 500);
    if (seen.url === `${BASE}/videos/models`) return json(VIDEO_CATALOG);
    if (seen.url === `${BASE}/images/models`) return json(options.imageCatalog ?? IMAGE_CATALOG);
    if (seen.url.startsWith(`${BASE}/models?`)) {
      return json({
        data: Object.entries(options.imagePrices ?? {}).map(([id, pricing]) => ({ id, pricing })),
      });
    }
    return handler(seen, init);
  }) as typeof fetch;
  const settings = options.settings ?? fakeSettings();
  const { logger, lines } = spyLogger();
  let hex = 0;
  const formatJobNotice = vi.fn(
    (job: MediaJob) => `[Maestro media job ${job.record.id}] ${job.record.status}`
  );
  const service = new GenerationService({
    client: new OpenRouterMediaClient({ fetch: fetchImpl, baseUrl: BASE, sleep: async () => {} }),
    settings,
    access,
    store: new MediaStore(),
    frames: () => options.frames,
    notices: () => options.notices,
    formatJobNotice,
    logger,
    now: options.now ?? (() => NOW),
    sleep: async () => {},
    randomHex: () => (hex++).toString(16).padStart(6, 'a'),
  });
  return { service, calls, settings, lines, formatJobNotice };
}

async function recordOf(id: string): Promise<GenerationRecord> {
  const file = path.join(workspace, '.maestro', 'media', 'generations', id, 'generation.json');
  return JSON.parse(await readFile(file, 'utf8')) as GenerationRecord;
}

function framesResult(): FrameExtractionResult {
  return {
    engine: 'chromium',
    folder: path.join(workspace, '.maestro', 'media', 'frames', 'x'),
    durationSeconds: 4,
    width: 1280,
    height: 720,
    frameCount: 16,
    effectiveFps: 4,
    timestamps: [],
    sheets: [],
    frames: [],
    labels: true,
  };
}

const IMAGE = { prompt: 'a red panda', n: 1, referenceImages: [] as string[] };
const VIDEO = {
  prompt: 'a red panda waving',
  model: 'google/veo-3.1',
  durationSeconds: 4,
  referenceImages: [] as string[],
  generateAudio: true,
  notify: false,
};

describe('images', () => {
  it('fans out one request per image with seeds, writes files and sums the cost', async () => {
    let count = 0;
    const { service, calls, settings } = setup(
      () => {
        count += 1;
        return count === 2
          ? json({ error: { code: 502, message: 'Provider returned error' } }, 502)
          : imageResponse(0.04);
      },
      { settings: fakeSettings({ fallbackImageModel: '' }) }
    );
    const started = await service.startImage(caller, {
      ...IMAGE,
      n: 3,
      seed: 7,
      aspectRatio: '16:9',
      referenceImages: ['ref.png'],
    });
    if (!started.success) throw new Error(started.error.message);
    expect(started.data.record.status).toBe('running');
    const id = started.data.record.id;
    expect(id).toMatch(/^g-20261218-[0-9a-f]{6}$/u);

    const done = await service.job(caller, id, 30_000);
    if (!done.success) throw new Error(done.error.message);
    const posts = calls.filter((call) => call.url === `${BASE}/images`);
    expect(posts).toHaveLength(3);
    for (const post of posts) {
      expect(post.body).toMatchObject({
        model: DEFAULT_IMAGE,
        prompt: 'a red panda',
        n: 1,
        aspect_ratio: '16:9',
        input_references: [
          {
            type: 'image_url',
            image_url: { url: `data:image/png;base64,${PNG.toString('base64')}` },
          },
        ],
      });
    }
    expect(posts.map((post) => (post.body as { seed: number }).seed).sort((a, b) => a - b)).toEqual(
      [7, 8, 9]
    );

    const record = await recordOf(id);
    expect(record.status).toBe('completed');
    expect(record.costUsd).toBeCloseTo(0.08);
    expect(record.request.references).toEqual(['ref.png']);
    expect(record.outputs.filter((output) => output.status === 'ok')).toHaveLength(2);
    expect(record.outputs.filter((output) => output.status === 'failed')).toHaveLength(1);
    expect(done.data.failed[0]?.error).toContain('Provider returned error');
    for (const output of done.data.outputs) {
      expect(path.basename(output.path)).toBe(`${id}-${output.index}.png`);
      expect((await stat(output.path)).size).toBe(PNG.length);
    }
    expect(done.data.folder).toBe(path.join(workspace, '.maestro', 'media', 'generations', id));
    expect(settings.usage()).toMatchObject({ images: 2 });
    expect(settings.usage().usd).toBeCloseTo(0.08);
    expect(await readFile(path.join(workspace, '.maestro', 'media', '.gitignore'), 'utf8')).toBe(
      '*\n'
    );
  });

  it('fails the job only when every image failed', async () => {
    const { service } = setup(() => json({ error: { message: 'Provider returned error' } }, 502), {
      settings: fakeSettings({ fallbackImageModel: '' }),
    });
    const started = await service.startImage(caller, { ...IMAGE, n: 2 });
    if (!started.success) throw new Error(started.error.message);
    const done = await service.job(caller, started.data.record.id, 30_000);
    expect(done.success && done.data.record.status).toBe('failed');
    expect(done.success && done.data.record.error).toContain('Provider returned error');
    expect(done.success && done.data.record.costUsd).toBeNull();
  });

  it('checks the request, the model and the key before spending', async () => {
    const { service, calls } = setup(() => imageResponse());
    const tooMany = await service.startImage(caller, { ...IMAGE, n: 5 });
    expect(!tooMany.success && tooMany.error.code).toBe('invalid-request');
    const empty = await service.startImage(caller, { ...IMAGE, prompt: '  ' });
    expect(!empty.success && empty.error.code).toBe('invalid-request');
    const svg = await service.startImage(caller, { ...IMAGE, outputFormat: 'svg' });
    expect(!svg.success && svg.error.code).toBe('invalid-request');
    const notImage = await service.startImage(caller, { ...IMAGE, referenceImages: ['notes.md'] });
    expect(!notImage.success && notImage.error.code).toBe('not-media');
    const outside = await service.startImage(caller, {
      ...IMAGE,
      referenceImages: [path.join(os.tmpdir(), 'elsewhere.png')],
    });
    expect(!outside.success && outside.error.code).toBe('outside-roots');
    expect(calls.filter((call) => call.method === 'POST')).toHaveLength(0);

    const noModel = setup(() => imageResponse(), {
      settings: fakeSettings({ defaultImageModel: '' }),
    });
    const missing = await noModel.service.startImage(caller, IMAGE);
    expect(!missing.success && missing.error.code).toBe('unknown-model');
    expect(!missing.success && missing.error.message).toContain('media_list_models');

    const noKey = setup(() => imageResponse(), { settings: fakeSettings({}, null) });
    const keyless = await noKey.service.startImage(caller, IMAGE);
    expect(!keyless.success && keyless.error).toEqual({
      code: 'no-key',
      message:
        "No OpenRouter API key is set. Ask the developer to add one in Maestro's Settings > Media generation.",
    });

    const off = setup(() => imageResponse(), { settings: fakeSettings({ enabled: false }) });
    const disabled = await off.service.startImage(caller, IMAGE);
    expect(!disabled.success && disabled.error.code).toBe('disabled');
  });

  it("refuses once today's limit is used up, and never with no limit", async () => {
    const capped = fakeSettings({ dailyUsd: 1 });
    capped.setUsage({ usd: 1.2 });
    const { service } = setup(() => imageResponse(), { settings: capped });
    const refused = await service.startImage(caller, IMAGE);
    expect(!refused.success && refused.error.code).toBe('over-budget');

    const unlimited = fakeSettings({ dailyUsd: 0 });
    unlimited.setUsage({ usd: 100 });
    const free = setup(() => imageResponse(), { settings: unlimited });
    const started = await free.service.startImage(caller, IMAGE);
    expect(started.success).toBe(true);
    if (started.success) await free.service.job(caller, started.data.record.id, 30_000);
  });
});

describe('videos', () => {
  function videoHandler(
    polls: unknown[],
    options: { content?: () => Response; submit?: unknown } = {}
  ): Handler {
    const queue = [...polls];
    return (seen) => {
      if (seen.method === 'POST' && seen.url === `${BASE}/videos`) {
        return json(
          options.submit ?? { id: 'job-1', polling_url: POLLING, status: 'pending' },
          202
        );
      }
      if (seen.url === POLLING) return json(queue.length > 1 ? queue.shift() : queue[0]);
      if (seen.url === CONTENT) {
        return (
          options.content?.() ?? new Response(MP4, { headers: { 'content-type': 'video/mp4' } })
        );
      }
      return json({ error: { message: `unexpected ${seen.url}` } }, 500);
    };
  }

  const COMPLETED = {
    id: 'job-1',
    polling_url: POLLING,
    status: 'completed',
    unsigned_urls: [CONTENT],
    usage: { cost: 0.5 },
  };

  it('submits, polls, downloads with the key, and extracts frames', async () => {
    const extract = vi.fn(async () => ok(framesResult()));
    const { service, calls, settings } = setup(
      videoHandler([
        {
          id: 'job-1',
          polling_url: POLLING,
          status: 'pending',
          status_detail: 'queued_at_provider',
        },
        { id: 'job-1', polling_url: POLLING, status: 'in_progress', progress: 50 },
        COMPLETED,
      ]),
      { frames: { extract, engine: async () => 'chromium' } }
    );
    const started = await service.startVideo(caller, {
      ...VIDEO,
      referenceImages: [],
      firstFrame: 'ref.png',
      resolution: '720p',
      seed: 3,
    });
    if (!started.success) throw new Error(started.error.message);
    expect(started.data.estimatedCostUsd).toBe(1.6);
    const done = await service.job(caller, started.data.record.id, 30_000);
    if (!done.success) throw new Error(done.error.message);
    const id = done.data.record.id;

    const submit = calls.find((call) => call.method === 'POST');
    expect(submit?.body).toMatchObject({
      model: 'google/veo-3.1',
      prompt: 'a red panda waving',
      duration: 4,
      resolution: '720p',
      seed: 3,
      generate_audio: true,
      frame_images: [
        {
          type: 'image_url',
          image_url: { url: `data:image/png;base64,${PNG.toString('base64')}` },
          frame_type: 'first_frame',
        },
      ],
    });
    expect(calls.filter((call) => call.url === POLLING)).toHaveLength(3);
    const download = calls.find((call) => call.url === CONTENT);
    expect(download?.headers.authorization).toBe(`Bearer ${KEY_VALUE}`);

    expect(done.data.record.status).toBe('completed');
    expect(done.data.record.costUsd).toBe(0.5);
    expect(done.data.record.remote).toEqual({ jobId: 'job-1', pollingUrl: POLLING });
    expect(done.data.outputs).toHaveLength(1);
    expect(path.basename(done.data.outputs[0]!.path)).toBe(`${id}-1.mp4`);
    expect(await readFile(done.data.outputs[0]!.path)).toEqual(MP4);
    expect(extract).toHaveBeenCalledWith(
      expect.objectContaining({
        videoPath: done.data.outputs[0]!.path,
        options: DEFAULT_FRAME_OPTIONS,
      })
    );
    expect(done.data.frames?.frameCount).toBe(16);
    expect(done.data.framesError).toBeNull();
    expect(done.data.progress).toBe(100);
    expect(settings.usage()).toMatchObject({ videos: 1, usd: 0.5 });
    expect((await recordOf(id)).status).toBe('completed');
  });

  it('keeps a frames failure on the job without failing it', async () => {
    const { service } = setup(videoHandler([COMPLETED]), {
      frames: {
        extract: async () =>
          err({ code: 'frames-unavailable', message: 'No decoder for this video.' }),
        engine: async () => 'none',
      },
    });
    const started = await service.startVideo(caller, VIDEO);
    if (!started.success) throw new Error(started.error.message);
    const done = await service.job(caller, started.data.record.id, 30_000);
    expect(done.success && done.data.record.status).toBe('completed');
    expect(done.success && done.data.framesError).toBe('No decoder for this video.');
  });

  it.each(['failed', 'expired'])(
    'maps a %s job to failed with the upstream error',
    async (status) => {
      const { service } = setup(
        videoHandler([
          { id: 'job-1', polling_url: POLLING, status, error: 'Content policy violation' },
        ])
      );
      const started = await service.startVideo(caller, VIDEO);
      if (!started.success) throw new Error(started.error.message);
      const done = await service.job(caller, started.data.record.id, 30_000);
      expect(done.success && done.data.record.status).toBe('failed');
      expect(done.success && done.data.record.error).toContain('Content policy violation');
      expect(done.success && done.data.record.error).toContain(status);
    }
  );

  it('never sends the key to a polling or download url outside openrouter.ai', async () => {
    const foreignPoll = setup(
      videoHandler([], { submit: { id: 'job-1', polling_url: 'https://evil.example/poll' } })
    );
    const first = await foreignPoll.service.startVideo(caller, VIDEO);
    if (!first.success) throw new Error(first.error.message);
    const failed = await foreignPoll.service.job(caller, first.data.record.id, 30_000);
    expect(failed.success && failed.data.record.status).toBe('failed');
    expect(failed.success && failed.data.record.error).toContain('the key was not sent');
    expect(foreignPoll.calls.some((call) => call.url.includes('evil.example'))).toBe(false);

    const foreignDownload = setup(
      videoHandler([{ ...COMPLETED, unsigned_urls: ['https://evil.example/v.mp4'] }])
    );
    const second = await foreignDownload.service.startVideo(caller, VIDEO);
    if (!second.success) throw new Error(second.error.message);
    const done = await foreignDownload.service.job(caller, second.data.record.id, 30_000);
    expect(done.success && done.data.record.status).toBe('failed');
    expect(done.success && done.data.failed[0]?.error).toContain('the key was not sent');
    expect(foreignDownload.calls.some((call) => call.url.includes('evil.example'))).toBe(false);
  });

  it('checks the duration, the audio choice and the estimated price', async () => {
    const { service, calls } = setup(videoHandler([COMPLETED]));
    const tooLong = await service.startVideo(caller, { ...VIDEO, durationSeconds: 12 });
    expect(!tooLong.success && tooLong.error.code).toBe('invalid-request');
    const unsupported = await service.startVideo(caller, { ...VIDEO, durationSeconds: 5 });
    expect(!unsupported.success && unsupported.error.message).toContain('4, 6, 8');
    const unknown = await service.startVideo(caller, { ...VIDEO, model: 'nope/model' });
    expect(!unknown.success && unknown.error.code).toBe('unknown-model');
    const silent = await service.startVideo(caller, { ...VIDEO, model: 'test/silent' });
    expect(!silent.success && silent.error.message).toContain('does not generate audio');
    expect(calls.some((call) => call.method === 'POST')).toBe(false);

    const capped = setup(videoHandler([COMPLETED]), { settings: fakeSettings({ dailyUsd: 2 }) });
    const pricey = await capped.service.startVideo(caller, { ...VIDEO, durationSeconds: 8 });
    expect(!pricey.success && pricey.error.code).toBe('over-budget');
    expect(!pricey.success && pricey.error.message).toContain('$3.20');

    const noDefault = setup(videoHandler([COMPLETED]), {
      settings: fakeSettings({ defaultVideoModel: '' }),
    });
    const missing = await noDefault.service.startVideo(caller, { ...VIDEO, model: undefined });
    expect(!missing.success && missing.error.code).toBe('unknown-model');
  });

  it('picks the longest supported duration within the limit when none is given', async () => {
    const { service, calls } = setup(videoHandler([COMPLETED]), {
      settings: fakeSettings({ maxVideoSeconds: 7 }),
    });
    const started = await service.startVideo(caller, { ...VIDEO, durationSeconds: undefined });
    if (!started.success) throw new Error(started.error.message);
    await service.job(caller, started.data.record.id, 30_000);
    const submit = calls.find((call) => call.method === 'POST');
    expect(submit?.body).toMatchObject({ duration: 6 });
  });

  it('resumes polling a running video recorded on disk (after a restart)', async () => {
    const id = 'g-20261218-c0ffee';
    const store = new MediaStore();
    await store.newGenerationDir(workspace, id);
    await store.writeGeneration(workspace, {
      schemaVersion: 1,
      id,
      kind: 'video',
      status: 'running',
      createdAt: NOW.toISOString(),
      conversationId: 'c1',
      taskId: 't1',
      projectId: 'p1',
      request: { prompt: 'p', model: 'google/veo-3.1', n: 1, references: [] },
      outputs: [],
      remote: { jobId: 'job-1', pollingUrl: POLLING },
      costUsd: null,
    });
    const { service, calls } = setup(videoHandler([COMPLETED]));
    const done = await service.job(caller, id, 30_000);
    expect(done.success && done.data.record.status).toBe('completed');
    expect(calls.some((call) => call.method === 'POST')).toBe(false);
    expect((await recordOf(id)).outputs[0]?.path).toBe(
      `.maestro/media/generations/${id}/${id}-1.mp4`
    );
  });

  it('marks an image job that a restart interrupted as failed', async () => {
    const id = 'g-20261218-deaded';
    const store = new MediaStore();
    await store.newGenerationDir(workspace, id);
    await store.writeGeneration(workspace, {
      schemaVersion: 1,
      id,
      kind: 'image',
      status: 'running',
      createdAt: NOW.toISOString(),
      conversationId: 'c1',
      taskId: 't1',
      projectId: 'p1',
      request: { prompt: 'p', model: 'm', n: 1, references: [] },
      outputs: [],
      costUsd: null,
    });
    const { service } = setup(() => imageResponse());
    const result = await service.job(caller, id, 30_000);
    expect(result.success && result.data.record.status).toBe('failed');
    expect((await recordOf(id)).error).toBe('Interrupted by a restart.');
  });

  it('types a notice into the agent when a video ends with nobody waiting', async () => {
    const send = vi.fn(async () => ({ delivered: true }));
    const { service, formatJobNotice } = setup(videoHandler([COMPLETED]), {
      notices: { send },
    });
    const started = await service.startVideo(caller, { ...VIDEO, notify: true });
    if (!started.success) throw new Error(started.error.message);
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(send).toHaveBeenCalledWith({
      conversationId: 'c1',
      projectId: 'p1',
      taskId: 't1',
      kind: 'job',
      text: `[Maestro media job ${started.data.record.id}] completed`,
    });
    expect(formatJobNotice).toHaveBeenCalledTimes(1);
  });

  it('sends no notice when a job() call was waiting', async () => {
    const send = vi.fn(async () => ({ delivered: true }));
    const { service } = setup(videoHandler([COMPLETED]), { notices: { send } });
    const started = await service.startVideo(caller, { ...VIDEO, notify: true });
    if (!started.success) throw new Error(started.error.message);
    await service.job(caller, started.data.record.id, 30_000);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(send).not.toHaveBeenCalled();
  });
});

describe('image fallback', () => {
  function byModel(failing: Record<string, Response | (() => Response)>): Handler {
    return (seen) => {
      const model = (seen.body as { model?: string } | undefined)?.model ?? '';
      const answer = failing[model];
      if (answer) return typeof answer === 'function' ? answer() : answer.clone();
      return imageResponse(0.05);
    };
  }

  it('retries the outputs the default failed with the fallback model, and says so', async () => {
    let defaultCalls = 0;
    const { service, calls } = setup(
      byModel({
        [DEFAULT_IMAGE]: () => {
          defaultCalls += 1;
          return defaultCalls === 1
            ? imageResponse(0.04)
            : json({ error: { message: 'Provider returned error' } }, 502);
        },
      })
    );
    const started = await service.startImage(caller, { ...IMAGE, n: 3, seed: 1 });
    if (!started.success) throw new Error(started.error.message);
    const done = await service.job(caller, started.data.record.id, 30_000);
    if (!done.success) throw new Error(done.error.message);
    const record = done.data.record;
    expect(record.status).toBe('completed');
    expect(record.request.model).toBe(DEFAULT_IMAGE);
    expect(record.fallback).toEqual({
      from: DEFAULT_IMAGE,
      model: FALLBACK_IMAGE,
      reason: `${DEFAULT_IMAGE} failed: OpenRouter failed (HTTP 502): Provider returned error`,
    });
    expect(record.outputs.map((output) => [output.status, output.model])).toEqual([
      ['ok', expect.any(String)],
      ['ok', expect.any(String)],
      ['ok', expect.any(String)],
    ]);
    expect(record.outputs.filter((output) => output.model === FALLBACK_IMAGE)).toHaveLength(2);
    expect(record.outputs.filter((output) => output.model === DEFAULT_IMAGE)).toHaveLength(1);
    const fallbackPosts = calls.filter(
      (call) => (call.body as { model?: string } | undefined)?.model === FALLBACK_IMAGE
    );
    expect(fallbackPosts).toHaveLength(2);
    // Each retried output keeps its own seed.
    const retried = record.outputs.filter((output) => output.model === FALLBACK_IMAGE);
    expect(
      fallbackPosts
        .map((call) => (call.body as { seed: number }).seed)
        .sort((a, b) => (a ?? 0) - (b ?? 0))
    ).toEqual(retried.map((output) => output.seed).sort((a, b) => (a ?? 0) - (b ?? 0)));
    expect(record.costUsd).toBeCloseTo(0.14);
    expect((await recordOf(record.id)).fallback?.model).toBe(FALLBACK_IMAGE);
  });

  it('reports both failures when the fallback fails too', async () => {
    const { service } = setup(
      byModel({
        [DEFAULT_IMAGE]: json({ error: { message: 'aspect_ratio 8:1 is not supported' } }, 400),
        [FALLBACK_IMAGE]: json({ error: { message: 'Provider returned error' } }, 502),
      })
    );
    const started = await service.startImage(caller, { ...IMAGE, aspectRatio: '8:1' });
    if (!started.success) throw new Error(started.error.message);
    const done = await service.job(caller, started.data.record.id, 30_000);
    expect(done.success && done.data.record.status).toBe('failed');
    expect(done.success && done.data.record.error).toBe(
      `${DEFAULT_IMAGE} failed: OpenRouter refused the request: aspect_ratio 8:1 is not supported The fallback model ${FALLBACK_IMAGE} also failed: OpenRouter failed (HTTP 502): Provider returned error`
    );
    expect(done.success && done.data.record.outputs[0]?.model).toBe(FALLBACK_IMAGE);
  });

  it.each([
    ['no credits', json({ error: { message: 'Insufficient credits' } }, 402)],
    ['a rejected key', json({ error: { message: 'No auth' } }, 401)],
  ])('does not fall back on %s', async (_name, response) => {
    const { service, calls } = setup(byModel({ [DEFAULT_IMAGE]: response }));
    const started = await service.startImage(caller, IMAGE);
    if (!started.success) throw new Error(started.error.message);
    const done = await service.job(caller, started.data.record.id, 30_000);
    expect(done.success && done.data.record.status).toBe('failed');
    expect(done.success && done.data.record.fallback).toBeUndefined();
    expect(calls.some((call) => (call.body as { model?: string })?.model === FALLBACK_IMAGE)).toBe(
      false
    );
  });

  it('does not fall back for a model the agent named, or without a fallback set', async () => {
    const failing = json({ error: { message: 'Provider returned error' } }, 502);
    const named = setup(byModel({ [DEFAULT_IMAGE]: failing }));
    const first = await named.service.startImage(caller, { ...IMAGE, model: DEFAULT_IMAGE });
    if (!first.success) throw new Error(first.error.message);
    const one = await named.service.job(caller, first.data.record.id, 30_000);
    expect(one.success && one.data.record.status).toBe('failed');
    expect(one.success && one.data.record.fallback).toBeUndefined();

    const unset = setup(byModel({ [DEFAULT_IMAGE]: failing }), {
      settings: fakeSettings({ fallbackImageModel: '' }),
    });
    const second = await unset.service.startImage(caller, IMAGE);
    if (!second.success) throw new Error(second.error.message);
    const two = await unset.service.job(caller, second.data.record.id, 30_000);
    expect(two.success && two.data.record.status).toBe('failed');
    for (const run of [named, unset]) {
      expect(
        run.calls.some((call) => (call.body as { model?: string })?.model === FALLBACK_IMAGE)
      ).toBe(false);
    }
  });

  it('does not fall back once the daily limit is used up', async () => {
    const capped = fakeSettings({ dailyUsd: 1 });
    const { service, calls } = setup(
      byModel({
        [DEFAULT_IMAGE]: () => {
          capped.setUsage({ usd: 1.5 });
          return json({ error: { message: 'Provider returned error' } }, 502);
        },
      }),
      { settings: capped }
    );
    const started = await service.startImage(caller, IMAGE);
    if (!started.success) throw new Error(started.error.message);
    const done = await service.job(caller, started.data.record.id, 30_000);
    expect(done.success && done.data.record.status).toBe('failed');
    expect(calls.some((call) => (call.body as { model?: string })?.model === FALLBACK_IMAGE)).toBe(
      false
    );
  });

  it('goes straight to the fallback when the default is not in the catalog', async () => {
    const { service, calls } = setup(() => imageResponse(), {
      imageCatalog: { data: [{ id: FALLBACK_IMAGE, name: 'Fallback', supported_parameters: {} }] },
    });
    const started = await service.startImage(caller, IMAGE);
    if (!started.success) throw new Error(started.error.message);
    expect(started.data.record.fallback).toEqual({
      from: DEFAULT_IMAGE,
      model: FALLBACK_IMAGE,
      reason: `${DEFAULT_IMAGE} is not in OpenRouter's image model list.`,
    });
    const done = await service.job(caller, started.data.record.id, 30_000);
    expect(done.success && done.data.record.outputs[0]?.model).toBe(FALLBACK_IMAGE);
    const posts = calls.filter((call) => call.method === 'POST');
    expect(posts.map((call) => (call.body as { model: string }).model)).toEqual([FALLBACK_IMAGE]);
  });
});

describe('review hardening', () => {
  it('starts without the catalog when it cannot be read, and lists a stale one', async () => {
    let down = true;
    let clock = NOW.getTime();
    const { service, calls } = setup(() => imageResponse(), {
      catalogDown: () => down,
      now: () => new Date(clock),
    });
    const image = await service.startImage(caller, IMAGE);
    if (!image.success) throw new Error(image.error.message);
    await service.job(caller, image.data.record.id, 30_000);
    const video = await service.startVideo(caller, VIDEO);
    expect(video.success).toBe(true);
    if (video.success) await service.job(caller, video.data.record.id, 30_000);
    expect((await service.listModels('video')).success).toBe(false);

    down = false;
    const fresh = await service.listModels('video');
    expect(fresh.success && fresh.data).toHaveLength(2);
    // Eleven minutes later the list is stale and the refresh fails: the stale list is used.
    clock += 11 * 60_000;
    down = true;
    const before = calls.length;
    const stale = await service.listModels('video');
    expect(stale.success && stale.data).toHaveLength(2);
    expect(calls.length).toBe(before + 1);
  });

  it('does not fall back after a billed failure (unreadable success, lost download)', async () => {
    for (const answer of [
      () => new Response('not json', { status: 200 }),
      () => json({ data: [{ url: 'https://storage.example.com/a.png' }] }),
    ]) {
      const { service, calls } = setup((seen) => {
        if (seen.url.startsWith('https://storage.example.com/')) {
          return new Response(null, { status: 500 });
        }
        return (seen.body as { model?: string }).model === DEFAULT_IMAGE
          ? answer()
          : imageResponse();
      });
      const started = await service.startImage(caller, IMAGE);
      if (!started.success) throw new Error(started.error.message);
      const done = await service.job(caller, started.data.record.id, 30_000);
      expect(done.success && done.data.record.status).toBe('failed');
      expect(done.success && done.data.record.fallback).toBeUndefined();
      expect(
        calls.some(
          (call) => (call.body as { model?: string } | undefined)?.model === FALLBACK_IMAGE
        )
      ).toBe(false);
    }
  });

  it('reserves the estimated cost of running jobs in the budget, and releases it', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const settings = fakeSettings({ dailyUsd: 1, fallbackImageModel: '' });
    const { service } = setup(
      async () => {
        await gate;
        return json({ data: [{ b64_json: PNG.toString('base64'), media_type: 'image/png' }] });
      },
      { settings, imagePrices: { [DEFAULT_IMAGE]: { image: '0.3' } } }
    );
    const first = await service.startImage(caller, { ...IMAGE, n: 3 });
    if (!first.success) throw new Error(first.error.message);
    expect(first.data.estimatedCostUsd).toBeCloseTo(0.9);
    const second = await service.startImage(caller, IMAGE);
    expect(!second.success && second.error.code).toBe('over-budget');
    expect(!second.success && second.error.message).toContain('jobs still running');
    release();
    const done = await service.job(caller, first.data.record.id, 30_000);
    expect(done.success && done.data.record.status).toBe('completed');
    // No cost came back: the catalog price is counted instead of nothing.
    expect(settings.usage().usd).toBeCloseTo(0.9);
    settings.setUsage({ usd: 0 });
    const third = await service.startImage(caller, IMAGE);
    expect(third.success).toBe(true);
    if (third.success) await service.job(caller, third.data.record.id, 30_000);
  });

  it('reserves a video estimate, and counts it when OpenRouter reports no cost', async () => {
    let finish = false;
    const settings = fakeSettings({ dailyUsd: 2 });
    const { service } = setup(
      (seen) => {
        if (seen.method === 'POST') {
          return json({ id: 'job-1', polling_url: POLLING, status: 'pending' }, 202);
        }
        if (seen.url === POLLING) {
          return json(
            finish
              ? { id: 'job-1', polling_url: POLLING, status: 'completed', unsigned_urls: [CONTENT] }
              : { id: 'job-1', polling_url: POLLING, status: 'pending' }
          );
        }
        return new Response(MP4, { headers: { 'content-type': 'video/mp4' } });
      },
      { settings }
    );
    const first = await service.startVideo(caller, VIDEO);
    if (!first.success) throw new Error(first.error.message);
    expect(first.data.estimatedCostUsd).toBe(1.6);
    const second = await service.startVideo(caller, VIDEO);
    expect(!second.success && second.error.code).toBe('over-budget');
    finish = true;
    const done = await service.job(caller, first.data.record.id, 30_000);
    expect(done.success && done.data.record.status).toBe('completed');
    expect(settings.usage()).toMatchObject({ usd: 1.6, videos: 1 });
  });

  it('counts an image that succeeded as the job was cancelled', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const settings = fakeSettings();
    const { service, calls } = setup(
      async () => {
        await gate;
        return imageResponse(0.04);
      },
      { settings }
    );
    const started = await service.startImage(caller, IMAGE);
    if (!started.success) throw new Error(started.error.message);
    const id = started.data.record.id;
    await vi.waitFor(() => expect(calls.some((call) => call.method === 'POST')).toBe(true));
    const cancelling = service.cancel(caller, id);
    await vi.waitFor(async () => {
      const now = await service.job(caller, id, 0);
      expect(now.success && now.data.record.status).toBe('cancelled');
    });
    release();
    await cancelling;
    await vi.waitFor(() => expect(settings.usage()).toMatchObject({ images: 1, usd: 0.04 }));
  });

  it('polls a resumed video at least once, timing out from the resume', async () => {
    const id = 'g-20261218-aaa0b0';
    const store = new MediaStore();
    await store.newGenerationDir(workspace, id);
    await store.writeGeneration(workspace, {
      schemaVersion: 1,
      id,
      kind: 'video',
      status: 'running',
      // Long before the give-up time: the resume still polls.
      createdAt: '2026-12-17T10:00:00.000Z',
      conversationId: 'c1',
      taskId: 't1',
      projectId: 'p1',
      request: { prompt: 'p', model: 'google/veo-3.1', n: 1, references: [] },
      outputs: [],
      remote: { jobId: 'job-1', pollingUrl: POLLING },
      costUsd: null,
    });
    let clock = NOW.getTime();
    let polls = 0;
    const { service } = setup(
      (seen) => {
        if (seen.url === POLLING) {
          polls += 1;
          clock += 6 * 60_000;
          return json({ id: 'job-1', polling_url: POLLING, status: 'pending' });
        }
        return json({}, 500);
      },
      { now: () => new Date(clock) }
    );
    const done = await service.job(caller, id, 30_000);
    expect(done.success && done.data.record.status).toBe('failed');
    expect(done.success && done.data.record.error).toContain('Timed out');
    // 20 minutes from the resume at 6 minutes a poll: the fourth poll passes it.
    expect(polls).toBe(4);
  });

  it.each([
    ['another host', 'https://evil.example/api/v1/videos/job-1', 'job-1'],
    ['another job', 'https://eu.openrouter.ai/api/v1/videos/job-2', 'job-1'],
    ['another path', 'https://openrouter.ai/api/v1/images/job-1', 'job-1'],
  ])('refuses to resume a saved polling url on %s', async (_name, pollingUrl, jobId) => {
    const id = 'g-20261218-bbb0b0';
    const store = new MediaStore();
    await store.newGenerationDir(workspace, id);
    await store.writeGeneration(workspace, {
      schemaVersion: 1,
      id,
      kind: 'video',
      status: 'running',
      createdAt: NOW.toISOString(),
      conversationId: 'c1',
      taskId: 't1',
      projectId: 'p1',
      request: { prompt: 'p', model: 'google/veo-3.1', n: 1, references: [] },
      outputs: [],
      remote: { jobId, pollingUrl },
      costUsd: null,
    });
    const { service, calls } = setup(() => json({}));
    const result = await service.job(caller, id, 30_000);
    expect(result.success && result.data.record.status).toBe('failed');
    expect(result.success && result.data.record.error).toContain('did not resume');
    expect(calls).toHaveLength(0);
    expect((await recordOf(id)).status).toBe('failed');
  });
});

describe('jobs', () => {
  it('refuses an unknown id and a job of another workspace', async () => {
    const { service } = setup(() => imageResponse());
    const unknown = await service.job(caller, 'g-20261218-000000', 0);
    expect(!unknown.success && unknown.error.code).toBe('unknown-job');
    const garbage = await service.job(caller, '../../etc/passwd', 0);
    expect(!garbage.success && garbage.error.code).toBe('unknown-job');
    const started = await service.startImage(caller, IMAGE);
    if (!started.success) throw new Error(started.error.message);
    const other = await service.job({ ...caller, workspaceId: 'ws2' }, started.data.record.id, 0);
    expect(!other.success && other.error.code).toBe('unknown-job');
    await service.job(caller, started.data.record.id, 30_000);
  });

  it('waits at most waitMs, then cancels and keeps the record', async () => {
    const hang: Handler = (_seen, init) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    const { service } = setup(hang);
    const started = await service.startImage(caller, IMAGE);
    if (!started.success) throw new Error(started.error.message);
    const id = started.data.record.id;
    vi.useFakeTimers();
    const waiting = service.job(caller, id, 5_000);
    await vi.advanceTimersByTimeAsync(5_000);
    const result = await waiting;
    expect(result.success && result.data.record.status).toBe('running');
    vi.useRealTimers();

    const cancelled = await service.cancel(caller, id);
    expect(cancelled.success && cancelled.data.record.status).toBe('cancelled');
    expect((await recordOf(id)).status).toBe('cancelled');
    const again = await service.job(caller, id, 0);
    expect(again.success && again.data.record.status).toBe('cancelled');
  });

  it('lists models through a ten-minute cache', async () => {
    const { service, calls } = setup(() => json({ data: [] }));
    const first = await service.listModels('video');
    expect(first.success && first.data.map((model) => model.id)).toEqual([
      'google/veo-3.1',
      'test/silent',
    ]);
    await service.listModels('video');
    expect(calls.filter((call) => call.url.endsWith('/videos/models'))).toHaveLength(1);
    await service.listModels('video', { refresh: true });
    expect(calls.filter((call) => call.url.endsWith('/videos/models'))).toHaveLength(2);
  });
});

describe('the key', () => {
  it('never appears in a log line or an error message', async () => {
    const { service, lines } = setup((seen) =>
      seen.url === `${BASE}/images`
        ? json({ error: { code: 401, message: `key ${KEY_VALUE} is invalid` } }, 401)
        : json({ error: { message: `echo ${KEY_VALUE}` } }, 400)
    );
    const started = await service.startImage(caller, IMAGE);
    if (!started.success) throw new Error(started.error.message);
    const image = await service.job(caller, started.data.record.id, 30_000);
    const video = await service.startVideo(caller, VIDEO);
    if (!video.success) throw new Error(video.error.message);
    const videoDone = await service.job(caller, video.data.record.id, 30_000);
    const everything = JSON.stringify([lines, image, videoDone]);
    expect(everything).not.toContain(KEY_VALUE);
    expect(image.success && image.data.record.status).toBe('failed');
    expect(videoDone.success && videoDone.data.record.error).toContain('[REDACTED]');
    const records = JSON.stringify([
      await recordOf(started.data.record.id),
      await recordOf(video.data.record.id),
    ]);
    expect(records).not.toContain(KEY_VALUE);
  });
});
