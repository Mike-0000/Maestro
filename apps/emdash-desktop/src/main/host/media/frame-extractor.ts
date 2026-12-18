/**
 * Frame extraction for agents: a hidden, sandboxed, offscreen BrowserWindow decodes the video
 * from a one-shot loopback server and posts JPEG contact sheets (and optional frames) back.
 * When Chromium cannot decode it, `ffmpeg` on PATH is tried; otherwise the error says what to do.
 *
 * Offscreen rendering is required: a plain `show: false` window throttles `seeked` to about one
 * per second on Windows, while an offscreen one seeks in ~20 ms (WS3 spike, Electron 40).
 *
 * One extraction runs at a time. Every request the window makes outside the server's token
 * prefix is cancelled, navigation and pop-ups are denied, and permissions are refused.
 */

import { mkdir, rename, rmdir, stat, unlink, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { err, ok, type Result } from '@emdash/shared';
import { BrowserWindow, session } from 'electron';
import { planFrames } from '@core/features/media-gen/api/frame-plan';
import type {
  FrameExtractionOptions,
  FrameExtractionResult,
  MediaError,
} from '@core/features/media-gen/api/types';
import type { FrameExtractorPort } from '@core/features/media-gen/node/ports';
import { log } from '@main/lib/logger';
import {
  extractFramesWithFfmpeg,
  findFfmpeg,
  type FfmpegExtractInput,
  type FfmpegTools,
} from './ffmpeg-frames';
import {
  FRAME_EXTRACTOR_PAGE,
  type FramePageExtract,
  type FramePageJob,
  type FramePageProbe,
} from './frame-extractor-page';
import {
  startFrameServer,
  type FrameServer,
  type FrameServerOptions,
} from './frame-extractor-server';

/** Overall limit for one extraction, ffmpeg fallback included. */
export const EXTRACTION_TIMEOUT_MS = 120_000;
/** In-memory session (no `persist:` prefix) shared by the extraction windows. */
export const FRAME_PARTITION = 'media-frames';
const MIN_FFMPEG_BUDGET_MS = 5_000;

/** The hidden window, reduced to what the orchestration needs; tests pass a fake. */
export type FrameWindowHandle = {
  load(url: string): Promise<void>;
  run(code: string): Promise<unknown>;
  /** Resolves with a reason if the renderer process dies; never rejects. */
  gone: Promise<string>;
  destroy(): void;
};

/** Creates a window that may only load URLs starting with `allowedPrefix`. */
export type CreateFrameWindow = (allowedPrefix: string) => FrameWindowHandle;

export type FrameExtractorDeps = {
  createWindow?: CreateFrameWindow;
  startServer?: (options: FrameServerOptions) => Promise<FrameServer>;
  findFfmpeg?: () => Promise<FfmpegTools | null>;
  extractWithFfmpeg?: (
    tools: FfmpegTools,
    input: FfmpegExtractInput
  ) => Promise<Result<FrameExtractionResult, MediaError>>;
  timeoutMs?: number;
};

export function createHiddenFrameWindow(allowedPrefix: string): FrameWindowHandle {
  const frameSession = session.fromPartition(FRAME_PARTITION);
  frameSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  frameSession.setPermissionCheckHandler(() => false);
  frameSession.webRequest.onBeforeRequest((details, callback) => {
    callback({ cancel: !details.url.startsWith(allowedPrefix) });
  });

  const window = new BrowserWindow({
    show: false,
    width: 640,
    height: 480,
    skipTaskbar: true,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: false,
      backgroundThrottling: false,
      offscreen: true,
      spellcheck: false,
      partition: FRAME_PARTITION,
    },
  });
  const contents = window.webContents;
  contents.setAudioMuted(true);
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('will-navigate', (event) => event.preventDefault());
  contents.on('will-redirect', (event) => event.preventDefault());
  contents.on('will-attach-webview', (event) => event.preventDefault());
  const gone = new Promise<string>((resolve) => {
    contents.once('render-process-gone', (_event, details) => resolve(details.reason));
  });

  return {
    load: (url) => contents.loadURL(url),
    run: (code) => contents.executeJavaScript(code),
    gone,
    destroy: () => {
      frameSession.webRequest.onBeforeRequest(null);
      if (!window.isDestroyed()) window.destroy();
    },
  };
}

class Stopped extends Error {
  constructor(readonly kind: 'timeout' | 'cancelled') {
    super(kind);
  }
}

/** Races steps against the overall deadline and the caller's abort signal. */
function createGuard(deadline: number, signal: AbortSignal | undefined) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const stopped = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Stopped('timeout')), Math.max(0, deadline - Date.now()));
    onAbort = () => reject(new Stopped('cancelled'));
    signal?.addEventListener('abort', onAbort, { once: true });
  });
  stopped.catch(() => undefined);
  return {
    race: <T>(step: Promise<T>): Promise<T> => Promise.race([step, stopped]),
    dispose: () => {
      clearTimeout(timer);
      if (onAbort) signal?.removeEventListener('abort', onAbort);
    },
  };
}

type ChromiumFailure = {
  /** `fallback`: ffmpeg may still decode it. */
  kind: 'fallback' | 'write-failed' | 'timeout' | 'cancelled';
  message: string;
};

function isProbe(value: unknown): value is FramePageProbe {
  if (typeof value !== 'object' || value === null || !('ok' in value)) return false;
  const probe = value as Record<string, unknown>;
  if (probe.ok === false) return typeof probe.message === 'string';
  return (
    typeof probe.duration === 'number' &&
    typeof probe.width === 'number' &&
    typeof probe.height === 'number'
  );
}

function isExtract(value: unknown): value is FramePageExtract {
  if (typeof value !== 'object' || value === null || !('ok' in value)) return false;
  const done = value as Record<string, unknown>;
  return done.ok === true || typeof done.message === 'string';
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function unavailableMessage(reason: string, ffmpegTried: boolean): string {
  return ffmpegTried
    ? `Maestro could not decode this video (${reason}). Ask the developer to watch it in the review board.`
    : `Maestro could not decode this video (${reason}). Install ffmpeg and put it on PATH, or ask the developer to watch it in the review board.`;
}

async function removeUploads(server: FrameServer): Promise<void> {
  const { sheets, frames } = server.uploads();
  await Promise.all(
    [...sheets.values(), ...frames.values()].map((path) => unlink(path).catch(() => undefined))
  );
}

async function writeFramesJson(
  outDir: string,
  result: FrameExtractionResult,
  source: string,
  options: FrameExtractionOptions
): Promise<void> {
  const target = join(outDir, 'frames.json');
  const temp = `${target}.tmp`;
  try {
    await writeFile(temp, `${JSON.stringify({ ...result, source, options }, null, 2)}\n`);
    await rename(temp, target);
  } catch (error) {
    await unlink(temp).catch(() => undefined);
    log.warn('media frames: could not write frames.json', { outDir, error: messageOf(error) });
  }
}

type ExtractInput = Parameters<FrameExtractorPort['extract']>[0];

function cancelledResult(): Result<FrameExtractionResult, MediaError> {
  return err({ code: 'cancelled', message: 'Frame extraction was cancelled.' });
}

/**
 * Settles with `run`, or with `cancelled` as soon as `signal` aborts, so a caller never waits
 * out the queue or its own extraction after aborting. `run` itself carries on: a queued run skips
 * its work, a running one stops at its next step.
 */
function untilAborted(
  run: Promise<Result<FrameExtractionResult, MediaError>>,
  signal: AbortSignal
): Promise<Result<FrameExtractionResult, MediaError>> {
  return new Promise((resolve, reject) => {
    const onAbort = () => resolve(cancelledResult());
    signal.addEventListener('abort', onAbort, { once: true });
    run.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

export function createElectronFrameExtractor(deps: FrameExtractorDeps = {}): FrameExtractorPort {
  const createWindow = deps.createWindow ?? createHiddenFrameWindow;
  const startServer = deps.startServer ?? startFrameServer;
  const lookUpFfmpeg = deps.findFfmpeg ?? (() => findFfmpeg());
  const ffmpegExtract =
    deps.extractWithFfmpeg ?? ((tools, input) => extractFramesWithFfmpeg(tools, input));
  const timeoutMs = deps.timeoutMs ?? EXTRACTION_TIMEOUT_MS;

  async function viaChromium(
    input: ExtractInput,
    guard: ReturnType<typeof createGuard>
  ): Promise<Result<FrameExtractionResult, ChromiumFailure>> {
    let server: FrameServer | undefined;
    let window: FrameWindowHandle | undefined;
    const fail = async (
      kind: ChromiumFailure['kind'],
      message: string
    ): Promise<Result<FrameExtractionResult, ChromiumFailure>> => {
      if (server) await removeUploads(server);
      return err({ kind, message });
    };
    try {
      server = await startServer({
        videoPath: input.videoPath,
        outDir: input.outDir,
        page: FRAME_EXTRACTOR_PAGE,
      });
      window = createWindow(server.baseUrl);
      const gone = window.gone.then((reason) => {
        throw new Error(`the decoding window stopped (${reason})`);
      });
      gone.catch(() => undefined);
      const step = <T>(promise: Promise<T>): Promise<T> =>
        guard.race(Promise.race([promise, gone]));

      await step(window.load(server.baseUrl));
      const probe = await step(window.run('window.probe()'));
      if (!isProbe(probe)) return await fail('fallback', 'the page gave no video information');
      if (!probe.ok) return await fail('fallback', probe.message);

      const plan = planFrames({ durationSeconds: probe.duration, options: input.options });
      const job: FramePageJob = {
        timestamps: plan.timestamps,
        sheets: plan.sheets,
        frameWidth: input.options.frameWidth,
        individualFrames: input.options.individualFrames,
      };
      const done = await step(window.run(`window.extract(${JSON.stringify(job)})`));
      if (!isExtract(done)) return await fail('fallback', 'the page did not finish');
      if (!done.ok) {
        return await fail(done.stage === 'upload' ? 'write-failed' : 'fallback', done.message);
      }

      const uploads = server.uploads();
      const sheets: FrameExtractionResult['sheets'] = [];
      for (const [offset, sheet] of plan.sheets.entries()) {
        const path = uploads.sheets.get(offset + 1);
        if (!path) return await fail('write-failed', `contact sheet ${offset + 1} was not saved`);
        sheets.push({ path, ...sheet });
      }
      const frames: FrameExtractionResult['frames'] = [];
      if (input.options.individualFrames) {
        for (const [offset, timeSeconds] of plan.timestamps.entries()) {
          const path = uploads.frames.get(offset + 1);
          if (!path) return await fail('write-failed', `frame ${offset + 1} was not saved`);
          frames.push({ index: offset + 1, timeSeconds, path });
        }
      }
      return ok({
        engine: 'chromium',
        folder: input.outDir,
        durationSeconds: probe.duration,
        width: probe.width,
        height: probe.height,
        frameCount: plan.timestamps.length,
        effectiveFps: plan.effectiveFps,
        timestamps: plan.timestamps,
        sheets,
        frames,
        labels: true,
      });
    } catch (error) {
      if (error instanceof Stopped) return await fail(error.kind, error.message);
      return await fail('fallback', messageOf(error));
    } finally {
      window?.destroy();
      await server?.close();
    }
  }

  async function extractOnce(
    input: ExtractInput,
    onCreatedDir: () => void
  ): Promise<Result<FrameExtractionResult, MediaError>> {
    const deadline = Date.now() + timeoutMs;
    if (input.signal?.aborted) return cancelledResult();
    if (!isAbsolute(input.videoPath) || !isAbsolute(input.outDir)) {
      return err({ code: 'invalid-path', message: 'The video and output paths must be absolute.' });
    }
    try {
      const info = await stat(input.videoPath);
      if (!info.isFile()) throw new Error('not a file');
    } catch {
      return err({ code: 'not-found', message: `There is no video file at ${input.videoPath}.` });
    }
    try {
      if ((await mkdir(input.outDir, { recursive: true })) !== undefined) onCreatedDir();
    } catch (error) {
      return err({
        code: 'write-failed',
        message: `Maestro could not create ${input.outDir} (${messageOf(error)}).`,
      });
    }

    const guard = createGuard(deadline, input.signal);
    let chromium: Result<FrameExtractionResult, ChromiumFailure>;
    try {
      chromium = await viaChromium(input, guard);
    } finally {
      guard.dispose();
    }
    if (chromium.success) {
      await writeFramesJson(input.outDir, chromium.data, input.videoPath, input.options);
      return chromium;
    }

    const failure = chromium.error;
    if (failure.kind === 'cancelled') return cancelledResult();
    if (failure.kind === 'timeout') {
      return err({
        code: 'timeout',
        message: `Frame extraction took longer than ${Math.round(timeoutMs / 1000)} s and was stopped. Try fewer frames or a shorter start_seconds/end_seconds window.`,
      });
    }
    if (failure.kind === 'write-failed') {
      return err({
        code: 'write-failed',
        message: `Maestro could not save the frames in ${input.outDir} (${failure.message}).`,
      });
    }

    log.info('media frames: Chromium could not decode the video', {
      videoPath: input.videoPath,
      reason: failure.message,
    });
    const tools = await lookUpFfmpeg();
    if (!tools) {
      return err({
        code: 'frames-unavailable',
        message: unavailableMessage(failure.message, false),
      });
    }
    const budget = deadline - Date.now();
    if (budget < MIN_FFMPEG_BUDGET_MS) {
      return err({ code: 'timeout', message: 'Frame extraction ran out of time.' });
    }
    const viaFfmpeg = await ffmpegExtract(tools, {
      videoPath: input.videoPath,
      outDir: input.outDir,
      options: input.options,
      timeoutMs: budget,
      signal: input.signal,
    });
    if (viaFfmpeg.success) {
      await writeFramesJson(input.outDir, viaFfmpeg.data, input.videoPath, input.options);
      return viaFfmpeg;
    }
    if (viaFfmpeg.error.code !== 'frames-unavailable') return viaFfmpeg;
    return err({
      code: 'frames-unavailable',
      message: unavailableMessage(
        `Chromium: ${failure.message}; ${viaFfmpeg.error.message.replace(/\.$/u, '')}`,
        true
      ),
    });
  }

  /** Runs one extraction; on failure removes the output folder again if it made it (and it is empty). */
  async function extractAndTidy(
    input: ExtractInput
  ): Promise<Result<FrameExtractionResult, MediaError>> {
    let createdDir = false;
    const result = await extractOnce(input, () => {
      createdDir = true;
    });
    if (!result.success && createdDir) await rmdir(input.outDir).catch(() => undefined);
    return result;
  }

  let tail: Promise<unknown> = Promise.resolve();
  return {
    extract: (input) => {
      const { signal } = input;
      if (signal?.aborted) return Promise.resolve(cancelledResult());
      // Queued work starts only if the caller has not aborted by its turn.
      const run = tail.then(() => (signal?.aborted ? cancelledResult() : extractAndTidy(input)));
      tail = run.catch(() => undefined);
      return signal ? untilAborted(run, signal) : run;
    },
    engine: async () => 'chromium',
  };
}
