import { describe, expect, it } from 'vitest';
import {
  defaultPose,
  fitFovRadians,
  frameDistance,
  framePose,
  gridLayout,
  niceCeil,
  orbitDirection,
} from './camera-fit';

describe('camera-fit', () => {
  it('fits on the smaller field of view', () => {
    const vertical = (35 * Math.PI) / 180;
    expect(fitFovRadians(35, 2)).toBeCloseTo(vertical);
    expect(fitFovRadians(35, 0.5)).toBeLessThan(vertical);
  });

  it('frames a sphere with a 10% margin', () => {
    const fov = (35 * Math.PI) / 180;
    expect(frameDistance(1, 35, 16 / 9)).toBeCloseTo((1 / Math.sin(fov / 2)) * 1.1);
    // A portrait view needs more distance.
    expect(frameDistance(1, 35, 0.5)).toBeGreaterThan(frameDistance(1, 35, 16 / 9));
  });

  it('starts 35° round from the front (+Z) towards +X and 20° up', () => {
    const [x, y, z] = orbitDirection(35, 20);
    expect(Math.hypot(x, y, z)).toBeCloseTo(1);
    expect(x).toBeGreaterThan(0);
    expect(z).toBeGreaterThan(x);
    expect(Math.asin(y)).toBeCloseTo((20 * Math.PI) / 180);
    expect(Math.atan2(x, z)).toBeCloseTo((35 * Math.PI) / 180);
  });

  it('places the default pose around the centre at the framing distance', () => {
    const pose = defaultPose([10, 0, 0], 2, 1.5);
    expect(pose.target).toEqual([10, 0, 0]);
    const d = Math.hypot(pose.position[0] - 10, pose.position[1], pose.position[2]);
    expect(d).toBeCloseTo(frameDistance(2, 35, 1.5));
  });

  it('keeps the viewing direction when framing', () => {
    const pose = framePose([0, 0, 100], [0, 0, 0], [0, 0, 0], 1, 1);
    expect(pose.position[0]).toBeCloseTo(0);
    expect(pose.position[1]).toBeCloseTo(0);
    expect(pose.position[2]).toBeCloseTo(frameDistance(1, 35, 1));
  });

  it('rounds up to 1-2-5 steps', () => {
    expect(niceCeil(0.2)).toBeCloseTo(0.2);
    expect(niceCeil(0.21)).toBeCloseTo(0.5);
    expect(niceCeil(3)).toBe(5);
    expect(niceCeil(5.01)).toBe(10);
    expect(niceCeil(17)).toBe(20);
    expect(niceCeil(0)).toBe(1);
  });

  it('sizes the grid from 4 × radius with 20 squares', () => {
    expect(gridLayout(0.5)).toEqual({ size: 2, divisions: 20, square: 0.1 });
    expect(gridLayout(3).size).toBe(20);
  });
});
