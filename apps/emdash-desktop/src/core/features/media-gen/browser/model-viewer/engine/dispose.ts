// Frees everything a loaded model holds on the GPU and in decoded image memory.
import type { BufferGeometry, Material, Object3D, SkinnedMesh, Texture } from 'three';
import { materialTextures } from './fidelity';

type WithGeometry = Object3D & { geometry?: BufferGeometry; material?: Material | Material[] };

/** Collects geometries, materials and textures under `root` plus any extra materials. */
export function collectResources(
  root: Object3D | null,
  extraMaterials: Iterable<Material> = []
): { geometries: Set<BufferGeometry>; materials: Set<Material>; textures: Set<Texture> } {
  const geometries = new Set<BufferGeometry>();
  const materials = new Set<Material>();
  root?.traverse((object) => {
    const node = object as WithGeometry;
    if (node.geometry) geometries.add(node.geometry);
    const material = node.material;
    if (Array.isArray(material)) for (const m of material) materials.add(m);
    else if (material) materials.add(material);
  });
  for (const material of extraMaterials) materials.add(material);
  const textures = new Set<Texture>();
  for (const material of materials)
    for (const texture of materialTextures(material)) textures.add(texture);
  return { geometries, materials, textures };
}

/** Releases a texture's GPU memory and its decoded image (ImageBitmaps are closed). */
export function disposeTexture(texture: Texture): void {
  texture.dispose();
  const image: unknown = texture.source?.data;
  if (typeof ImageBitmap !== 'undefined' && image instanceof ImageBitmap) image.close();
}

/** Disposes a model: geometries, materials, textures, skeletons and ImageBitmaps. Idempotent. */
export function disposeObject(
  root: Object3D | null,
  extraMaterials: Iterable<Material> = []
): void {
  const { geometries, materials, textures } = collectResources(root, extraMaterials);
  root?.traverse((object) => {
    const skinned = object as SkinnedMesh;
    if (skinned.isSkinnedMesh) skinned.skeleton?.dispose();
  });
  root?.removeFromParent();
  for (const geometry of geometries) geometry.dispose();
  for (const material of materials) material.dispose();
  for (const texture of textures) disposeTexture(texture);
}
