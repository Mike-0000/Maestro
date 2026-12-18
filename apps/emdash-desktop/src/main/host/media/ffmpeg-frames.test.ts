import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_FRAME_OPTIONS } from '@core/features/media-gen/api/types';
import {
  buildFramesArgs,
  buildProbeArgs,
  buildSheetArgs,
  extractFramesWithFfmpeg,
  findFfmpeg,
  parseInfoText,
  parseProbeJson,
  resetFfmpegLookup,
  type ExecFileFn,
} from './ffmpeg-frames';

const NASTY_PATH = 'C:\\Users\\me\\My Videos\\clip "1" & del *.mp4; rm -rf $(x) `y`.mp4';

describe('ffmpeg argument builders', () => {
  it('passes the video path as one array element, never through a shell', () => {
    const sheet = buildSheetArgs({
      videoPath: NASTY_PATH,
      outPath: 'C:\\out dir\\sheet-1.jpg',
      startSeconds: 1.5,
      durationSeconds: 4,
      fps: 4,
      frameWidth: 384,
      columns: 4,
      rows: 4,
    });
    const frames = buildFramesArgs({
      videoPath: NASTY_PATH,
      outPattern: 'C:\\out dir\\frame-%03d.jpg',
      startSeconds: 0,
      durationSeconds: 8,
      fps: 4,
      frameWidth: 384,
      count: 32,
    });
    const probe = buildProbeArgs(NASTY_PATH);

    for (const args of [sheet, frames, probe]) {
      expect(Array.isArray(args)).toBe(true);
      for (const arg of args) expect(typeof arg).toBe('string');
      expect(args.filter((arg) => arg.includes(NASTY_PATH))).toEqual([`file:${NASTY_PATH}`]);
    }
    expect(sheet.at(-1)).toBe('C:\\out dir\\sheet-1.jpg');
    expect(sheet).toContain('fps=4,scale=384:-2,tile=4x4:padding=4:margin=4');
    expect(sheet.slice(sheet.indexOf('-ss'), sheet.indexOf('-ss') + 4)).toEqual([
      '-ss',
      '1.500',
      '-t',
      '4.000',
    ]);
    expect(frames.at(-1)).toBe('C:\\out dir\\frame-%03d.jpg');
    expect(frames[frames.indexOf('-frames:v') + 1]).toBe('32');
  });
});

describe('parsers', () => {
  it('reads ffprobe JSON', () => {
    const json = JSON.stringify({
      streams: [{ width: 1280, height: 720 }],
      format: { duration: '8.033000' },
    });
    expect(parseProbeJson(json)).toEqual({ duration: 8.033, width: 1280, height: 720 });
    expect(parseProbeJson('not json')).toBeNull();
    expect(parseProbeJson('{"streams":[]}')).toBeNull();
  });

  it('reads ffmpeg -i stderr', () => {
    const stderr = [
      "Input #0, mov,mp4,m4a,3gp,3g2,mj2, from 'clip.mp4':",
      '  Duration: 00:01:02.50, start: 0.000000, bitrate: 1200 kb/s',
      '  Stream #0:0[0x1](und): Video: h264 (High) (avc1 / 0x31637661), yuv420p(tv, bt709), 1920x1080 [SAR 1:1 DAR 16:9], 1100 kb/s, 30 fps',
      'At least one output file must be specified',
    ].join('\n');
    expect(parseInfoText(stderr)).toEqual({ duration: 62.5, width: 1920, height: 1080 });
    expect(parseInfoText('nothing')).toBeNull();
  });
});

describe('findFfmpeg', () => {
  beforeEach(() => resetFfmpegLookup());
  afterEach(() => resetFfmpegLookup());

  it('returns null when ffmpeg does not answer, and caches the lookup', async () => {
    const exec = vi.fn<ExecFileFn>().mockRejectedValue(new Error('ENOENT'));
    expect(await findFfmpeg(exec)).toBeNull();
    expect(await findFfmpeg(exec)).toBeNull();
    expect(exec).toHaveBeenCalledTimes(1);
    expect(exec).toHaveBeenCalledWith('ffmpeg', ['-version'], expect.anything());
  });

  it('finds ffmpeg with and without ffprobe', async () => {
    const exec = vi.fn<ExecFileFn>(async (file) => {
      if (file === 'ffmpeg') return { stdout: 'ffmpeg version 7', stderr: '' };
      throw new Error('ENOENT');
    });
    expect(await findFfmpeg(exec)).toEqual({ ffmpeg: 'ffmpeg', ffprobe: null });
  });
});

describe('extractFramesWithFfmpeg', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'ffmpeg-frames-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('probes, writes one sheet per planned sheet and reports unlabelled sheets', async () => {
    const calls: { file: string; args: readonly string[] }[] = [];
    const exec: ExecFileFn = async (file, args) => {
      calls.push({ file, args });
      if (file === 'ffprobe') {
        return {
          stdout: JSON.stringify({
            streams: [{ width: 640, height: 360 }],
            format: { duration: '8.0' },
          }),
          stderr: '',
        };
      }
      const out = args.at(-1)!;
      if (out.endsWith('%03d.jpg')) {
        for (let index = 1; index <= 32; index += 1) {
          await writeFile(join(dir, `frame-${String(index).padStart(3, '0')}.jpg`), 'x');
        }
      } else {
        await writeFile(out, 'x');
      }
      return { stdout: '', stderr: '' };
    };
    const videoPath = join(dir, 'clip.mp4');

    const result = await extractFramesWithFfmpeg(
      { ffmpeg: 'ffmpeg', ffprobe: 'ffprobe' },
      {
        videoPath,
        outDir: dir,
        options: { ...DEFAULT_FRAME_OPTIONS, individualFrames: true },
        timeoutMs: 60_000,
      },
      exec
    );

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.engine).toBe('ffmpeg');
    expect(result.data.labels).toBe(false);
    expect(result.data.frameCount).toBe(32);
    expect(result.data.sheets.map((sheet) => sheet.path)).toEqual([
      join(dir, 'sheet-1.jpg'),
      join(dir, 'sheet-2.jpg'),
    ]);
    expect(result.data.frames).toHaveLength(32);
    expect(calls.map((call) => call.file)).toEqual(['ffprobe', 'ffmpeg', 'ffmpeg', 'ffmpeg']);
    const secondSheet = calls[2]!.args;
    expect(secondSheet[secondSheet.indexOf('-ss') + 1]).toBe('4.000');
    for (const call of calls) expect(call.args).toContain(`file:${videoPath}`);
  });

  it('returns frames-unavailable when ffmpeg fails', async () => {
    const exec: ExecFileFn = async (file) => {
      if (file === 'ffprobe')
        throw Object.assign(new Error('exit 1'), { stderr: 'moov atom not found' });
      return { stdout: '', stderr: '' };
    };
    const result = await extractFramesWithFfmpeg(
      { ffmpeg: 'ffmpeg', ffprobe: 'ffprobe' },
      {
        videoPath: join(dir, 'clip.mp4'),
        outDir: dir,
        options: DEFAULT_FRAME_OPTIONS,
        timeoutMs: 60_000,
      },
      exec
    );
    expect(result).toEqual({
      success: false,
      error: {
        code: 'frames-unavailable',
        message: 'ffmpeg could not extract frames (ffprobe: moov atom not found).',
      },
    });
  });

  it('refuses relative paths', async () => {
    const result = await extractFramesWithFfmpeg(
      { ffmpeg: 'ffmpeg', ffprobe: null },
      { videoPath: 'clip.mp4', outDir: dir, options: DEFAULT_FRAME_OPTIONS, timeoutMs: 1000 },
      vi.fn<ExecFileFn>()
    );
    expect(result.success).toBe(false);
  });
});
