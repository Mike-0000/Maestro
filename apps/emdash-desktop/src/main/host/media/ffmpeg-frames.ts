/**
 * Fallback frame extraction with `ffmpeg` (and `ffprobe` when present) found on PATH. Used only
 * when Chromium cannot decode a video. Every call is `execFile` with an argument array: no shell,
 * and the video path is one argument, prefixed `file:` so ffmpeg never reads it as a protocol.
 * Sheets from ffmpeg carry no labels; the result says so with `labels: false`.
 */

import { execFile } from 'node:child_process';
import { access, readdir } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { err, ok, type Result } from '@emdash/shared';
import { planFrames, type FramePlan } from '@core/features/media-gen/api/frame-plan';
import type {
  FrameExtractionOptions,
  FrameExtractionResult,
  MediaError,
} from '@core/features/media-gen/api/types';
import { frameFileName, sheetFileName } from './frame-extractor-server';

export type FfmpegTools = { ffmpeg: string; ffprobe: string | null };

export type ExecResult = { stdout: string; stderr: string };
/** `execFile` without a shell; rejects on a non-zero exit with `stderr` on the error. */
export type ExecFileFn = (
  file: string,
  args: readonly string[],
  options: { timeoutMs: number; signal?: AbortSignal }
) => Promise<ExecResult>;

const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;

export const execFileNoShell: ExecFileFn = (file, args, options) =>
  new Promise((resolve, reject) => {
    execFile(
      file,
      [...args],
      {
        shell: false,
        windowsHide: true,
        timeout: options.timeoutMs,
        maxBuffer: MAX_OUTPUT_BYTES,
        signal: options.signal,
        encoding: 'utf8',
      },
      (error, stdout, stderr) => {
        if (error) {
          reject(Object.assign(error, { stdout, stderr }));
          return;
        }
        resolve({ stdout, stderr });
      }
    );
  });

let cachedTools: Promise<FfmpegTools | null> | undefined;

async function answers(exec: ExecFileFn, file: string): Promise<boolean> {
  try {
    await exec(file, ['-version'], { timeoutMs: 10_000 });
    return true;
  } catch {
    return false;
  }
}

/** `ffmpeg` and `ffprobe` on PATH, checked once per process; null when ffmpeg is missing. */
export function findFfmpeg(exec: ExecFileFn = execFileNoShell): Promise<FfmpegTools | null> {
  cachedTools ??= (async () => {
    if (!(await answers(exec, 'ffmpeg'))) return null;
    return { ffmpeg: 'ffmpeg', ffprobe: (await answers(exec, 'ffprobe')) ? 'ffprobe' : null };
  })();
  return cachedTools;
}

/** Forget the cached lookup (tests, or after the developer installs ffmpeg). */
export function resetFfmpegLookup(): void {
  cachedTools = undefined;
}

/** The input argument for a video path: `file:` keeps `concat:`/`http:`-like names literal. */
export function ffmpegInput(videoPath: string): string {
  return `file:${videoPath}`;
}

function seconds(value: number): string {
  return value.toFixed(3);
}

export function buildProbeArgs(videoPath: string): string[] {
  return [
    '-v',
    'error',
    '-select_streams',
    'v:0',
    '-show_entries',
    'stream=width,height:format=duration',
    '-of',
    'json',
    ffmpegInput(videoPath),
  ];
}

/** `ffmpeg -i` with no output: prints stream info to stderr and exits non-zero. */
export function buildInfoArgs(videoPath: string): string[] {
  return ['-hide_banner', '-i', ffmpegInput(videoPath)];
}

export type SheetArgsInput = {
  videoPath: string;
  outPath: string;
  startSeconds: number;
  durationSeconds: number;
  fps: number;
  frameWidth: number;
  columns: number;
  rows: number;
};

/** One contact sheet: frames of `[start, start + duration)` at `fps`, tiled `columns x rows`. */
export function buildSheetArgs(input: SheetArgsInput): string[] {
  return [
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-ss',
    seconds(input.startSeconds),
    '-t',
    seconds(input.durationSeconds),
    '-i',
    ffmpegInput(input.videoPath),
    '-vf',
    `fps=${input.fps},scale=${input.frameWidth}:-2,tile=${input.columns}x${input.rows}:padding=4:margin=4`,
    '-frames:v',
    '1',
    '-q:v',
    '3',
    input.outPath,
  ];
}

export type FramesArgsInput = {
  videoPath: string;
  /** Output pattern, e.g. `<outDir>/frame-%03d.jpg`. */
  outPattern: string;
  startSeconds: number;
  durationSeconds: number;
  fps: number;
  frameWidth: number;
  count: number;
};

/** Individual frames: up to `count` frames of `[start, start + duration)` at `fps`. */
export function buildFramesArgs(input: FramesArgsInput): string[] {
  return [
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-ss',
    seconds(input.startSeconds),
    '-t',
    seconds(input.durationSeconds),
    '-i',
    ffmpegInput(input.videoPath),
    '-vf',
    `fps=${input.fps},scale=${input.frameWidth}:-2`,
    '-frames:v',
    String(input.count),
    '-q:v',
    '3',
    input.outPattern,
  ];
}

type VideoInfo = { duration: number; width: number; height: number };

/** Duration and size from `ffprobe -of json` output. */
export function parseProbeJson(stdout: string): VideoInfo | null {
  try {
    const parsed = JSON.parse(stdout) as {
      streams?: { width?: number; height?: number }[];
      format?: { duration?: string };
    };
    const stream = parsed.streams?.[0];
    const duration = Number(parsed.format?.duration);
    if (!stream?.width || !stream.height || !Number.isFinite(duration)) return null;
    return { duration, width: stream.width, height: stream.height };
  } catch {
    return null;
  }
}

/** Duration and size from the stderr of `ffmpeg -i <file>`. */
export function parseInfoText(stderr: string): VideoInfo | null {
  const time = /Duration:\s*(\d+):(\d{2}):(\d{2}(?:\.\d+)?)/u.exec(stderr);
  const size = /Stream #[^\n]*Video:[^\n]*?\b(\d{2,5})x(\d{2,5})\b/u.exec(stderr);
  if (!time || !size) return null;
  const duration = Number(time[1]) * 3600 + Number(time[2]) * 60 + Number(time[3]);
  return { duration, width: Number(size[1]), height: Number(size[2]) };
}

function reasonOf(error: unknown): string {
  const stderr = (error as { stderr?: unknown } | null)?.stderr;
  const text = typeof stderr === 'string' && stderr.trim() ? stderr : String(error);
  const lines = text.trim().split(/\r?\n/u);
  return (lines.at(-1) ?? text).slice(0, 300);
}

async function probe(
  exec: ExecFileFn,
  tools: FfmpegTools,
  videoPath: string,
  options: { timeoutMs: number; signal?: AbortSignal }
): Promise<Result<VideoInfo, string>> {
  if (tools.ffprobe) {
    try {
      const { stdout } = await exec(tools.ffprobe, buildProbeArgs(videoPath), options);
      const info = parseProbeJson(stdout);
      if (info) return ok(info);
    } catch (error) {
      return err(`ffprobe: ${reasonOf(error)}`);
    }
  }
  // `ffmpeg -i` without an output always exits non-zero; the info is on stderr either way.
  let stderr = '';
  try {
    stderr = (await exec(tools.ffmpeg, buildInfoArgs(videoPath), options)).stderr;
  } catch (error) {
    const text = (error as { stderr?: unknown }).stderr;
    stderr = typeof text === 'string' ? text : '';
  }
  const info = parseInfoText(stderr);
  return info ? ok(info) : err('ffmpeg could not read the duration or size of the video');
}

export type FfmpegExtractInput = {
  videoPath: string;
  outDir: string;
  options: FrameExtractionOptions;
  timeoutMs: number;
  signal?: AbortSignal;
};

/**
 * Extract with ffmpeg. Timestamps come from `planFrames`, the same plan the Chromium route uses;
 * ffmpeg's `fps` filter samples them, so tile order still maps to the `timestamps` array.
 */
export async function extractFramesWithFfmpeg(
  tools: FfmpegTools,
  input: FfmpegExtractInput,
  exec: ExecFileFn = execFileNoShell
): Promise<Result<FrameExtractionResult, MediaError>> {
  const unavailable = (reason: string): Result<FrameExtractionResult, MediaError> =>
    err({ code: 'frames-unavailable', message: `ffmpeg could not extract frames (${reason}).` });
  if (!isAbsolute(input.videoPath) || !isAbsolute(input.outDir)) {
    return err({ code: 'invalid-path', message: 'The video and output paths must be absolute.' });
  }
  const deadline = Date.now() + input.timeoutMs;
  const runOptions = () => ({
    timeoutMs: Math.max(1000, deadline - Date.now()),
    signal: input.signal,
  });

  const info = await probe(exec, tools, input.videoPath, runOptions());
  if (!info.success) return unavailable(info.error);
  const plan: FramePlan = planFrames({
    durationSeconds: info.data.duration,
    options: input.options,
  });
  const { timestamps, effectiveFps } = plan;
  const step = 1 / effectiveFps;
  const spanOf = (first: number, last: number): number =>
    timestamps[last - 1]! - timestamps[first - 1]! + step / 2;

  const sheets: FrameExtractionResult['sheets'] = [];
  try {
    for (const [index, sheet] of plan.sheets.entries()) {
      const outPath = join(input.outDir, sheetFileName(index + 1));
      await exec(
        tools.ffmpeg,
        buildSheetArgs({
          videoPath: input.videoPath,
          outPath,
          startSeconds: timestamps[sheet.firstFrame - 1]!,
          durationSeconds: spanOf(sheet.firstFrame, sheet.lastFrame),
          fps: effectiveFps,
          frameWidth: input.options.frameWidth,
          columns: sheet.columns,
          rows: sheet.rows,
        }),
        runOptions()
      );
      await access(outPath);
      sheets.push({ path: outPath, ...sheet });
    }

    const frames: FrameExtractionResult['frames'] = [];
    if (input.options.individualFrames) {
      await exec(
        tools.ffmpeg,
        buildFramesArgs({
          videoPath: input.videoPath,
          outPattern: join(input.outDir, 'frame-%03d.jpg'),
          startSeconds: timestamps[0]!,
          durationSeconds: spanOf(1, timestamps.length),
          fps: effectiveFps,
          frameWidth: input.options.frameWidth,
          count: timestamps.length,
        }),
        runOptions()
      );
      const written = new Set(await readdir(input.outDir));
      timestamps.forEach((timeSeconds, offset) => {
        const name = frameFileName(offset + 1);
        if (written.has(name)) {
          frames.push({ index: offset + 1, timeSeconds, path: join(input.outDir, name) });
        }
      });
    }

    return ok({
      engine: 'ffmpeg',
      folder: input.outDir,
      durationSeconds: info.data.duration,
      width: info.data.width,
      height: info.data.height,
      frameCount: timestamps.length,
      effectiveFps,
      timestamps,
      sheets,
      frames,
      labels: false,
    });
  } catch (error) {
    if (input.signal?.aborted) {
      return err({ code: 'cancelled', message: 'Frame extraction was cancelled.' });
    }
    return unavailable(reasonOf(error));
  }
}
