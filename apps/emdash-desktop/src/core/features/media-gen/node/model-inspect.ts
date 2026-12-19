import { open, readFile } from 'node:fs/promises';
import { err, ok, type Result } from '@emdash/shared';
import {
  describeGltf,
  GLB_PREFIX_BYTES,
  readGlbJson,
  readGlbPrefix,
  uriForMessage,
} from '../api/gltf-refs';
import { fileNameOf } from '../api/media-paths';
import {
  MAX_GLTF_INSPECT_BYTES,
  MAX_MODEL_TOTAL_BYTES,
  type MediaError,
  type ModelInfo,
} from '../api/types';
import type { LocatedMedia, LocatePart } from './ports';

/**
 * Checks a 3D model an agent presents, so the developer never opens a file the viewer cannot
 * show: a GLB must have a glTF 2 header and a JSON chunk; the JSON must be glTF 2.0; every
 * extension it requires must be one the viewer renders; and every file it refers to must resolve
 * inside the allowed folders, with the model and its distinct parts within MAX_MODEL_TOTAL_BYTES
 * together. Returns the model's counts and total size for the board.
 *
 * Bounded work in the main process: a GLB is read by its 20-byte prefix and JSON chunk only, and
 * JSON over MAX_GLTF_INSPECT_BYTES is not parsed (the model is then presented without
 * `modelInfo`; the viewer still resolves each part through `locatePart`).
 */
export async function inspectModel(
  located: LocatedMedia,
  locatePart: LocatePart
): Promise<Result<{ modelInfo?: ModelInfo }, MediaError>> {
  const name = fileNameOf(located.path);
  const format = name.toLowerCase().endsWith('.glb') ? 'glb' : 'gltf';
  const json = format === 'glb' ? await readGlb(located) : await readGltf(located);
  if (!json.success) return json;
  if (json.data === undefined) return ok({});

  const described = describeGltf(json.data.value, format);
  if (!described.success)
    return invalid(`${name} is not a model the viewer can show: ${described.error}`);
  const summary = described.data;
  if (summary.unsupportedRequired.length > 0) {
    return invalid(
      `${name} requires glTF extensions the viewer cannot show: ${summary.unsupportedRequired.join(', ')}. Export it without them (in Blender: File > Export > glTF 2.0).`
    );
  }
  // Two spellings of one file (`a b.png`, `a%20b.png`) count once: keyed by the resolved path.
  const parts = new Map<string, number>();
  let totalBytes = located.size;
  for (const uri of summary.externalUris) {
    const part = await locatePart(uri);
    if (!part.success) {
      return err({
        code: part.error.code,
        message: `${uriForMessage(uri)}, which this model refers to: ${part.error.message}`,
      });
    }
    if (parts.has(part.data.path)) continue;
    parts.set(part.data.path, part.data.size);
    totalBytes += part.data.size;
    if (totalBytes > MAX_MODEL_TOTAL_BYTES) {
      return invalid(
        `${name} and the files it refers to are over ${megabytes(MAX_MODEL_TOTAL_BYTES)} together; the viewer shows models up to ${megabytes(MAX_MODEL_TOTAL_BYTES)} in total.`
      );
    }
  }
  return ok({
    modelInfo: {
      format: summary.format,
      triangles: summary.triangles,
      vertices: summary.vertices,
      meshes: summary.meshes,
      materials: summary.materials,
      textures: summary.textures,
      animations: summary.animations,
      variants: summary.variants,
      extensionsUsed: summary.extensionsUsed,
      totalBytes,
    },
  });
}

function megabytes(bytes: number): string {
  return `${Math.round((bytes / (1024 * 1024)) * 10) / 10} MB`;
}

/** The parsed JSON, or undefined when it is too large to inspect. */
type JsonRead = Result<{ value: unknown } | undefined, MediaError>;

function invalid(message: string): Result<never, MediaError> {
  return err({ code: 'invalid-model', message });
}

async function readGlb(located: LocatedMedia): Promise<JsonRead> {
  const name = fileNameOf(located.path);
  if (located.size < GLB_PREFIX_BYTES) {
    return invalid(`${name} is too short to be a binary glTF (.glb).`);
  }
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(located.path, 'r');
  } catch {
    return err({ code: 'unreadable', message: `${located.path} could not be read.` });
  }
  try {
    const prefix = new Uint8Array(GLB_PREFIX_BYTES);
    await readFully(handle, prefix, 0);
    const header = readGlbPrefix(prefix);
    if (!header.success) return invalid(`${name} is not a valid binary glTF: ${header.error}`);
    if (header.data.totalBytes > located.size) {
      return invalid(
        `${name} is not a valid binary glTF: the file is shorter than its header says.`
      );
    }
    if (header.data.jsonBytes > MAX_GLTF_INSPECT_BYTES) return ok(undefined);
    const bytes = new Uint8Array(GLB_PREFIX_BYTES + header.data.jsonBytes);
    bytes.set(prefix, 0);
    await readFully(handle, bytes.subarray(GLB_PREFIX_BYTES), GLB_PREFIX_BYTES);
    const json = readGlbJson(bytes);
    if (!json.success) return invalid(`${name} is not a valid binary glTF: ${json.error}`);
    return ok({ value: json.data.json });
  } catch {
    return err({ code: 'unreadable', message: `${located.path} could not be read.` });
  } finally {
    await handle.close().catch(() => undefined);
  }
}

async function readGltf(located: LocatedMedia): Promise<JsonRead> {
  if (located.size > MAX_GLTF_INSPECT_BYTES) return ok(undefined);
  let text: string;
  try {
    text = new TextDecoder('utf-8').decode(await readFile(located.path));
  } catch {
    return err({ code: 'unreadable', message: `${located.path} could not be read.` });
  }
  try {
    return ok({ value: JSON.parse(text) as unknown });
  } catch {
    return invalid(`${fileNameOf(located.path)} is not valid glTF JSON.`);
  }
}

/** Fills `target` from `position`; throws when the file ends first. */
async function readFully(
  handle: Awaited<ReturnType<typeof open>>,
  target: Uint8Array,
  position: number
): Promise<void> {
  let offset = 0;
  while (offset < target.byteLength) {
    const { bytesRead } = await handle.read(
      target,
      offset,
      target.byteLength - offset,
      position + offset
    );
    if (bytesRead === 0) throw new Error('Unexpected end of file.');
    offset += bytesRead;
  }
}
