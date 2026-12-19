/**
 * What counts as an image or a video, how ids are formed, and how a path is stored in a sidecar.
 * Pure string work: whether a path may be read is decided in the main process.
 */

import {
  IMAGE_EXTENSIONS,
  MODEL_EXTENSIONS,
  MODEL_PART_EXTENSIONS,
  VIDEO_EXTENSIONS,
  type AssetKind,
  type MediaKind,
} from './types';

/** What a file is to this slice: a review asset, or a file a .gltf refers to. */
export type FileKind = AssetKind | 'model-part';

const MIME_TYPES: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.bin': 'application/octet-stream',
  '.ktx2': 'image/ktx2',
};

/** The file name of a path written with either separator. */
export function fileNameOf(path: string): string {
  return (
    path
      .split(/[\\/]/u)
      .filter((segment) => segment.length > 0)
      .at(-1) ?? path
  );
}

/** The lower-case extension with its dot, or '' when the file name has none. */
function extensionOf(path: string): string {
  const name = fileNameOf(path.trim());
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot).toLowerCase() : '';
}

/** Image or video by extension, case insensitive; null for anything else. */
export function mediaKindOfPath(path: string): MediaKind | null {
  const extension = extensionOf(path);
  if (!extension) return null;
  if ((IMAGE_EXTENSIONS as readonly string[]).includes(extension)) return 'image';
  if ((VIDEO_EXTENSIONS as readonly string[]).includes(extension)) return 'video';
  return null;
}

/** Image, video, 3D model or model part (.bin, .ktx2) by extension; null for anything else. */
export function fileKindOfPath(path: string): FileKind | null {
  const extension = extensionOf(path);
  if (!extension) return null;
  if ((MODEL_EXTENSIONS as readonly string[]).includes(extension)) return 'model';
  if ((MODEL_PART_EXTENSIONS as readonly string[]).includes(extension)) return 'model-part';
  return mediaKindOfPath(path);
}

/** What a review item at this path would be; null for model parts and anything else. */
export function assetKindOfPath(path: string): AssetKind | null {
  const kind = fileKindOfPath(path);
  return kind === 'model-part' ? null : kind;
}

/** The MIME type of a media file by extension; null when it is not media. */
export function mimeTypeOfPath(path: string): string | null {
  return MIME_TYPES[extensionOf(path)] ?? null;
}

/** `yyyymmdd` of a date, in UTC. */
function dayStamp(now: Date): string {
  const year = String(now.getUTCFullYear()).padStart(4, '0');
  const month = String(now.getUTCMonth() + 1).padStart(2, '0');
  const day = String(now.getUTCDate()).padStart(2, '0');
  return `${year}${month}${day}`;
}

/** `g-<yyyymmdd>-<hex>`; `hex` is six random hex digits (`randomBytes(3)`). */
export function newGenerationId(now: Date, hex: string): string {
  return `g-${dayStamp(now)}-${hex.toLowerCase()}`;
}

/** `r-<yyyymmdd>-<hex>`; `hex` is six random hex digits (`randomBytes(3)`). */
export function newReviewId(now: Date, hex: string): string {
  return `r-${dayStamp(now)}-${hex.toLowerCase()}`;
}

function looksWindows(path: string): boolean {
  return /^[a-z]:/iu.test(path) || path.includes('\\');
}

function withoutTrailingSlashes(path: string): string {
  return path.replace(/\/+$/u, '');
}

/**
 * How a sidecar stores a path: relative to the workspace with forward slashes when the file is
 * inside it, else the absolute path unchanged. Windows paths compare case-insensitively.
 */
export function toStoredPath(workspacePath: string, absolute: string): string {
  const root = withoutTrailingSlashes(workspacePath.replace(/\\/gu, '/'));
  const target = absolute.replace(/\\/gu, '/');
  if (!root) return absolute;
  const ignoreCase = looksWindows(workspacePath) || looksWindows(absolute);
  const prefix = `${root}/`;
  const inside = ignoreCase
    ? target.toLowerCase().startsWith(prefix.toLowerCase())
    : target.startsWith(prefix);
  if (!inside) return absolute;
  const relative = target.slice(prefix.length).replace(/^\/+/u, '');
  if (!relative) return absolute;
  if (relative.split('/').some((segment) => segment === '..')) return absolute;
  return relative;
}
