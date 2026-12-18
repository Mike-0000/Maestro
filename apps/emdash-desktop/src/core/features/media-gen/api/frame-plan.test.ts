import { describe, expect, it } from 'vitest';
import { END_MARGIN_SECONDS, planFrames } from './frame-plan';
import { DEFAULT_FRAME_OPTIONS, type FrameExtractionOptions } from './types';

function options(overrides: Partial<FrameExtractionOptions> = {}): FrameExtractionOptions {
  return { ...DEFAULT_FRAME_OPTIONS, ...overrides };
}

describe('planFrames', () => {
  it('samples 8 s at 4 fps into 32 frames on two 4x4 sheets', () => {
    const plan = planFrames({ durationSeconds: 8, options: options() });

    expect(plan.timestamps).toHaveLength(32);
    expect(plan.timestamps[0]).toBe(0);
    expect(plan.timestamps[1]).toBe(0.25);
    expect(plan.timestamps[31]).toBe(7.75);
    expect(plan.effectiveFps).toBe(4);
    expect(plan.sheets).toEqual([
      { firstFrame: 1, lastFrame: 16, columns: 4, rows: 4 },
      { firstFrame: 17, lastFrame: 32, columns: 4, rows: 4 },
    ]);
  });

  it('thins 60 s at 4 fps evenly to 32 frames and reports the lower rate', () => {
    const plan = planFrames({ durationSeconds: 60, options: options() });

    expect(plan.timestamps).toHaveLength(32);
    expect(plan.effectiveFps).toBeCloseTo(0.533, 3);
    const gaps = plan.timestamps.slice(1).map((time, index) => time - plan.timestamps[index]!);
    for (const gap of gaps) expect(gap).toBeCloseTo(1.875, 3);
    expect(plan.timestamps[0]).toBe(0);
    expect(plan.timestamps.at(-1)).toBeLessThan(60);
  });

  it('keeps to the start and end window', () => {
    const plan = planFrames({
      durationSeconds: 10,
      options: options({ startSeconds: 2, endSeconds: 4, fps: 2 }),
    });

    expect(plan.timestamps).toEqual([2, 2.5, 3, 3.5, 4]);
    expect(plan.effectiveFps).toBe(2);
    expect(plan.sheets).toEqual([{ firstFrame: 1, lastFrame: 5, columns: 4, rows: 2 }]);
  });

  it('clamps a window that runs past the end of the video', () => {
    const plan = planFrames({
      durationSeconds: 3,
      options: options({ startSeconds: 2, endSeconds: 99, fps: 1 }),
    });

    expect(plan.timestamps).toEqual([2]);

    const late = planFrames({
      durationSeconds: 3,
      options: options({ startSeconds: 50 }),
    });
    expect(late.timestamps).toEqual([3 - END_MARGIN_SECONDS]);
  });

  it('plans a 0.4 s clip', () => {
    const plan = planFrames({ durationSeconds: 0.4, options: options() });

    expect(plan.timestamps).toEqual([0, 0.25]);
    expect(plan.sheets).toEqual([{ firstFrame: 1, lastFrame: 2, columns: 4, rows: 1 }]);
  });

  it('never puts the last timestamp at or past the end', () => {
    for (const duration of [0.04, 1, 2.5, 7.999, 8, 8.03, 33.3]) {
      for (const fps of [0.5, 1, 4, 30]) {
        const plan = planFrames({ durationSeconds: duration, options: options({ fps }) });
        expect(plan.timestamps.at(-1)).toBeLessThan(duration);
        expect(plan.timestamps.length).toBeLessThanOrEqual(32);
        expect([...plan.timestamps].sort((a, b) => a - b)).toEqual(plan.timestamps);
      }
    }
  });

  it('caps rows at the column count and lays out a partial last sheet', () => {
    const plan = planFrames({
      durationSeconds: 20,
      options: options({ fps: 1, maxFrames: 120, sheetColumns: 3 }),
    });

    expect(plan.timestamps).toHaveLength(20);
    expect(plan.sheets).toEqual([
      { firstFrame: 1, lastFrame: 9, columns: 3, rows: 3 },
      { firstFrame: 10, lastFrame: 18, columns: 3, rows: 3 },
      { firstFrame: 19, lastFrame: 20, columns: 3, rows: 1 },
    ]);
  });

  it('plans no sheets when sheets are off', () => {
    const plan = planFrames({
      durationSeconds: 8,
      options: options({ sheet: false, individualFrames: true }),
    });

    expect(plan.sheets).toEqual([]);
    expect(plan.timestamps).toHaveLength(32);
  });

  it('plans one frame at 0 when the duration is unknown', () => {
    for (const duration of [Number.NaN, Number.POSITIVE_INFINITY, 0, -1]) {
      expect(planFrames({ durationSeconds: duration, options: options() }).timestamps).toEqual([0]);
    }
  });
});
