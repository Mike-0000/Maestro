// Types shared by the 3D model viewer, its engine, the poster renderer and the review board.
// This file must never import `three` (not even as a type-only import of runtime values), so
// the board can import it without pulling three.js into the main renderer chunk.
import type { Ref } from 'react';

export type ModelFormat = 'glb' | 'gltf';
export type Vec3 = readonly [number, number, number];

export type ModelSource = {
  /** Object URL of the .glb or .gltf file (owned by the board store). */
  readonly url: string;
  readonly format: ModelFormat;
  readonly name: string;
  readonly bytes: number;
  /** Object URL for a URI the file refers to; rejects with an Error whose message is a sentence. */
  readonly resolvePart: (uri: string) => Promise<string>;
};

/** Model space: the file's own coordinates (glTF axes, Y up, metres), re-centring undone. */
export type ViewCamera = {
  readonly position: Vec3;
  readonly target: Vec3;
  readonly fovDeg: number;
};
export type CapturedView = { readonly png: Blob; readonly camera: ViewCamera };

export type ModelViewerHandle = {
  captureView(): Promise<CapturedView>;
  frame(): void;
  resetView(): void;
};

export type ModelViewerProps = {
  source: ModelSource;
  /** For the canvas's accessible name. */
  label: string;
  ref?: Ref<ModelViewerHandle>;
  className?: string;
};

export type ModelPosterRequest = { source: ModelSource; width: number; height: number };
export type RenderModelPoster = (request: ModelPosterRequest) => Promise<Blob>;

/**
 * Blender numpad views in glTF space (Y up): front = camera on +Z looking −Z (Blender −Y),
 * right = camera on +X, top = camera on +Y. `opposite` gives back, left and bottom.
 */
export type ViewDirection = 'front' | 'right' | 'top';

export type DisplayMode = 'shaded' | 'base-color' | 'clay' | 'normals' | 'uv-checker';
export type ToneMappingChoice = 'neutral' | 'agx' | 'none';
export type BackgroundChoice = 'dark' | 'grey' | 'light' | 'checker';
export type EnvironmentChoice = 'studio' | 'flat';

export type ViewerSettings = {
  display: DisplayMode;
  wireframe: boolean;
  showTexels: boolean;
  toneMapping: ToneMappingChoice;
  exposureStops: number;
  environment: EnvironmentChoice;
  lightAngleDeg: number;
  modelLights: boolean;
  background: BackgroundChoice;
  grid: boolean;
  supersample: boolean;
};

export type TextureReport = {
  readonly name: string;
  readonly slots: readonly string[];
  readonly width: number;
  readonly height: number;
  /** 'PNG' | 'JPEG' | 'WebP' | 'AVIF' | 'KTX2 → BC7' | … */
  readonly sourceFormat: string;
  readonly colorSpace: 'sRGB' | 'Linear';
  /** 'Trilinear, 16× anisotropic' | 'Nearest' | … */
  readonly filtering: string;
  readonly bitDepth: 8 | 16 | null;
  readonly downscaledTo: { width: number; height: number } | null;
};

export type ModelStats = {
  readonly fileBytes: number;
  readonly format: ModelFormat;
  readonly triangles: number;
  readonly vertices: number;
  readonly meshes: number;
  readonly materials: number;
  readonly drawCalls: number;
  readonly sizeMeters: Vec3;
  readonly textures: readonly TextureReport[];
  readonly estimatedTextureBytes: number;
  readonly animations: readonly { name: string; durationSeconds: number }[];
  readonly variants: readonly string[];
  readonly hasModelLights: boolean;
  readonly extensionsUsed: readonly string[];
  readonly gridSquareMeters: number;
  readonly gpu: {
    readonly renderer: string;
    readonly maxTextureSize: number;
    readonly maxAnisotropy: number;
    readonly reversedDepth: boolean;
    readonly drawingBuffer: readonly [number, number];
    readonly pixelRatio: number;
  };
};

export type ViewerStatus =
  | { readonly kind: 'loading'; readonly phase: 'reading' | 'decoding' | 'uploading' }
  | { readonly kind: 'ready' }
  | { readonly kind: 'error'; readonly message: string }
  | { readonly kind: 'context-lost' };

export type AnimationSnapshot = {
  readonly clips: readonly string[];
  /** Index into clips. */
  readonly active: number;
  readonly playing: boolean;
  /** Published at most 10 times a second. */
  readonly time: number;
  readonly duration: number;
  readonly speed: number;
};

export type ViewerSnapshot = {
  readonly status: ViewerStatus;
  readonly settings: ViewerSettings;
  readonly stats: ModelStats | null;
  /** Null when the file has no clips. */
  readonly animation: AnimationSnapshot | null;
  readonly activeVariant: string | null;
  readonly warnings: readonly string[];
};
