/**
 * Which timestamps of a video become frames, and how the frames are laid out on contact sheets.
 * Pure: the main process probes the duration, plans here, then decodes.
 */

import type { FrameExtractionOptions } from './types';

/** One contact sheet. Frames are numbered from 1; `firstFrame` and `lastFrame` are inclusive. */
export type FrameSheetPlan = {
  firstFrame: number;
  lastFrame: number;
  columns: number;
  rows: number;
};

export type FramePlan = {
  /** Seconds, ascending; frame `n` is `timestamps[n - 1]`. */
  timestamps: number[];
  /** `options.fps`, or the lower rate actually sampled when `maxFrames` thinned the frames. */
  effectiveFps: number;
  /** Empty when `options.sheet` is false. */
  sheets: FrameSheetPlan[];
};

/** The last frame is taken this far before the end: seeking to the very end yields no frame. */
export const END_MARGIN_SECONDS = 0.05;

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

function roundMs(seconds: number): number {
  return Math.round(seconds * 1000) / 1000;
}

function planSheets(frameCount: number, columns: number): FrameSheetPlan[] {
  const perSheet = columns * columns;
  const sheets: FrameSheetPlan[] = [];
  for (let first = 1; first <= frameCount; first += perSheet) {
    const last = Math.min(first + perSheet - 1, frameCount);
    sheets.push({
      firstFrame: first,
      lastFrame: last,
      columns,
      rows: Math.ceil((last - first + 1) / columns),
    });
  }
  return sheets;
}

/**
 * Rules: `startSeconds`/`endSeconds` are clamped to the video; frames are `start + i / fps` up to
 * the end of the window and never later than `duration - END_MARGIN_SECONDS`; when that gives more
 * than `maxFrames`, `maxFrames` timestamps are spread evenly over the window and `effectiveFps`
 * reports the lower rate; a sheet has at most `columns` rows. A duration that is not a positive
 * finite number plans a single frame at 0.
 */
export function planFrames(input: {
  durationSeconds: number;
  options: FrameExtractionOptions;
}): FramePlan {
  const { durationSeconds: duration, options } = input;
  const columns = Math.max(1, Math.floor(options.sheetColumns));
  const fps = options.fps;
  const maxFrames = Math.max(1, Math.floor(options.maxFrames));

  let timestamps: number[];
  let effectiveFps = fps;
  if (!Number.isFinite(duration) || duration <= 0 || !Number.isFinite(fps) || fps <= 0) {
    timestamps = [0];
  } else {
    const lastAllowed = Math.max(0, duration - END_MARGIN_SECONDS);
    const start = clamp(options.startSeconds ?? 0, 0, lastAllowed);
    const end = clamp(options.endSeconds ?? duration, start, duration);
    const lastUsable = Math.min(end, lastAllowed);
    // The epsilon keeps 2.0 * 4 from flooring to 7 through float error.
    const count = Math.floor((lastUsable - start) * fps + 1e-9) + 1;
    let step = 1 / fps;
    let frames = count;
    if (count > maxFrames) {
      frames = maxFrames;
      effectiveFps = maxFrames / (end - start);
      step = 1 / effectiveFps;
    }
    timestamps = [];
    for (let index = 0; index < frames; index += 1) {
      timestamps.push(Math.min(roundMs(start + index * step), lastAllowed));
    }
  }

  return {
    timestamps,
    effectiveFps: roundMs(effectiveFps),
    sheets: options.sheet ? planSheets(timestamps.length, columns) : [],
  };
}
