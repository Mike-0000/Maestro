// Display modes (plan section 3). Every mode is derived from the authored material of each mesh
// and cached per original in a WeakMap; "Shaded" puts the authored instances back exactly.
// Geometry-dependent state is carried over: side (double-sided) and flat shading for meshes
// without normals. Skinning and morph targets need nothing: three r187 derives them from the
// object and geometry, not the material. Base colour and UV checker are unlit, so flat shading
// does not apply to them; clay ignores vertex colours on purpose (a uniform surface).
import {
  type Color,
  type Material,
  type Mesh,
  MeshBasicMaterial,
  MeshNormalMaterial,
  MeshStandardMaterial,
  type NormalMapTypes,
  type Side,
  type Texture,
  type Vector2,
} from 'three';
import type { DisplayMode } from '../types';

/** Clay: a neutral mid grey that keeps the authored normal detail. */
const CLAY_COLOR = 0xbfbfbf;

type AuthoredFields = {
  map?: Texture | null;
  color?: Color;
  alphaMap?: Texture | null;
  normalMap?: Texture | null;
  normalScale?: Vector2;
  normalMapType?: NormalMapTypes;
  side: Side;
  /** GLTFLoader sets this on lit materials of meshes that have no normals. */
  flatShading?: boolean;
  vertexColors: boolean;
  alphaTest: number;
  transparent: boolean;
  opacity: number;
};

type Derivable = Exclude<DisplayMode, 'shaded'>;

export type AuthoredMaterial = Material | Material[];

export class DisplayModes {
  private readonly cache = new WeakMap<Material, Map<Derivable, Material>>();
  private readonly derived = new Set<Material>();

  constructor(private readonly uvChecker: () => Texture) {}

  /** Applies `mode` to every mesh in `authored` (mesh → its authored material). */
  apply(authored: ReadonlyMap<Mesh, AuthoredMaterial>, mode: DisplayMode): void {
    for (const [mesh, material] of authored) {
      if (mode === 'shaded') {
        mesh.material = material;
      } else if (Array.isArray(material)) {
        mesh.material = material.map((m) => this.derive(m, mode));
      } else {
        mesh.material = this.derive(material, mode);
      }
    }
  }

  private derive(original: Material, mode: Derivable): Material {
    let byMode = this.cache.get(original);
    if (!byMode) {
      byMode = new Map();
      this.cache.set(original, byMode);
    }
    let material = byMode.get(mode);
    if (!material) {
      material = this.create(original, mode);
      byMode.set(mode, material);
      this.derived.add(material);
    }
    return material;
  }

  private create(original: Material, mode: Derivable): Material {
    const source = original as Material & AuthoredFields;
    switch (mode) {
      case 'base-color': {
        const material = new MeshBasicMaterial({
          map: source.map ?? null,
          alphaMap: source.alphaMap ?? null,
          vertexColors: source.vertexColors,
          alphaTest: source.alphaTest,
          transparent: source.transparent,
          opacity: source.opacity,
          side: source.side,
        });
        if (source.color) material.color.copy(source.color);
        material.toneMapped = false;
        material.name = `${original.name} (base colour)`;
        return material;
      }
      case 'clay': {
        // Cut-out alpha is ignored in clay on purpose: it shows the full surface.
        const material = new MeshStandardMaterial({
          color: CLAY_COLOR,
          roughness: 0.6,
          metalness: 0,
          normalMap: source.normalMap ?? null,
          side: source.side,
          flatShading: source.flatShading === true,
        });
        if (source.normalScale) material.normalScale.copy(source.normalScale);
        if (source.normalMapType !== undefined) material.normalMapType = source.normalMapType;
        material.name = `${original.name} (clay)`;
        return material;
      }
      case 'normals': {
        const material = new MeshNormalMaterial({
          normalMap: source.normalMap ?? null,
          side: source.side,
          flatShading: source.flatShading === true,
        });
        if (source.normalScale) material.normalScale.copy(source.normalScale);
        if (source.normalMapType !== undefined) material.normalMapType = source.normalMapType;
        material.toneMapped = false;
        material.name = `${original.name} (normals)`;
        return material;
      }
      case 'uv-checker': {
        const material = new MeshBasicMaterial({ map: this.uvChecker(), side: source.side });
        material.toneMapped = false;
        material.name = `${original.name} (UV checker)`;
        return material;
      }
    }
  }

  /** Disposes the derived materials (never the authored ones or their textures). */
  dispose(): void {
    for (const material of this.derived) material.dispose();
    this.derived.clear();
  }
}
