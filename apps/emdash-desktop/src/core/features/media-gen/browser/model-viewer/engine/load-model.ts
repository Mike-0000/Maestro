// ModelSource → a parsed, fidelity-checked glTF scene. Shared by the interactive viewer and the
// poster renderer.
//
// Safety: every URI the file refers to is checked with `uriProblem` and resolved through
// `source.resolvePart` (the main process decides what may be read) before three sees the
// file. three then only ever gets `blob:` and `data:` URLs; anything else is refused by the
// router in decoders.ts and fails the load with a sentence.
// Fidelity (F12): the bytes go from the object URL into `GLTFLoader.parseAsync` unchanged.
import type { Group, Material, Mesh, Object3D, SkinnedMesh } from 'three';
import type { GLTF, GLTFParser } from 'three/examples/jsm/loaders/GLTFLoader.js';
import {
  describeGltf,
  type GltfSummary,
  readGlbJson,
  uriForMessage,
  uriProblem,
} from '../../../api/gltf-refs';
import { MAX_MODEL_TOTAL_BYTES } from '../../../api/types';
import type { ModelSource } from '../types';
import { type GltfDecoders, openPartRoute } from './decoders';
import { disposeObject } from './dispose';
import {
  applyTextureFidelity,
  collectTextureUses,
  describeTextures,
  type TextureDescription,
  type TextureUse,
} from './fidelity';

/** Parts resolved at a time. */
const PART_CONCURRENCY = 4;
/** Bytes kept from the start of each part, for the PNG bit-depth check (F13). */
const HEAD_BYTES = 32;

export class LoadCancelledError extends Error {
  constructor() {
    super('The model load was replaced or the viewer closed.');
    this.name = 'LoadCancelledError';
  }
}

export type LoadModelOptions = {
  readonly decoders: GltfDecoders;
  readonly maxTextureSize: number;
  readonly maxAnisotropy: number;
  readonly onPhase?: (phase: 'reading' | 'decoding') => void;
  /** Checked after every await; a cancelled load disposes what it parsed and throws. */
  readonly isCancelled?: () => boolean;
  /** The file plus its parts may not exceed this (default MAX_MODEL_TOTAL_BYTES; tests lower it). */
  readonly maxTotalBytes?: number;
};

type VariantMapping = { material: number; variants: number[] };

export type LoadedModel = {
  readonly gltf: GLTF;
  readonly root: Group;
  readonly parser: GLTFParser;
  readonly summary: GltfSummary;
  /** Names of KHR_materials_variants variants, in file order. */
  readonly variants: readonly string[];
  /** Variant materials not assigned at load time (preloaded so their textures are prepared). */
  readonly variantMaterials: readonly Material[];
  readonly textureUses: readonly TextureUse[];
  readonly textures: TextureDescription;
  readonly warnings: readonly string[];
  readonly fileBytes: number;
};

type PartProbe = { readonly url: string; readonly bytes: number; readonly head: Uint8Array | null };

function formatBytes(bytes: number): string {
  return `${Math.round(bytes / (1024 * 1024))} MB`;
}

/** A running byte budget for one load: the file plus every part it refers to. */
class ByteBudget {
  private used = 0;
  constructor(private readonly limit: number) {}

  /** Counts `bytes`; throws the size sentence, before anything is read, when over the limit. */
  reserve(bytes: number): void {
    this.used += bytes;
    if (this.used > this.limit) {
      throw new Error(
        `This model and the files it refers to are more than ${formatBytes(this.limit)}; the viewer shows models up to ${formatBytes(this.limit)} in total.`
      );
    }
  }
}

function contentLength(response: Response): number | null {
  const length = Number(response.headers.get('content-length') ?? Number.NaN);
  return Number.isFinite(length) && length >= 0 ? length : null;
}

/**
 * Size from the blob URL's Content-Length (counted against the budget before the body is
 * touched) and the first bytes, without reading the whole part.
 */
async function probePart(url: string, budget: ByteBudget | null): Promise<PartProbe> {
  const response = await fetch(url);
  const length = contentLength(response);
  if (budget) {
    try {
      budget.reserve(length ?? 0);
    } catch (error) {
      await response.body?.cancel().catch(() => undefined);
      throw error;
    }
  }
  let head: Uint8Array | null = null;
  const reader = response.body?.getReader();
  if (reader) {
    try {
      const chunks: Uint8Array[] = [];
      let have = 0;
      while (have < HEAD_BYTES) {
        const { done, value } = await reader.read();
        if (done || !value) break;
        chunks.push(value);
        have += value.byteLength;
      }
      head = new Uint8Array(Math.min(have, HEAD_BYTES));
      let offset = 0;
      for (const chunk of chunks) {
        const take = Math.min(chunk.byteLength, head.byteLength - offset);
        head.set(chunk.subarray(0, take), offset);
        offset += take;
        if (offset >= head.byteLength) break;
      }
    } finally {
      await reader.cancel().catch(() => undefined);
    }
  }
  return { url, bytes: length ?? 0, head };
}

/** Runs `run` over `items`, `limit` at a time; after the first failure no new item starts. */
async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  run: (item: T) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  let failed = false;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (!failed && next < items.length) {
      const index = next++;
      try {
        results[index] = await run(items[index]);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  });
  await Promise.all(workers);
  return results;
}

function refusedSentence(uri: string): string {
  return (
    uriProblem(uri) ??
    `This model refers to ${uriForMessage(uri)}, which Maestro could not find beside the model.`
  );
}

type GltfJsonLike = {
  images?: { uri?: string; bufferView?: number }[];
  extensions?: { KHR_materials_variants?: { variants?: { name?: string }[] } };
};

function variantNames(json: GltfJsonLike): string[] {
  const list = json.extensions?.KHR_materials_variants?.variants ?? [];
  return list.map((variant, index) => variant?.name || `Variant ${index + 1}`);
}

function variantMappings(object: Object3D): VariantMapping[] {
  const ext = (object.userData?.gltfExtensions as Record<string, unknown> | undefined)?.[
    'KHR_materials_variants'
  ] as { mappings?: VariantMapping[] } | undefined;
  return Array.isArray(ext?.mappings) ? ext.mappings : [];
}

function sceneMaterials(root: Object3D): Material[] {
  const materials = new Set<Material>();
  root.traverse((object) => {
    const material = (object as Mesh).material;
    if (Array.isArray(material)) for (const m of material) materials.add(m);
    else if (material) materials.add(material);
  });
  return [...materials];
}

function extensionWarnings(summary: GltfSummary): string[] {
  const warnings: string[] = [];
  for (const name of summary.unsupportedUsed) {
    warnings.push(
      name === 'KHR_animation_pointer'
        ? 'This model animates material or camera properties (KHR_animation_pointer); the viewer plays only node and shape-key animation.'
        : `This model uses ${name}, which the viewer does not support; parts of it may look different than in Blender.`
    );
  }
  return warnings;
}

export async function loadModel(
  source: ModelSource,
  options: LoadModelOptions
): Promise<LoadedModel> {
  const cancelled = options.isCancelled ?? (() => false);
  const check = () => {
    if (cancelled()) throw new LoadCancelledError();
  };

  // 1. Read the file and its JSON. The budget is checked before any body is read.
  options.onPhase?.('reading');
  const budget = new ByteBudget(options.maxTotalBytes ?? MAX_MODEL_TOTAL_BYTES);
  if (source.bytes > 0) budget.reserve(source.bytes);
  const response = await fetch(source.url);
  if (!response.ok) throw new Error('The model file could not be read.');
  if (!(source.bytes > 0)) {
    try {
      budget.reserve(contentLength(response) ?? 0);
    } catch (error) {
      await response.body?.cancel().catch(() => undefined);
      throw error;
    }
  }
  const buffer = await response.arrayBuffer();
  check();
  let json: unknown;
  if (source.format === 'glb') {
    const glb = readGlbJson(new Uint8Array(buffer));
    if (!glb.success) throw new Error(glb.error);
    json = glb.data.json;
  } else {
    try {
      json = JSON.parse(new TextDecoder('utf-8').decode(buffer));
    } catch {
      throw new Error('The .gltf file is not valid JSON.');
    }
  }
  const described = describeGltf(json, source.format);
  if (!described.success) throw new Error(described.error);
  const summary = described.data;
  if (summary.unsupportedRequired.length > 0) {
    throw new Error(
      `This model requires ${summary.unsupportedRequired.join(', ')}, which the viewer does not support.`
    );
  }

  // 2. Check every URI before fetching anything, then resolve them through the main process.
  for (const uri of summary.externalUris) {
    const problem = uriProblem(uri);
    if (problem) throw new Error(problem);
  }
  const probes = await mapLimit(summary.externalUris, PART_CONCURRENCY, async (uri) => {
    check();
    const url = await source.resolvePart(uri);
    check();
    return probePart(url, budget);
  });
  check();
  const parts = new Map<string, string>();
  const heads = new Map<string, Uint8Array | null>();
  summary.externalUris.forEach((uri, index) => {
    parts.set(uri, probes[index].url);
    heads.set(uri, probes[index].head);
  });

  // 3. Parse. URIs reach the router under the route's virtual folder.
  options.onPhase?.('decoding');
  const route = openPartRoute(parts);
  let gltf: GLTF;
  try {
    gltf = await options.decoders.createLoader().parseAsync(buffer, route.path);
  } catch (error) {
    if (route.refused.length > 0) throw new Error(refusedSentence(route.refused[0]));
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(
      `This model could not be decoded: ${detail.replace(/^THREE\.GLTFLoader:\s*/, '')}`
    );
  } finally {
    route.release();
  }
  const root: Group | undefined = gltf.scene ?? gltf.scenes[0];
  const problem =
    route.refused.length > 0
      ? refusedSentence(route.refused[0])
      : !root
        ? 'This model has no scene to show.'
        : null;
  if (problem || cancelled() || !root) {
    for (const scene of gltf.scenes) disposeObject(scene);
    throw problem ? new Error(problem) : new LoadCancelledError();
  }

  // 4. Variants: preload every mapped material so its textures get the same treatment.
  const parser = gltf.parser;
  const variants = variantNames(parser.json as GltfJsonLike);
  const variantMaterials: Material[] = [];
  if (variants.length > 0) {
    const indices = new Set<number>();
    root.traverse((object) => {
      for (const mapping of variantMappings(object)) indices.add(mapping.material);
    });
    const loaded = await Promise.all(
      [...indices].map((index) => parser.getDependency('material', index) as Promise<Material>)
    );
    variantMaterials.push(...loaded);
  }

  // 5. Fidelity: anisotropy before the first upload, reports and warnings.
  root.traverse((object) => {
    // F14: bind-pose bounds would cull animated parts.
    if ((object as SkinnedMesh).isSkinnedMesh) object.frustumCulled = false;
  });
  const materials = [...new Set([...sceneMaterials(root), ...variantMaterials])];
  const textureUses = collectTextureUses(materials);
  applyTextureFidelity(
    textureUses.map((use) => use.texture),
    options.maxAnisotropy
  );
  const images = (parser.json as GltfJsonLike).images ?? [];
  const textures = await describeTextures({
    uses: textureUses,
    parser,
    maxTextureSize: options.maxTextureSize,
    readImageHead: async (imageIndex) => {
      const image = images[imageIndex];
      if (!image) return null;
      if (typeof image.bufferView === 'number') {
        const view = (await parser.getDependency('bufferView', image.bufferView)) as ArrayBuffer;
        return new Uint8Array(view, 0, Math.min(HEAD_BYTES, view.byteLength));
      }
      if (typeof image.uri === 'string') {
        if (heads.has(image.uri)) return heads.get(image.uri) ?? null;
        if (image.uri.startsWith('data:')) return (await probePart(image.uri, null)).head;
      }
      return null;
    },
  });
  if (cancelled()) {
    for (const scene of gltf.scenes) disposeObject(scene, variantMaterials);
    throw new LoadCancelledError();
  }

  return {
    gltf,
    root,
    parser,
    summary,
    variants,
    variantMaterials,
    textureUses,
    textures,
    warnings: [...textures.warnings, ...extensionWarnings(summary)],
    fileBytes: source.bytes || buffer.byteLength,
  };
}

/** Disposes everything a load produced, including variant materials that are not assigned. */
export function disposeLoadedModel(model: LoadedModel): void {
  for (const scene of model.gltf.scenes) disposeObject(scene, model.variantMaterials);
}
