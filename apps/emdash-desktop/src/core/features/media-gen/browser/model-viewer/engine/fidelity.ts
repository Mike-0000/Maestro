// Texture fidelity (plan section 2, F1 to F4 and F13): never resize, keep the loader's colour
// spaces, maximum anisotropy before the first upload, respect the file's samplers, and report
// every texture exactly as the GPU will see it.
import {
  type CompressedTexture,
  LinearFilter,
  LinearMipmapLinearFilter,
  LinearMipmapNearestFilter,
  type Material,
  type MagnificationTextureFilter,
  NearestFilter,
  NearestMipmapLinearFilter,
  NearestMipmapNearestFilter,
  RED_GREEN_RGTC2_Format,
  RED_RGTC1_Format,
  RGB_BPTC_UNSIGNED_Format,
  RGB_ETC1_Format,
  RGB_ETC2_Format,
  RGB_PVRTC_4BPPV1_Format,
  RGB_S3TC_DXT1_Format,
  RGBA_ASTC_4x4_Format,
  RGBA_BPTC_Format,
  RGBA_ETC2_EAC_Format,
  RGBA_PVRTC_4BPPV1_Format,
  RGBA_S3TC_DXT1_Format,
  RGBA_S3TC_DXT3_Format,
  RGBA_S3TC_DXT5_Format,
  RGBAFormat,
  SRGBColorSpace,
  type Texture,
  type TextureFilter,
} from 'three';
import type { GLTFParser } from 'three/examples/jsm/loaders/GLTFLoader.js';
import type { TextureReport } from '../types';

/** Material texture properties and the slot names the stats panel shows for them. */
const TEXTURE_SLOTS: readonly (readonly [string, string])[] = [
  ['map', 'Base colour'],
  ['normalMap', 'Normal'],
  ['aoMap', 'Occlusion'],
  ['roughnessMap', 'Roughness'],
  ['metalnessMap', 'Metalness'],
  ['emissiveMap', 'Emissive'],
  ['alphaMap', 'Alpha'],
  ['bumpMap', 'Bump'],
  ['displacementMap', 'Displacement'],
  ['lightMap', 'Light map'],
  ['clearcoatMap', 'Clearcoat'],
  ['clearcoatNormalMap', 'Clearcoat normal'],
  ['clearcoatRoughnessMap', 'Clearcoat roughness'],
  ['sheenColorMap', 'Sheen colour'],
  ['sheenRoughnessMap', 'Sheen roughness'],
  ['transmissionMap', 'Transmission'],
  ['thicknessMap', 'Thickness'],
  ['iridescenceMap', 'Iridescence'],
  ['iridescenceThicknessMap', 'Iridescence thickness'],
  ['specularIntensityMap', 'Specular'],
  ['specularColorMap', 'Specular colour'],
  ['anisotropyMap', 'Anisotropy'],
];

export type TextureUse = { readonly texture: Texture; readonly slot: string };

function isTexture(value: unknown): value is Texture {
  return typeof value === 'object' && value !== null && (value as Texture).isTexture === true;
}

/** Every texture the materials use, with the slot it is used in. */
export function collectTextureUses(materials: Iterable<Material>): TextureUse[] {
  const uses: TextureUse[] = [];
  for (const material of materials) {
    const record = material as unknown as Record<string, unknown>;
    for (const [key, slot] of TEXTURE_SLOTS) {
      const value = record[key];
      if (isTexture(value)) uses.push({ texture: value, slot });
    }
  }
  return uses;
}

/** Textures of a material, for disposal and display-mode bookkeeping. */
export function materialTextures(material: Material): Texture[] {
  return collectTextureUses([material]).map((use) => use.texture);
}

/**
 * F3: maximum anisotropy on every texture, set before the first upload. F1/F4 need nothing
 * here: the loader keeps native sizes and the file's samplers, and `generateMipmaps` stays as
 * GLTFLoader set it (true for mipmapped, uncompressed textures).
 */
export function applyTextureFidelity(textures: Iterable<Texture>, maxAnisotropy: number): void {
  for (const texture of textures) {
    texture.anisotropy = maxAnisotropy;
  }
}

/** "Show texels" (F4): nearest magnification on every texture; the authored filter is restored. */
export class TexelView {
  private readonly saved = new Map<Texture, MagnificationTextureFilter>();

  apply(textures: Iterable<Texture>, on: boolean): void {
    if (on) {
      for (const texture of textures) {
        if (this.saved.has(texture)) continue;
        this.saved.set(texture, texture.magFilter);
        if (texture.magFilter !== NearestFilter) {
          texture.magFilter = NearestFilter;
          texture.needsUpdate = true;
        }
      }
      return;
    }
    for (const [texture, magFilter] of this.saved) {
      if (texture.magFilter !== magFilter) {
        texture.magFilter = magFilter;
        texture.needsUpdate = true;
      }
    }
    this.saved.clear();
  }

  /** The filter the file asked for, even while texels are shown. */
  authoredMagFilter(texture: Texture): MagnificationTextureFilter {
    return this.saved.get(texture) ?? texture.magFilter;
  }
}

const COMPRESSED_FORMAT_NAMES: ReadonlyMap<number, string> = new Map([
  [RGBA_BPTC_Format, 'BC7'],
  [RGB_BPTC_UNSIGNED_Format, 'BC6H'],
  [RGB_S3TC_DXT1_Format, 'BC1'],
  [RGBA_S3TC_DXT1_Format, 'BC1'],
  [RGBA_S3TC_DXT3_Format, 'BC2'],
  [RGBA_S3TC_DXT5_Format, 'BC3'],
  [RED_RGTC1_Format, 'BC4'],
  [RED_GREEN_RGTC2_Format, 'BC5'],
  [RGBA_ASTC_4x4_Format, 'ASTC 4×4'],
  [RGB_ETC1_Format, 'ETC1'],
  [RGB_ETC2_Format, 'ETC2'],
  [RGBA_ETC2_EAC_Format, 'ETC2 EAC'],
  [RGB_PVRTC_4BPPV1_Format, 'PVRTC'],
  [RGBA_PVRTC_4BPPV1_Format, 'PVRTC'],
  [RGBAFormat, 'RGBA (uncompressed)'],
]);

function isCompressed(texture: Texture): texture is CompressedTexture {
  return (texture as CompressedTexture).isCompressedTexture === true;
}

/** "Trilinear, 16× anisotropic", "Nearest", … for the stats table. */
export function filteringLabel(
  minFilter: TextureFilter,
  magFilter: MagnificationTextureFilter,
  anisotropy: number
): string {
  let label: string;
  switch (minFilter) {
    case LinearMipmapLinearFilter:
      label = 'Trilinear';
      break;
    case LinearMipmapNearestFilter:
      label = 'Bilinear, mipmapped';
      break;
    case NearestMipmapLinearFilter:
      label = 'Nearest, blended mipmaps';
      break;
    case NearestMipmapNearestFilter:
      label = 'Nearest, mipmapped';
      break;
    case LinearFilter:
      label = 'Bilinear, no mipmaps';
      break;
    default:
      label = 'Nearest';
  }
  const minNearest = minFilter === NearestFilter;
  if (magFilter === NearestFilter && !minNearest) label += ', nearest when magnified';
  if (magFilter !== NearestFilter && minNearest) label += ', linear when magnified';
  if (anisotropy > 1 && !minNearest) label += `, ${anisotropy}× anisotropic`;
  return label;
}

/** The size three uploads at (it scales down only above the GPU's limit), or null. */
export function downscaledSize(
  width: number,
  height: number,
  maxTextureSize: number
): { width: number; height: number } | null {
  if (Math.max(width, height) <= maxTextureSize) return null;
  const scale = maxTextureSize / Math.max(width, height);
  return { width: Math.floor(scale * width), height: Math.floor(scale * height) };
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** Bit depth from a PNG's IHDR (byte 24), or null when the bytes are not a PNG. */
export function pngBitDepth(head: Uint8Array): 8 | 16 | null {
  if (head.length < 25) return null;
  for (let i = 0; i < PNG_SIGNATURE.length; i++) if (head[i] !== PNG_SIGNATURE[i]) return null;
  return head[24] === 16 ? 16 : 8;
}

type GltfImageDef = { name?: string; uri?: string; mimeType?: string; bufferView?: number };
type GltfTextureDef = {
  source?: number;
  extensions?: Record<string, { source?: number } | undefined>;
};
type GltfJson = { textures?: GltfTextureDef[]; images?: GltfImageDef[] };

/** Image index three actually decoded for a glTF texture (extension sources take priority). */
function imageIndexFor(textureDef: GltfTextureDef, compressed: boolean): number | null {
  const ext = textureDef.extensions ?? {};
  const order = compressed ? ['KHR_texture_basisu'] : ['EXT_texture_webp', 'EXT_texture_avif'];
  for (const name of order) {
    const source = ext[name]?.source;
    if (typeof source === 'number') return source;
  }
  return typeof textureDef.source === 'number' ? textureDef.source : null;
}

function formatFromImage(image: GltfImageDef | undefined): string {
  const mime = image?.mimeType?.toLowerCase();
  const uri = image?.uri?.toLowerCase() ?? '';
  const ext = uri.startsWith('data:') ? (uri.match(/^data:image\/([a-z0-9+.-]+)/)?.[1] ?? '') : '';
  const kind = mime?.replace('image/', '') || ext || uri.split(/[?#]/)[0].split('.').pop() || '';
  switch (kind) {
    case 'png':
      return 'PNG';
    case 'jpeg':
    case 'jpg':
      return 'JPEG';
    case 'webp':
      return 'WebP';
    case 'avif':
      return 'AVIF';
    case 'ktx2':
      return 'KTX2';
    default:
      return kind ? kind.toUpperCase() : 'Image';
  }
}

function uriFileName(uri: string): string {
  if (uri.startsWith('data:')) return '';
  const clean = uri.split(/[?#]/)[0];
  const base = clean.slice(clean.lastIndexOf('/') + 1);
  try {
    return decodeURIComponent(base);
  } catch {
    return base;
  }
}

/** Collapses occlusion, roughness and metalness in one texture into "ORM". */
function slotLabels(slots: readonly string[]): string[] {
  const set = new Set(slots);
  const orm = ['Occlusion', 'Roughness', 'Metalness'];
  if (orm.every((slot) => set.has(slot))) {
    return ['ORM', ...[...set].filter((slot) => !orm.includes(slot))];
  }
  if (set.has('Roughness') && set.has('Metalness')) {
    return [
      'Roughness/Metalness',
      ...[...set].filter((slot) => slot !== 'Roughness' && slot !== 'Metalness'),
    ];
  }
  return [...set];
}

function imageSize(texture: Texture): { width: number; height: number } {
  const image = texture.image as { width?: number; height?: number } | null | undefined;
  return { width: image?.width ?? 0, height: image?.height ?? 0 };
}

function formatPixels(width: number, height: number): string {
  return `${width} × ${height}`;
}

export type TextureDescription = {
  readonly reports: TextureReport[];
  readonly warnings: string[];
  readonly estimatedBytes: number;
};

export type DescribeTexturesInput = {
  readonly uses: readonly TextureUse[];
  readonly parser: GLTFParser | null;
  readonly maxTextureSize: number;
  readonly texelView?: TexelView;
  /** First bytes of an image of the file (32 are enough), or null when unknown. */
  readonly readImageHead: (imageIndex: number) => Promise<Uint8Array | null>;
};

/** One report per unique texture image, plus the F1 and F13 warnings and a memory estimate. */
export async function describeTextures(input: DescribeTexturesInput): Promise<TextureDescription> {
  const { uses, parser, maxTextureSize } = input;
  const json = (parser?.json ?? {}) as GltfJson;

  // Group by the image source: GLTFLoader clones a texture per sampler or transform, and all
  // clones share one Source (one upload per Texture, but one image on disk).
  const groups = new Map<string, { texture: Texture; slots: string[]; textures: Texture[] }>();
  for (const use of uses) {
    const key = use.texture.source.uuid;
    let group = groups.get(key);
    if (!group) {
      group = { texture: use.texture, slots: [], textures: [] };
      groups.set(key, group);
    }
    group.slots.push(use.slot);
    if (!group.textures.includes(use.texture)) group.textures.push(use.texture);
  }

  const reports: TextureReport[] = [];
  const warnings: string[] = [];
  let estimatedBytes = 0;

  for (const group of groups.values()) {
    const texture = group.texture;
    const compressed = isCompressed(texture);
    const reference = parser?.associations.get(texture);
    const textureIndex =
      reference && typeof reference.textures === 'number' ? reference.textures : null;
    const textureDef = textureIndex === null ? undefined : json.textures?.[textureIndex];
    const imageIndex = textureDef ? imageIndexFor(textureDef, compressed) : null;
    const imageDef = imageIndex === null ? undefined : json.images?.[imageIndex];

    const name =
      imageDef?.name ||
      (imageDef?.uri ? uriFileName(imageDef.uri) : '') ||
      texture.name ||
      (imageIndex !== null ? `#${imageIndex}` : '#?');

    const { width, height } = imageSize(texture);
    const gpuFormat = compressed ? (COMPRESSED_FORMAT_NAMES.get(texture.format) ?? 'GPU') : null;
    const sourceFormat = compressed ? `KTX2 → ${gpuFormat}` : formatFromImage(imageDef);

    let bitDepth: 8 | 16 | null = null;
    if (!compressed && imageIndex !== null) {
      const head = await input.readImageHead(imageIndex).catch(() => null);
      bitDepth = head ? pngBitDepth(head) : null;
    }
    if (bitDepth === 16) {
      warnings.push(`${name} is a 16-bit PNG; browsers show it at 8 bits per channel.`);
    }

    const downscaledTo = downscaledSize(width, height, maxTextureSize);
    if (downscaledTo) {
      warnings.push(
        compressed
          ? `${name} is ${formatPixels(width, height)}; this GPU shows textures up to ${formatPixels(maxTextureSize, maxTextureSize)}, and compressed textures cannot be scaled down, so it may not show.`
          : `${name} is ${formatPixels(width, height)}; this GPU shows textures up to ${formatPixels(maxTextureSize, maxTextureSize)}, so it is shown at ${formatPixels(downscaledTo.width, downscaledTo.height)}.`
      );
    }

    if (compressed) {
      const mipmaps = (texture.mipmaps ?? []) as { data?: ArrayBufferView }[];
      for (const level of mipmaps) estimatedBytes += level.data?.byteLength ?? 0;
    } else {
      const size = downscaledTo ?? { width, height };
      const mipped = texture.generateMipmaps && texture.minFilter !== LinearFilter;
      const bytes = size.width * size.height * 4 * (mipped ? 4 / 3 : 1);
      estimatedBytes += bytes * group.textures.length;
    }

    const magFilter = input.texelView?.authoredMagFilter(texture) ?? texture.magFilter;
    reports.push({
      name,
      slots: slotLabels(group.slots),
      width,
      height,
      sourceFormat,
      colorSpace: texture.colorSpace === SRGBColorSpace ? 'sRGB' : 'Linear',
      filtering: filteringLabel(texture.minFilter, magFilter, texture.anisotropy),
      bitDepth,
      downscaledTo,
    });
  }

  return { reports, warnings, estimatedBytes: Math.round(estimatedBytes) };
}
