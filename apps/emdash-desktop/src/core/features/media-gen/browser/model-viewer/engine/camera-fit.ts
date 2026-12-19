// Camera framing and grid sizing (section 3 of the viewer plan). Pure: no three.js, so the maths
// is unit-tested in the node project.
import type { Vec3 } from '../types';

/** Vertical field of view of the viewer and poster camera, in degrees. */
export const VIEW_FOV_DEG = 35;
/** Default azimuth, measured from +Z (glTF front, Blender's front view) towards +X. */
export const VIEW_AZIMUTH_DEG = 35;
/** Default elevation above the horizon. */
export const VIEW_ELEVATION_DEG = 20;
/** Margin around the bounding sphere when framing. */
const FRAME_MARGIN = 1.1;
/** Divisions of the floor grid. */
export const GRID_DIVISIONS = 20;

const DEG = Math.PI / 180;

/** The smaller of the vertical and horizontal field of view, in radians. */
export function fitFovRadians(verticalFovDeg: number, aspect: number): number {
  const vertical = verticalFovDeg * DEG;
  const horizontal = 2 * Math.atan(Math.tan(vertical / 2) * Math.max(aspect, 1e-6));
  return Math.min(vertical, horizontal);
}

/** Distance from the sphere centre at which a sphere of `radius` fits the view with a margin. */
export function frameDistance(radius: number, verticalFovDeg: number, aspect: number): number {
  const fov = fitFovRadians(verticalFovDeg, aspect);
  return (radius / Math.sin(fov / 2)) * FRAME_MARGIN;
}

/** Unit direction from the target towards the camera for an azimuth and elevation. */
export function orbitDirection(azimuthDeg: number, elevationDeg: number): Vec3 {
  const az = azimuthDeg * DEG;
  const el = elevationDeg * DEG;
  return [Math.sin(az) * Math.cos(el), Math.sin(el), Math.cos(az) * Math.cos(el)];
}

export type CameraPose = { readonly position: Vec3; readonly target: Vec3 };

/** The initial and "Reset view" pose: 35° azimuth from the front, 20° up, sphere framed. */
export function defaultPose(center: Vec3, radius: number, aspect: number): CameraPose {
  const distance = frameDistance(radius, VIEW_FOV_DEG, aspect);
  const dir = orbitDirection(VIEW_AZIMUTH_DEG, VIEW_ELEVATION_DEG);
  return {
    position: [
      center[0] + dir[0] * distance,
      center[1] + dir[1] * distance,
      center[2] + dir[2] * distance,
    ],
    target: center,
  };
}

/** "Frame": keep the current viewing direction, re-target the centre and fit the sphere. */
export function framePose(
  cameraPosition: Vec3,
  cameraTarget: Vec3,
  center: Vec3,
  radius: number,
  aspect: number
): CameraPose {
  let dir: Vec3 = [
    cameraPosition[0] - cameraTarget[0],
    cameraPosition[1] - cameraTarget[1],
    cameraPosition[2] - cameraTarget[2],
  ];
  const length = Math.hypot(dir[0], dir[1], dir[2]);
  dir =
    length > 0 && Number.isFinite(length)
      ? [dir[0] / length, dir[1] / length, dir[2] / length]
      : orbitDirection(VIEW_AZIMUTH_DEG, VIEW_ELEVATION_DEG);
  const distance = frameDistance(radius, VIEW_FOV_DEG, aspect);
  return {
    position: [
      center[0] + dir[0] * distance,
      center[1] + dir[1] * distance,
      center[2] + dir[2] * distance,
    ],
    target: center,
  };
}

/** Smallest 1-2-5 step (…, 0.1, 0.2, 0.5, 1, 2, 5, 10, …) at or above `value`. */
export function niceCeil(value: number): number {
  if (!(value > 0) || !Number.isFinite(value)) return 1;
  const exponent = Math.floor(Math.log10(value));
  const base = 10 ** exponent;
  for (const step of [1, 2, 5, 10]) {
    // A tiny tolerance keeps exact steps (e.g. 0.2) from rounding up through float error.
    if (step * base >= value * (1 - 1e-9)) return step * base;
  }
  return 10 * base;
}

export type GridLayout = {
  readonly size: number;
  readonly divisions: number;
  readonly square: number;
};

/** The floor grid: 4 × radius rounded up to a 1-2-5 step, in GRID_DIVISIONS squares. */
export function gridLayout(radius: number): GridLayout {
  const size = niceCeil(4 * radius);
  return { size, divisions: GRID_DIVISIONS, square: size / GRID_DIVISIONS };
}
