// Adaptive near/far planes (fidelity F8). Recomputed on every camera change so the depth range
// stays tight at any zoom: far/near stays at or below about 1e5 whenever the camera is outside
// the model, which keeps depth precise even when the camera sits a ten-thousandth of the model's
// radius away from a surface. Pure: no three.js.

export type ClipPlaneInput = {
  /** Distance from the camera to the orbit target. */
  distToTarget: number;
  /** Distance from the camera to the centre of the model's bounding sphere. */
  distToCenter: number;
  /** Bounding-sphere radius of the model. */
  radius: number;
  /** Radius of everything that must stay visible: the model, or the grid when it is larger. */
  extent: number;
};

export type ClipPlanes = { near: number; far: number };

export function clipPlanes(input: ClipPlaneInput): ClipPlanes {
  const { distToTarget, distToCenter, radius, extent } = input;
  const outside = distToCenter > extent;
  let near = outside
    ? Math.max((distToCenter - extent) * 0.9, distToTarget * 0.02)
    : distToTarget * 0.02;
  near = Math.min(near, distToTarget * 0.5);
  near = Math.max(near, radius * 1e-7, 1e-9);
  const far = distToCenter + extent * 1.5;
  return { near, far };
}
