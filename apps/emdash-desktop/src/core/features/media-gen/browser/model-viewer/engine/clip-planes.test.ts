import { describe, expect, it } from 'vitest';
import { clipPlanes } from './clip-planes';

/**
 * Smallest view-space depth of any point of a sphere centred on the view axis: the point facing
 * the camera. Off-axis points are deeper, so this bounds every point in front of the camera.
 */
function nearestDepth(distToCenter: number, radius: number): number {
  return distToCenter - radius;
}

const RADIUS = 2.5;

/** Camera distances from the target, from radius × 50 down to radius × 1e-4. */
function zoomLevels(): number[] {
  const levels: number[] = [];
  for (let d = RADIUS * 50; d >= RADIUS * 1e-4; d /= 1.7) levels.push(d);
  levels.push(RADIUS * 1e-4);
  return levels;
}

describe('clipPlanes', () => {
  it('keeps every point of the sphere inside far, at every zoom', () => {
    for (const distToCenter of zoomLevels().map((d) => d + RADIUS * 0.5)) {
      const { far } = clipPlanes({
        distToTarget: distToCenter,
        distToCenter,
        radius: RADIUS,
        extent: RADIUS,
      });
      expect(far).toBeGreaterThanOrEqual(distToCenter + RADIUS);
    }
  });

  it('keeps the visible sphere beyond near when the camera is clearly outside it', () => {
    // Orbiting the centre: the target is the sphere centre.
    for (let distToCenter = RADIUS * 50; distToCenter > RADIUS * 1.05; distToCenter /= 1.1) {
      const { near } = clipPlanes({
        distToTarget: distToCenter,
        distToCenter,
        radius: RADIUS,
        extent: RADIUS,
      });
      expect(near).toBeLessThanOrEqual(nearestDepth(distToCenter, RADIUS));
    }
  });

  it('keeps near below the distance to the target at every zoom', () => {
    // Zooming onto a surface point: the target sits on the sphere, the camera above it.
    for (const distToTarget of zoomLevels()) {
      for (const distToCenter of [RADIUS + distToTarget, Math.max(RADIUS - distToTarget, 0)]) {
        const { near, far } = clipPlanes({
          distToTarget,
          distToCenter,
          radius: RADIUS,
          extent: RADIUS,
        });
        expect(near).toBeGreaterThan(0);
        expect(near).toBeLessThan(distToTarget);
        expect(near).toBeLessThanOrEqual(distToTarget * 0.5);
        expect(far).toBeGreaterThan(near);
      }
    }
  });

  it('keeps far/near at or below 1e5 whenever the camera is outside the sphere', () => {
    for (const distToTarget of zoomLevels()) {
      // Target anywhere inside the sphere: from the near surface to the far side.
      for (const targetDepth of [0, 0.5, 1, 2]) {
        const distToCenter = RADIUS + distToTarget - targetDepth * RADIUS;
        if (distToCenter <= RADIUS) continue;
        const { near, far } = clipPlanes({
          distToTarget,
          distToCenter,
          radius: RADIUS,
          extent: RADIUS,
        });
        expect(far / near).toBeLessThanOrEqual(1e5);
      }
    }
  });

  it('uses the larger extent (the grid) for far', () => {
    const { far } = clipPlanes({ distToTarget: 10, distToCenter: 10, radius: 1, extent: 4 });
    expect(far).toBe(16);
  });

  it('never returns a non-positive near', () => {
    const { near } = clipPlanes({ distToTarget: 0, distToCenter: 0, radius: 0, extent: 0 });
    expect(near).toBeGreaterThan(0);
  });
});
