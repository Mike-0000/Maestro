// Facts for the stats panel, computed from the loaded scene (what is actually drawn) and the
// renderer (what this GPU can do).
import {
  type BufferGeometry,
  type InstancedMesh,
  type Light,
  type Mesh,
  type Object3D,
  Vector2,
  type WebGLRenderer,
} from 'three';
import type { ModelStats, Vec3 } from '../types';
import type { LoadedModel } from './load-model';

export type GeometryCounts = {
  triangles: number;
  vertices: number;
  meshes: number;
  materials: number;
};

/** Triangles and vertices as drawn: each node using a mesh and each GPU instance counts. */
export function countGeometry(root: Object3D): GeometryCounts {
  let triangles = 0;
  let vertices = 0;
  let meshes = 0;
  const materials = new Set<string>();
  root.traverse((object) => {
    const mesh = object as Mesh;
    if (!mesh.isMesh) return;
    meshes++;
    const geometry = mesh.geometry as BufferGeometry;
    const position = geometry.getAttribute('position');
    const instances = (mesh as InstancedMesh).isInstancedMesh ? (mesh as InstancedMesh).count : 1;
    const indexCount = geometry.index ? geometry.index.count : (position?.count ?? 0);
    triangles += Math.floor(indexCount / 3) * instances;
    vertices += (position?.count ?? 0) * instances;
    const material = mesh.material;
    for (const m of Array.isArray(material) ? material : [material]) materials.add(m.uuid);
  });
  return { triangles, vertices, meshes, materials: materials.size };
}

export function hasModelLights(root: Object3D): boolean {
  let found = false;
  root.traverse((object) => {
    if ((object as Light).isLight) found = true;
  });
  return found;
}

export function rendererName(renderer: WebGLRenderer): string {
  const gl = renderer.getContext();
  const info = gl.getExtension('WEBGL_debug_renderer_info');
  const name: unknown = info
    ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL)
    : gl.getParameter(gl.RENDERER);
  return typeof name === 'string' && name ? name : 'Unknown GPU';
}

export type BuildStatsInput = {
  readonly model: LoadedModel;
  readonly renderer: WebGLRenderer;
  readonly maxTextureSize: number;
  readonly sizeMeters: Vec3;
  readonly gridSquareMeters: number;
  readonly drawCalls: number;
};

export function buildStats(input: BuildStatsInput): ModelStats {
  const { model, renderer } = input;
  const counts = countGeometry(model.root);
  const buffer = renderer.getDrawingBufferSize(new Vector2());
  return {
    fileBytes: model.fileBytes,
    format: model.summary.format,
    triangles: counts.triangles,
    vertices: counts.vertices,
    meshes: model.summary.meshes || counts.meshes,
    materials: model.summary.materials || counts.materials,
    drawCalls: input.drawCalls,
    sizeMeters: input.sizeMeters,
    textures: model.textures.reports,
    estimatedTextureBytes: model.textures.estimatedBytes,
    animations: model.gltf.animations.map((clip, index) => ({
      name: clip.name || `Clip ${index + 1}`,
      durationSeconds: clip.duration,
    })),
    variants: model.variants,
    hasModelLights: hasModelLights(model.root),
    extensionsUsed: model.summary.extensionsUsed,
    gridSquareMeters: input.gridSquareMeters,
    gpu: {
      renderer: rendererName(renderer),
      maxTextureSize: input.maxTextureSize,
      maxAnisotropy: renderer.capabilities.getMaxAnisotropy(),
      reversedDepth: renderer.capabilities.reversedDepthBuffer === true,
      drawingBuffer: [buffer.x, buffer.y],
      pixelRatio: renderer.getPixelRatio(),
    },
  };
}
