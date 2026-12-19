// KHR_materials_variants (not native in GLTFLoader r187). Follows three's
// webgl_loader_gltf_variants example: mappings live on each primitive's userData, materials come
// from `parser.getDependency('material', i)`, and `assignFinalMaterial` adapts them to the mesh.
import type { Material, Mesh, Object3D } from 'three';
import type { GLTFParser } from 'three/examples/jsm/loaders/GLTFLoader.js';
import type { AuthoredMaterial } from './display-modes';

type Mapping = { material: number; variants: number[] };

function mappingsOf(object: Object3D): Mapping[] {
  const ext = (object.userData?.gltfExtensions as Record<string, unknown> | undefined)?.[
    'KHR_materials_variants'
  ] as { mappings?: Mapping[] } | undefined;
  return Array.isArray(ext?.mappings) ? ext.mappings : [];
}

export class MaterialVariants {
  /** The material each mapped mesh had at load time (the file's default). */
  private readonly defaults = new Map<Mesh, AuthoredMaterial>();

  constructor(
    private readonly root: Object3D,
    private readonly parser: GLTFParser,
    readonly names: readonly string[]
  ) {
    root.traverse((object) => {
      const mesh = object as Mesh;
      if (mesh.isMesh && mappingsOf(mesh).length > 0) this.defaults.set(mesh, mesh.material);
    });
  }

  /**
   * The authored material of every mapped mesh for `name` (null: the file's default). The
   * caller stores these as the authored materials and re-applies the display mode.
   */
  async resolve(name: string | null): Promise<Map<Mesh, AuthoredMaterial>> {
    const index = name === null ? -1 : this.names.indexOf(name);
    const result = new Map<Mesh, AuthoredMaterial>();
    await Promise.all(
      [...this.defaults].map(async ([mesh, fallback]) => {
        const mapping =
          index < 0 ? undefined : mappingsOf(mesh).find((m) => m.variants.includes(index));
        if (!mapping) {
          result.set(mesh, fallback);
          return;
        }
        const material = (await this.parser.getDependency(
          'material',
          mapping.material
        )) as Material;
        // assignFinalMaterial derives (and caches) the variant the mesh needs: skinning,
        // vertex colours, tangents, flat shading. It works on mesh.material in place.
        const previous = mesh.material;
        mesh.material = material;
        this.parser.assignFinalMaterial(mesh);
        result.set(mesh, mesh.material);
        mesh.material = previous;
      })
    );
    return result;
  }

  get meshes(): readonly Mesh[] {
    return [...this.defaults.keys()];
  }
}
