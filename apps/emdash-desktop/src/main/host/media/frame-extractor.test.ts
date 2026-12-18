import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { err, ok } from '@emdash/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_FRAME_OPTIONS,
  type FrameExtractionResult,
} from '@core/features/media-gen/api/types';
import type { FramePageJob } from './frame-extractor-page';
import type { FrameServer } from './frame-extractor-server';

vi.mock('electron', () => ({ BrowserWindow: vi.fn(), session: { fromPartition: vi.fn() } }));
vi.mock('@main/lib/logger', () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const { createElectronFrameExtractor } = await import('./frame-extractor');

type Probe = Record<string, unknown>;

let dir: string;
let videoPath: string;
let outDir: string;
let events: string[];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'frame-extractor-'));
  videoPath = join(dir, 'clip.mp4');
  outDir = join(dir, 'frames', 'clip-abc123');
  await writeFile(videoPath, 'not really a video');
  events = [];
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function fakeServer() {
  const sheets = new Map<number, string>();
  const frames = new Map<number, string>();
  const server: FrameServer = {
    baseUrl: 'http://127.0.0.1:1234/token/',
    uploads: () => ({ sheets, frames }),
    close: vi.fn(async () => {
      events.push('close');
    }),
  };
  return { server, sheets, frames };
}

function setup(options: {
  probe?: Probe;
  extract?: (job: FramePageJob) => Promise<unknown>;
  ffmpeg?: boolean;
  timeoutMs?: number;
  gone?: Promise<string>;
}) {
  const { server, sheets, frames } = fakeServer();
  const destroy = vi.fn(() => events.push('destroy'));
  const createWindow = vi.fn((prefix: string) => {
    events.push(`window ${prefix}`);
    return {
      load: vi.fn(async (url: string) => {
        events.push(`load ${url}`);
      }),
      run: vi.fn(async (code: string) => {
        if (code === 'window.probe()') {
          events.push('probe');
          return options.probe ?? { ok: true, duration: 8, width: 640, height: 360 };
        }
        const match = /^window\.extract\((.*)\)$/su.exec(code);
        if (!match) throw new Error(`unexpected script ${code}`);
        const job = JSON.parse(match[1]!) as FramePageJob;
        events.push(`extract ${job.timestamps.length}`);
        if (options.extract) return options.extract(job);
        job.sheets.forEach((_sheet, index) =>
          sheets.set(index + 1, join(outDir, `sheet-${index + 1}.jpg`))
        );
        if (job.individualFrames) {
          job.timestamps.forEach((_time, index) =>
            frames.set(index + 1, join(outDir, `frame-${index + 1}.jpg`))
          );
        }
        return { ok: true };
      }),
      gone: options.gone ?? new Promise<string>(() => undefined),
      destroy,
    };
  });
  const startServer = vi.fn(async () => {
    events.push('server');
    return server;
  });
  const ffmpegResult: FrameExtractionResult = {
    engine: 'ffmpeg',
    folder: outDir,
    durationSeconds: 8,
    width: 640,
    height: 360,
    frameCount: 32,
    effectiveFps: 4,
    timestamps: [],
    sheets: [],
    frames: [],
    labels: false,
  };
  const findFfmpeg = vi.fn(async () =>
    options.ffmpeg ? { ffmpeg: 'ffmpeg', ffprobe: 'ffprobe' } : null
  );
  const extractWithFfmpeg = vi.fn(async () => {
    events.push('ffmpeg');
    return ok(ffmpegResult);
  });
  const extractor = createElectronFrameExtractor({
    createWindow,
    startServer,
    findFfmpeg,
    extractWithFfmpeg,
    timeoutMs: options.timeoutMs,
  });
  return { extractor, server, destroy, createWindow, startServer, findFfmpeg, extractWithFfmpeg };
}

describe('createElectronFrameExtractor', () => {
  it('probes, plans, extracts, then destroys the window and closes the server', async () => {
    const { extractor, server } = setup({});

    const result = await extractor.extract({
      videoPath,
      outDir,
      options: { ...DEFAULT_FRAME_OPTIONS, individualFrames: true },
    });

    expect(events).toEqual([
      'server',
      `window ${server.baseUrl}`,
      `load ${server.baseUrl}`,
      'probe',
      'extract 32',
      'destroy',
      'close',
    ]);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data).toMatchObject({
      engine: 'chromium',
      folder: outDir,
      durationSeconds: 8,
      width: 640,
      height: 360,
      frameCount: 32,
      effectiveFps: 4,
      labels: true,
    });
    expect(result.data.sheets).toEqual([
      { path: join(outDir, 'sheet-1.jpg'), firstFrame: 1, lastFrame: 16, columns: 4, rows: 4 },
      { path: join(outDir, 'sheet-2.jpg'), firstFrame: 17, lastFrame: 32, columns: 4, rows: 4 },
    ]);
    expect(result.data.frames[1]).toEqual({
      index: 2,
      timeSeconds: 0.25,
      path: join(outDir, 'frame-2.jpg'),
    });

    const json = JSON.parse(await readFile(join(outDir, 'frames.json'), 'utf8'));
    expect(json.source).toBe(videoPath);
    expect(json.options.individualFrames).toBe(true);
    expect(json.sheets).toHaveLength(2);
  });

  it('returns frames-unavailable on a decode error when ffmpeg is missing', async () => {
    const { extractor, server, destroy, extractWithFfmpeg } = setup({
      probe: { ok: false, stage: 'decode', message: 'format not supported' },
    });

    const result = await extractor.extract({ videoPath, outDir, options: DEFAULT_FRAME_OPTIONS });

    expect(result).toEqual(
      err({
        code: 'frames-unavailable',
        message:
          'Maestro could not decode this video (format not supported). Install ffmpeg and put it on PATH, or ask the developer to watch it in the review board.',
      })
    );
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(server.close).toHaveBeenCalledTimes(1);
    expect(extractWithFfmpeg).not.toHaveBeenCalled();
    expect(events).not.toContain('extract 32');
    await expect(stat(outDir)).rejects.toThrow();
  });

  it('falls through to ffmpeg on a decode error when ffmpeg is present', async () => {
    const { extractor, server, destroy, extractWithFfmpeg } = setup({
      extract: async () => ({ ok: false, stage: 'decode', message: 'decode error' }),
      ffmpeg: true,
    });

    const result = await extractor.extract({ videoPath, outDir, options: DEFAULT_FRAME_OPTIONS });

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.engine).toBe('ffmpeg');
    expect(extractWithFfmpeg).toHaveBeenCalledWith(
      { ffmpeg: 'ffmpeg', ffprobe: 'ffprobe' },
      expect.objectContaining({ videoPath, outDir, options: DEFAULT_FRAME_OPTIONS })
    );
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(server.close).toHaveBeenCalledTimes(1);
    expect(events.slice(-3)).toEqual(['destroy', 'close', 'ffmpeg']);
    const json = JSON.parse(await readFile(join(outDir, 'frames.json'), 'utf8'));
    expect(json.engine).toBe('ffmpeg');
  });

  it('times out, destroying the window and closing the server, without trying ffmpeg', async () => {
    const { extractor, server, destroy, findFfmpeg } = setup({
      extract: () => new Promise(() => undefined),
      ffmpeg: true,
      timeoutMs: 50,
    });

    const result = await extractor.extract({ videoPath, outDir, options: DEFAULT_FRAME_OPTIONS });

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.code).toBe('timeout');
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(server.close).toHaveBeenCalledTimes(1);
    expect(findFfmpeg).not.toHaveBeenCalled();
  });

  it('stops when the caller aborts', async () => {
    const controller = new AbortController();
    const { extractor, destroy, server } = setup({
      extract: () => {
        controller.abort();
        return new Promise(() => undefined);
      },
    });

    const result = await extractor.extract({
      videoPath,
      outDir,
      options: DEFAULT_FRAME_OPTIONS,
      signal: controller.signal,
    });

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.code).toBe('cancelled');
    // The caller gets its answer at once; the window and server are torn down right after.
    await vi.waitFor(() => {
      expect(destroy).toHaveBeenCalledTimes(1);
      expect(server.close).toHaveBeenCalledTimes(1);
    });
  });

  it('treats a dead renderer as a decode failure', async () => {
    const { extractor, destroy } = setup({
      extract: () => new Promise(() => undefined),
      gone: Promise.resolve('crashed'),
    });

    const result = await extractor.extract({ videoPath, outDir, options: DEFAULT_FRAME_OPTIONS });

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.code).toBe('frames-unavailable');
    expect(result.error.message).toContain('crashed');
    expect(destroy).toHaveBeenCalledTimes(1);
  });

  it('reports a failed upload as write-failed', async () => {
    const { extractor } = setup({
      extract: async () => ({ ok: false, stage: 'upload', message: 'HTTP 500' }),
      ffmpeg: true,
    });

    const result = await extractor.extract({ videoPath, outDir, options: DEFAULT_FRAME_OPTIONS });

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.code).toBe('write-failed');
  });

  it('runs one extraction at a time', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let first = true;
    const { extractor, startServer } = setup({
      extract: async () => {
        if (first) {
          first = false;
          await gate;
        }
        return { ok: true };
      },
      probe: { ok: true, duration: 0.2, width: 10, height: 10 },
    });
    const options = { ...DEFAULT_FRAME_OPTIONS, sheet: false };

    const one = extractor.extract({ videoPath, outDir, options });
    const two = extractor.extract({ videoPath, outDir, options });
    await vi.waitFor(() => expect(events).toContain('extract 1'));
    expect(startServer).toHaveBeenCalledTimes(1);

    release();
    expect((await one).success).toBe(true);
    expect((await two).success).toBe(true);
    expect(startServer).toHaveBeenCalledTimes(2);
  });

  it('cancels a queued call promptly when it aborts, without starting it', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { extractor, startServer } = setup({
      extract: async () => {
        await gate;
        return { ok: true };
      },
      probe: { ok: true, duration: 0.2, width: 10, height: 10 },
    });
    const options = { ...DEFAULT_FRAME_OPTIONS, sheet: false };
    const controller = new AbortController();

    const first = extractor.extract({ videoPath, outDir, options });
    const queued = extractor.extract({ videoPath, outDir, options, signal: controller.signal });
    await vi.waitFor(() => expect(events).toContain('extract 1'));
    controller.abort();

    expect(await queued).toEqual(
      err({ code: 'cancelled', message: 'Frame extraction was cancelled.' })
    );
    expect(startServer).toHaveBeenCalledTimes(1);

    release();
    expect((await first).success).toBe(true);
    // The aborted call never starts once its turn comes.
    await extractor.extract({ videoPath, outDir, options });
    expect(startServer).toHaveBeenCalledTimes(2);
  });

  it('returns at once for an already-aborted signal, even behind a running extraction', async () => {
    const { extractor, startServer } = setup({
      extract: () => new Promise(() => undefined),
      timeoutMs: 60_000,
    });
    void extractor.extract({ videoPath, outDir, options: DEFAULT_FRAME_OPTIONS });
    await vi.waitFor(() => expect(events).toContain('extract 32'));

    const result = await extractor.extract({
      videoPath,
      outDir,
      options: DEFAULT_FRAME_OPTIONS,
      signal: AbortSignal.abort(),
    });

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.code).toBe('cancelled');
    expect(startServer).toHaveBeenCalledTimes(1);
  });

  it('returns not-found for a missing video without opening a window', async () => {
    const { extractor, createWindow } = setup({});

    const result = await extractor.extract({
      videoPath: join(dir, 'missing.mp4'),
      outDir,
      options: DEFAULT_FRAME_OPTIONS,
    });

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.code).toBe('not-found');
    expect(createWindow).not.toHaveBeenCalled();
  });

  it('reports chromium as its engine', async () => {
    expect(await setup({}).extractor.engine()).toBe('chromium');
  });
});
