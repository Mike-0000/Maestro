/**
 * Reading what a glTF 2.0 file says about itself: the GLB container, counts for the board, the
 * files it refers to and the extensions it needs. Pure: used by the main process when an agent
 * presents a model and by the viewer when it loads one. Whether a referenced file may be read is
 * decided in the main process.
 */

import { err, ok, type Result } from '@emdash/shared';
import type { ModelInfo } from './types';

/**
 * glTF extensions the viewer (three.js r187 GLTFLoader plus our own variant switching) renders.
 * A model that requires anything else is refused when it is presented.
 */
export const VIEWER_SUPPORTED_EXTENSIONS: readonly string[] = [
  'KHR_draco_mesh_compression',
  'KHR_lights_punctual',
  'KHR_materials_anisotropy',
  'KHR_materials_clearcoat',
  'KHR_materials_diffuse_roughness',
  'KHR_materials_dispersion',
  'KHR_materials_emissive_strength',
  'KHR_materials_ior',
  'KHR_materials_iridescence',
  'KHR_materials_sheen',
  'KHR_materials_specular',
  'KHR_materials_transmission',
  'KHR_materials_unlit',
  'KHR_materials_variants',
  'KHR_materials_volume',
  'KHR_mesh_quantization',
  'KHR_meshopt_compression',
  'EXT_meshopt_compression',
  'KHR_texture_basisu',
  'KHR_texture_transform',
  'EXT_materials_bump',
  'EXT_mesh_gpu_instancing',
  'EXT_texture_webp',
  'EXT_texture_avif',
];

const GLB_MAGIC = 0x46546c67; // 'glTF'
const GLB_HEADER_BYTES = 12;
/** The 12-byte header plus the first chunk's length and type. */
export const GLB_PREFIX_BYTES = 20;
const CHUNK_JSON = 0x4e4f534a; // 'JSON'
const MAX_LISTED = 50;
/** The most distinct files a model may refer to; above this it is refused. */
export const MAX_EXTERNAL_URIS = 4096;
const MAX_URI_IN_MESSAGE = 200;

function view(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/** Header only: true when the 12-byte header is a glTF 2 binary. */
export function isGlbHeader(bytes: Uint8Array): boolean {
  if (bytes.byteLength < GLB_HEADER_BYTES) return false;
  const data = view(bytes);
  return data.getUint32(0, true) === GLB_MAGIC && data.getUint32(4, true) === 2;
}

/**
 * The first 20 bytes of a GLB: the declared file length and the JSON chunk's length. Lets the main
 * process read only the JSON chunk of a large file.
 */
export function readGlbPrefix(
  bytes: Uint8Array
): Result<{ totalBytes: number; jsonBytes: number }, string> {
  if (bytes.byteLength < GLB_PREFIX_BYTES) {
    return err('The file is too short to be a binary glTF (.glb).');
  }
  const data = view(bytes);
  if (data.getUint32(0, true) !== GLB_MAGIC) {
    return err('The file does not start with the binary glTF signature ("glTF").');
  }
  const version = data.getUint32(4, true);
  if (version !== 2) {
    return err(`The file is binary glTF version ${version}; the viewer reads glTF 2.0.`);
  }
  const totalBytes = data.getUint32(8, true);
  const jsonBytes = data.getUint32(12, true);
  if (data.getUint32(16, true) !== CHUNK_JSON) {
    return err('The binary glTF does not start with a JSON chunk.');
  }
  if (jsonBytes === 0 || GLB_PREFIX_BYTES + jsonBytes > totalBytes) {
    return err('The binary glTF has a JSON chunk length that does not fit the file.');
  }
  return ok({ totalBytes, jsonBytes });
}

/** The JSON chunk of a GLB, parsed. `bytes` may be the whole file or its prefix plus JSON chunk. */
export function readGlbJson(
  bytes: Uint8Array
): Result<{ json: unknown; jsonBytes: number }, string> {
  const prefix = readGlbPrefix(bytes);
  if (!prefix.success) return prefix;
  const { jsonBytes } = prefix.data;
  if (bytes.byteLength < GLB_PREFIX_BYTES + jsonBytes) {
    return err('The binary glTF ends inside its JSON chunk.');
  }
  const chunk = bytes.subarray(GLB_PREFIX_BYTES, GLB_PREFIX_BYTES + jsonBytes);
  try {
    const json: unknown = JSON.parse(new TextDecoder('utf-8').decode(chunk));
    return ok({ json, jsonBytes });
  } catch {
    return err('The JSON chunk of the binary glTF is not valid JSON.');
  }
}

export type GltfSummary = ModelInfo & {
  version: string;
  /** As written, de-duplicated, data: excluded. */
  externalUris: string[];
  extensionsRequired: string[];
  unsupportedRequired: string[];
  unsupportedUsed: string[];
};

type Json = Record<string, unknown>;

function isRecord(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function records(value: unknown): Json[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

function strings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string')
    : [];
}

/** An accessor count: 0 for junk, null for an integer too large to be real. */
function count(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) return 0;
  return Number.isSafeInteger(value) ? value : null;
}

const IMPLAUSIBLE_COUNTS =
  'The glTF JSON gives accessor counts too large to be real, so it is not a usable model.';

function countOf(list: unknown): number {
  return Array.isArray(list) ? list.length : 0;
}

function isDataUri(uri: string): boolean {
  return /^data:/iu.test(uri.trim());
}

/** Counts and references of a parsed glTF 2.0 document; refuses anything that is not one. */
export function describeGltf(json: unknown, format: 'glb' | 'gltf'): Result<GltfSummary, string> {
  if (!isRecord(json)) return err('The glTF JSON is not an object.');
  const asset = json.asset;
  if (!isRecord(asset) || typeof asset.version !== 'string') {
    return err('The glTF JSON has no asset.version, so it is not a glTF file.');
  }
  const version = asset.version;
  if (!version.startsWith('2')) {
    return err(`The file is glTF ${version}; the viewer reads glTF 2.0.`);
  }

  const accessors = Array.isArray(json.accessors) ? json.accessors : [];
  let implausible = false;
  const accessorCount = (index: unknown): number | null => {
    if (typeof index !== 'number' || !Number.isInteger(index)) return null;
    const accessor: unknown = accessors[index];
    if (!isRecord(accessor)) return null;
    const value = count(accessor.count);
    if (value === null) implausible = true;
    return value ?? 0;
  };

  let triangles = 0;
  let vertices = 0;
  const meshes = records(json.meshes);
  for (const mesh of meshes) {
    for (const primitive of records(mesh.primitives)) {
      const attributes = isRecord(primitive.attributes) ? primitive.attributes : {};
      const positions = accessorCount(attributes.POSITION) ?? 0;
      vertices += positions;
      const elements = accessorCount(primitive.indices) ?? positions;
      const mode = primitive.mode === undefined ? 4 : primitive.mode;
      if (mode === 4) triangles += Math.floor(elements / 3);
      else if (mode === 5 || mode === 6) triangles += Math.max(0, elements - 2);
    }
  }
  // Each count is a safe integer; their sums must be too, or the stored item would not parse.
  if (implausible || !Number.isSafeInteger(triangles) || !Number.isSafeInteger(vertices)) {
    return err(IMPLAUSIBLE_COUNTS);
  }

  const externalUris = new Set<string>();
  for (const entry of [...records(json.buffers), ...records(json.images)]) {
    const uri = entry.uri;
    if (typeof uri !== 'string' || isDataUri(uri)) continue;
    externalUris.add(uri);
    if (externalUris.size > MAX_EXTERNAL_URIS) {
      return err(
        `This model refers to more than ${MAX_EXTERNAL_URIS} files; the viewer loads models that refer to up to ${MAX_EXTERNAL_URIS}.`
      );
    }
  }

  const extensions = isRecord(json.extensions) ? json.extensions : {};
  const variantsExtension = extensions.KHR_materials_variants;
  const variants = isRecord(variantsExtension)
    ? records(variantsExtension.variants).map((variant, index) =>
        typeof variant.name === 'string' ? variant.name : `Variant ${index + 1}`
      )
    : [];
  const animations = records(json.animations).map((animation, index) =>
    typeof animation.name === 'string' && animation.name ? animation.name : `#${index}`
  );

  const extensionsUsed = strings(json.extensionsUsed);
  const extensionsRequired = strings(json.extensionsRequired);
  const supported = (name: string) => VIEWER_SUPPORTED_EXTENSIONS.includes(name);

  return ok({
    format,
    version,
    triangles,
    vertices,
    meshes: meshes.length,
    materials: countOf(json.materials),
    textures: countOf(json.textures),
    animations: animations.slice(0, MAX_LISTED),
    variants: variants.slice(0, MAX_LISTED),
    extensionsUsed: extensionsUsed.slice(0, MAX_LISTED),
    externalUris: [...externalUris],
    extensionsRequired,
    unsupportedRequired: extensionsRequired.filter((name) => !supported(name)),
    unsupportedUsed: extensionsUsed.filter((name) => !supported(name)),
  });
}

/** A URI for a sentence: shortened when very long. */
export function uriForMessage(uri: string): string {
  return uri.length > MAX_URI_IN_MESSAGE ? `${uri.slice(0, MAX_URI_IN_MESSAGE)}…` : uri;
}

const SCHEME = /^([a-z][a-z0-9+.-]*):/iu;
const DRIVE = /^[a-z]:/iu;
const NETWORK_SCHEMES = new Set(['http', 'https', 'ftp', 'ftps', 'ws', 'wss']);

function absoluteOrSchemeProblem(text: string, uri: string): string | null {
  const shown = uriForMessage(uri);
  if (DRIVE.test(text) || text.startsWith('/') || text.startsWith('\\')) {
    return `This model refers to ${shown} by an absolute path; a glTF file may only refer to files by a path relative to it.`;
  }
  const scheme = SCHEME.exec(text)?.[1]?.toLowerCase();
  if (scheme && NETWORK_SCHEMES.has(scheme)) {
    return `This model refers to a file on the internet (${shown}); Maestro only loads files from the workspace.`;
  }
  if (scheme) {
    return `This model refers to ${shown}, which is a ${scheme}: URL; a glTF file may only refer to files by a path relative to it.`;
  }
  return null;
}

/**
 * null when the URI may be resolved beside the model; else a sentence saying why not. Refuses
 * schemes (http:, file:, data: …), absolute paths, NUL bytes and bad percent-encoding, in the URI
 * as written and once decoded. `..` is allowed here: containment is checked on the resolved path.
 */
export function uriProblem(uri: string): string | null {
  const shown = uriForMessage(uri);
  if (uri.trim().length === 0) return 'This model refers to a file with an empty URI.';
  if (uri.includes('\0')) return `This model refers to ${shown}, which contains a NUL byte.`;
  const raw = absoluteOrSchemeProblem(uri.trim(), uri);
  if (raw) return raw;
  let decoded: string;
  try {
    decoded = decodeURIComponent(uri);
  } catch {
    return `This model refers to ${shown}, which is not a valid URI (bad percent-encoding).`;
  }
  if (decoded.includes('\0')) return `This model refers to ${shown}, which contains a NUL byte.`;
  return absoluteOrSchemeProblem(decoded.trim(), uri);
}
