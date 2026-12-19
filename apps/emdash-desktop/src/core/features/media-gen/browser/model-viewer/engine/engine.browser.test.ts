// Fidelity and lifecycle tests for the 3D viewer engine, in real headless Chromium (WebGL2
// through SwiftShader: max texture size 8192, 16× anisotropy, BPTC and S3TC).
//
// The committed fixtures were made once, outside the repo, from a hand-written 1-unit cube GLB
// (24 vertices, 12 triangles):
//   npx @gltf-transform/cli@4 draco cube.glb cube-draco.glb
//   npx @gltf-transform/cli@4 meshopt cube.glb cube-meshopt.glb
import {
  AnimationClip,
  CanvasTexture,
  ColorManagement,
  type Material,
  type Mesh,
  LinearMipmapLinearFilter,
  MeshStandardMaterial,
  NeutralToneMapping,
  NoColorSpace,
  PlaneGeometry,
  Mesh as ThreeMesh,
  Scene,
  SRGBColorSpace,
  Vector3,
  VectorKeyframeTrack,
  WebGLRenderer,
} from 'three';
import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ModelSource } from '../types';
import cubeDracoUrl from './__fixtures__/cube-draco.glb?url';
import cubeMeshoptUrl from './__fixtures__/cube-meshopt.glb?url';
import { createGltfDecoders, decoderAssetUrls } from './decoders';
import { loadModel } from './load-model';
import { ModelViewerEngine } from './model-viewer-engine';

const WIDTH = 400;
const HEIGHT = 300;

type Stage = { container: HTMLDivElement; canvas: HTMLCanvasElement };
const stages: Stage[] = [];
const engines: ModelViewerEngine[] = [];
const urls: string[] = [];

function mountStage(): Stage {
  const container = document.createElement('div');
  container.style.cssText = `position:fixed;left:0;top:0;width:${WIDTH}px;height:${HEIGHT}px;`;
  const canvas = document.createElement('canvas');
  canvas.style.cssText = 'display:block;width:100%;height:100%;';
  container.append(canvas);
  document.body.append(container);
  const stage = { container, canvas };
  stages.push(stage);
  return stage;
}

function createEngine(options: { maxTextureSize?: number } = {}): ModelViewerEngine {
  const { container, canvas } = mountStage();
  const engine = new ModelViewerEngine({
    canvas,
    container,
    // Start every test from the defaults, whatever an earlier test chose.
    settings: {
      display: 'shaded',
      wireframe: false,
      showTexels: false,
      toneMapping: 'neutral',
      exposureStops: 0,
      environment: 'studio',
      lightAngleDeg: 0,
      modelLights: true,
      background: 'dark',
      grid: false,
      supersample: false,
    },
    limits: options.maxTextureSize ? { maxTextureSize: options.maxTextureSize } : undefined,
  });
  engines.push(engine);
  return engine;
}

function objectUrl(blob: Blob): string {
  const url = URL.createObjectURL(blob);
  urls.push(url);
  return url;
}

function source(
  data: ArrayBuffer | string,
  format: 'glb' | 'gltf',
  parts: Record<string, Blob> = {}
): ModelSource {
  const blob = new Blob([data]);
  return {
    url: objectUrl(blob),
    format,
    name: `model.${format}`,
    bytes: blob.size,
    resolvePart: async (uri) => {
      const part = parts[uri];
      if (!part) throw new Error(`${uri} is missing.`);
      return objectUrl(part);
    },
  };
}

async function fixtureSource(url: string): Promise<ModelSource> {
  const bytes = await (await fetch(url)).arrayBuffer();
  return source(bytes, 'glb');
}

/** A 2048 × 1024 sRGB base colour: mid grey with a 1-texel white line every 8 texels. */
function lineTexture(): CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 2048;
  canvas.height = 1024;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('No 2D context.');
  context.fillStyle = '#808080';
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.fillStyle = '#ffffff';
  for (let x = 0; x < canvas.width; x += 8) context.fillRect(x, 0, 1, canvas.height);
  const texture = new CanvasTexture(canvas);
  texture.colorSpace = SRGBColorSpace;
  texture.name = 'lines';
  return texture;
}

function flatNormalTexture(): CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 1024;
  canvas.height = 1024;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('No 2D context.');
  context.fillStyle = 'rgb(128, 128, 255)';
  context.fillRect(0, 0, canvas.width, canvas.height);
  const texture = new CanvasTexture(canvas);
  texture.name = 'normal';
  return texture;
}

async function exportGlb(scene: Scene, animations: AnimationClip[] = []): Promise<ArrayBuffer> {
  const result = await new GLTFExporter().parseAsync(scene, { binary: true, animations });
  if (!(result instanceof ArrayBuffer)) throw new Error('The exporter did not return a GLB.');
  return result;
}

/** A 2 × 1 plane facing +Z with the line texture, a flat normal map and one clip. */
async function texturedPlaneGlb(): Promise<ArrayBuffer> {
  const scene = new Scene();
  const mesh = new ThreeMesh(
    new PlaneGeometry(2, 1),
    new MeshStandardMaterial({
      map: lineTexture(),
      normalMap: flatNormalTexture(),
      roughness: 1,
      metalness: 0,
    })
  );
  mesh.name = 'Plane';
  scene.add(mesh);
  const clip = new AnimationClip('Bob', 1, [
    new VectorKeyframeTrack('Plane.position', [0, 1], [0, 0, 0, 0, 0.1, 0]),
  ]);
  return exportGlb(scene, [clip]);
}

/** The same kind of plane, untextured, 1000 m along +X. */
async function offsetPlaneGlb(): Promise<ArrayBuffer> {
  const scene = new Scene();
  const mesh = new ThreeMesh(
    new PlaneGeometry(2, 1),
    new MeshStandardMaterial({ color: 0xcccccc })
  );
  mesh.position.x = 1000;
  scene.add(mesh);
  return exportGlb(scene);
}

let planeGlb: ArrayBuffer;

function readyStats(engine: ModelViewerEngine) {
  const snapshot = engine.getSnapshot();
  if (snapshot.status.kind === 'error') throw new Error(snapshot.status.message);
  expect(snapshot.status.kind).toBe('ready');
  const stats = snapshot.stats;
  if (!stats) throw new Error('No stats after load.');
  return stats;
}

function meshes(engine: ModelViewerEngine): Mesh[] {
  return [...engine.testInternals().authored.keys()];
}

function authoredMaterial(engine: ModelViewerEngine): MeshStandardMaterial {
  const material = engine.testInternals().authored.values().next().value;
  if (!material || Array.isArray(material)) throw new Error('Expected one authored material.');
  return material as MeshStandardMaterial;
}

function readPixels(engine: ModelViewerEngine, y = 0, rows = -1): Uint8Array {
  const { renderer } = engine.testInternals();
  engine.testInternals().renderNow();
  renderer.setRenderTarget(null);
  const gl = renderer.getContext();
  const height = rows < 0 ? gl.drawingBufferHeight : rows;
  const pixels = new Uint8Array(gl.drawingBufferWidth * height * 4);
  gl.readPixels(0, y, gl.drawingBufferWidth, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
  return pixels;
}

function lookAt(
  engine: ModelViewerEngine,
  position: [number, number, number],
  target: [number, number, number]
) {
  const { camera, controls } = engine.testInternals();
  camera.position.set(...position);
  controls.target.set(...target);
  controls.update();
}

beforeAll(async () => {
  const gl = document.createElement('canvas').getContext('webgl2');
  if (!gl) {
    throw new Error(
      'WebGL2 is not available in this browser test environment; the 3D viewer tests need it.'
    );
  }
  planeGlb = await texturedPlaneGlb();
});

afterEach(() => {
  for (const engine of engines.splice(0)) engine.dispose();
  for (const stage of stages.splice(0)) stage.container.remove();
  for (const url of urls.splice(0)) URL.revokeObjectURL(url);
  vi.restoreAllMocks();
});

describe('ModelViewerEngine fidelity', () => {
  it('loads textures at native size with the authored colour spaces and filters', async () => {
    const engine = createEngine();
    await engine.load(source(planeGlb, 'glb'));
    const stats = readyStats(engine);
    const { renderer } = engine.testInternals();

    const base = stats.textures.find((t) => t.slots.includes('Base colour'));
    expect(base).toMatchObject({
      width: 2048,
      height: 1024,
      downscaledTo: null,
      colorSpace: 'sRGB',
    });
    expect(base?.sourceFormat).toBe('PNG');
    expect(base?.bitDepth).toBe(8);
    expect(base?.filtering).toBe(
      `Trilinear, ${renderer.capabilities.getMaxAnisotropy()}× anisotropic`
    );
    const normal = stats.textures.find((t) => t.slots.includes('Normal'));
    expect(normal).toMatchObject({ width: 1024, height: 1024, colorSpace: 'Linear' });

    const textures = engine.testInternals().textures;
    expect(textures.length).toBeGreaterThanOrEqual(2);
    for (const texture of textures) {
      expect(texture.anisotropy).toBe(renderer.capabilities.getMaxAnisotropy());
      expect(texture.minFilter).toBe(LinearMipmapLinearFilter);
    }
    const material = authoredMaterial(engine);
    expect(material.map?.colorSpace).toBe(SRGBColorSpace);
    expect(material.normalMap?.colorSpace).toBe(NoColorSpace);

    expect(renderer.getPixelRatio()).toBe(window.devicePixelRatio);
    expect(renderer.toneMapping).toBe(NeutralToneMapping);
    expect(renderer.outputColorSpace).toBe(SRGBColorSpace);
    expect(ColorManagement.enabled).toBe(true);
    expect(stats.triangles).toBe(2);
    expect(stats.gpu.maxTextureSize).toBe(renderer.capabilities.maxTextureSize);
    expect(stats.drawCalls).toBeGreaterThan(0);
    expect(stats.sizeMeters[0]).toBeCloseTo(2);
    expect(stats.sizeMeters[1]).toBeCloseTo(1);
    expect(stats.estimatedTextureBytes).toBeGreaterThan(2048 * 1024 * 4);
  });

  it('keeps a 1-texel line visible when a texel spans several pixels', async () => {
    const engine = createEngine();
    await engine.load(source(planeGlb, 'glb'));
    readyStats(engine);
    // A texel is 2/2048 m. At 5 cm with a 35° fov and 300 px of height it spans about 9 px.
    lookAt(engine, [0.003, 0, 0.05], [0.003, 0, 0]);
    for (const display of ['shaded', 'base-color'] as const) {
      engine.update({ display });
      const row = readPixels(engine, Math.floor(HEIGHT / 2), 1);
      let min = 255;
      let max = 0;
      for (let i = 0; i < row.length; i += 4) {
        min = Math.min(min, row[i]);
        max = Math.max(max, row[i]);
      }
      expect(max - min, `${display}: contrast between the line and the grey`).toBeGreaterThan(60);
    }
  });

  it('reports and warns when a texture is above the GPU limit', async () => {
    const engine = createEngine({ maxTextureSize: 1024 });
    await engine.load(source(planeGlb, 'glb'));
    const stats = readyStats(engine);
    const base = stats.textures.find((t) => t.slots.includes('Base colour'));
    expect(base?.downscaledTo).toEqual({ width: 1024, height: 512 });
    expect(stats.gpu.maxTextureSize).toBe(1024);
    expect(engine.getSnapshot().warnings.join('\n')).toContain(
      'is 2048 × 1024; this GPU shows textures up to 1024 × 1024, so it is shown at 1024 × 512.'
    );
  });

  it('keeps flat shading in clay and normals for a mesh without normals', async () => {
    const engine = createEngine();
    await engine.load(source(variantsGltf(), 'gltf'));
    readyStats(engine);
    const [mesh] = meshes(engine);
    expect(authoredMaterial(engine).flatShading).toBe(true);
    for (const display of ['clay', 'normals'] as const) {
      engine.update({ display });
      expect((mesh.material as Material & { flatShading: boolean }).flatShading, display).toBe(
        true
      );
    }
    engine.update({ display: 'shaded' });
  });

  it('switches display modes and restores the authored material instances', async () => {
    const engine = createEngine();
    await engine.load(source(planeGlb, 'glb'));
    readyStats(engine);
    const [mesh] = meshes(engine);
    const original = mesh.material;
    for (const display of ['base-color', 'clay', 'normals', 'uv-checker'] as const) {
      engine.update({ display });
      expect(mesh.material).not.toBe(original);
      readPixels(engine, 0, 1);
    }
    const clay = (() => {
      engine.update({ display: 'clay' });
      return mesh.material;
    })();
    engine.update({ display: 'shaded' });
    expect(mesh.material).toBe(original);
    engine.update({ display: 'clay' });
    expect(mesh.material).toBe(clay);
    engine.update({ display: 'shaded' });
  });

  it('draws wireframe pixels over the front face and restores polygon offset', async () => {
    const engine = createEngine();
    await engine.load(source(planeGlb, 'glb'));
    readyStats(engine);
    lookAt(engine, [0, 0, 2], [0, 0, 0]);
    const plain = readPixels(engine);
    engine.update({ wireframe: true });
    const wired = readPixels(engine);
    let changed = 0;
    for (let i = 0; i < plain.length; i += 4) {
      if (Math.abs(plain[i] - wired[i]) > 20) changed++;
    }
    // The plane's outline and diagonal: a few hundred pixels at least.
    expect(changed).toBeGreaterThan(200);
    engine.update({ wireframe: false });
    expect((meshes(engine)[0].material as Material).polygonOffset).toBe(false);
  });

  it('still renders the surface with the camera a ten-thousandth of the radius away', async () => {
    const engine = createEngine();
    await engine.load(source(planeGlb, 'glb'));
    readyStats(engine);
    const { radius, camera } = engine.testInternals();
    const distance = radius * 1e-4;
    lookAt(engine, [0.01, 0.01, distance], [0.01, 0.01, 0]);
    const center = readPixels(engine, Math.floor(HEIGHT / 2), 1).subarray(
      Math.floor(WIDTH / 2) * 4,
      Math.floor(WIDTH / 2) * 4 + 4
    );
    expect(camera.near).toBeLessThan(distance);
    // The dark background is #262626; the plane is grey or white.
    expect(Math.max(center[0], center[1], center[2])).toBeGreaterThan(0x26 + 20);
  });

  it('snaps to Blender numpad views around the current target', async () => {
    const engine = createEngine();
    await engine.load(source(planeGlb, 'glb'));
    readyStats(engine);
    lookAt(engine, [0.3, 0.2, 1.5], [0.1, 0.05, 0]);
    const { camera, controls } = engine.testInternals();
    const distance = camera.position.distanceTo(controls.target);
    const cases = [
      ['front', false, [0, 0, 1]],
      ['front', true, [0, 0, -1]],
      ['right', false, [1, 0, 0]],
      ['right', true, [-1, 0, 0]],
      ['top', false, [0, 1, 0]],
      ['top', true, [0, -1, 0]],
    ] as const;
    for (const [direction, opposite, expected] of cases) {
      engine.setViewDirection(direction, opposite);
      const offset = camera.position.clone().sub(controls.target).normalize();
      expect(offset.x, `${direction} ${opposite}`).toBeCloseTo(expected[0], 4);
      expect(offset.y, `${direction} ${opposite}`).toBeCloseTo(expected[1], 4);
      expect(offset.z, `${direction} ${opposite}`).toBeCloseTo(expected[2], 4);
      expect(controls.target.x).toBeCloseTo(0.1);
      expect(controls.target.y).toBeCloseTo(0.05);
      expect(camera.position.distanceTo(controls.target)).toBeCloseTo(distance, 4);
    }
    // Top: screen up is glTF −Z, as in Blender's top view.
    engine.setViewDirection('top');
    const up = new Vector3(0, 1, 0).applyQuaternion(camera.quaternion);
    expect(up.z).toBeLessThan(-0.99);
  });

  it('captures a PNG and reports the camera in model space', async () => {
    const engine = createEngine();
    await engine.load(source(await offsetPlaneGlb(), 'glb'));
    readyStats(engine);
    expect(engine.testInternals().center[0]).toBeCloseTo(1000);
    const { png, camera } = await engine.captureView();
    const head = new Uint8Array(await png.slice(0, 8).arrayBuffer());
    expect([...head]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    expect(camera.target[0]).toBeCloseTo(1000, 3);
    expect(camera.position[0]).toBeGreaterThan(1000);
    expect(camera.fovDeg).toBe(35);
    const small = await engine.captureView(64);
    const bitmap = await createImageBitmap(small.png);
    expect(Math.max(bitmap.width, bitmap.height)).toBe(64);
    bitmap.close();
  });
});

/** A quad .gltf whose buffer and texture are separate files. */
async function quadGltfWithParts(imageUri: string) {
  const positions = new Float32Array([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0]);
  const uvs = new Float32Array([0, 1, 1, 1, 1, 0, 0, 0]);
  const indices = new Uint16Array([0, 1, 2, 0, 2, 3]);
  const bin = new Uint8Array(48 + 32 + 12);
  bin.set(new Uint8Array(positions.buffer), 0);
  bin.set(new Uint8Array(uvs.buffer), 48);
  bin.set(new Uint8Array(indices.buffer), 80);
  const canvas = document.createElement('canvas');
  canvas.width = 64;
  canvas.height = 32;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('No 2D context.');
  context.fillStyle = '#3366cc';
  context.fillRect(0, 0, 64, 32);
  const png = await new Promise<Blob>((resolve, reject) =>
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error('toBlob failed'))),
      'image/png'
    )
  );
  const json = {
    asset: { version: '2.0' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [
      { primitives: [{ attributes: { POSITION: 0, TEXCOORD_0: 1 }, indices: 2, material: 0 }] },
    ],
    materials: [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 } } }],
    textures: [{ source: 0 }],
    images: [{ uri: imageUri }],
    buffers: [{ uri: 'buf.bin', byteLength: bin.byteLength }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: 48 },
      { buffer: 0, byteOffset: 48, byteLength: 32 },
      { buffer: 0, byteOffset: 80, byteLength: 12 },
    ],
    accessors: [
      {
        bufferView: 0,
        componentType: 5126,
        count: 4,
        type: 'VEC3',
        min: [-1, -1, 0],
        max: [1, 1, 0],
      },
      { bufferView: 1, componentType: 5126, count: 4, type: 'VEC2' },
      { bufferView: 2, componentType: 5123, count: 6, type: 'SCALAR' },
    ],
  };
  return { text: JSON.stringify(json), bin: new Blob([bin]), png };
}

describe('ModelViewerEngine loading', () => {
  it('loads a .gltf whose buffer and percent-encoded texture are separate files', async () => {
    const engine = createEngine();
    const { text, bin, png } = await quadGltfWithParts('tex/a%20b.png');
    await engine.load(source(text, 'gltf', { 'buf.bin': bin, 'tex/a%20b.png': png }));
    const stats = readyStats(engine);
    expect(stats.triangles).toBe(2);
    expect(stats.textures[0]).toMatchObject({ name: 'a b.png', width: 64, height: 32 });
  });

  it('refuses a .gltf that refers to the internet without fetching it', async () => {
    const fetchSpy = vi.spyOn(window, 'fetch');
    const engine = createEngine();
    const { text, bin } = await quadGltfWithParts('http://example.invalid/x.png');
    await engine.load(source(text, 'gltf', { 'buf.bin': bin }));
    const status = engine.getSnapshot().status;
    expect(status.kind).toBe('error');
    expect(status.kind === 'error' ? status.message : '').toContain(
      'This model refers to a file on the internet (http://example.invalid/x.png); Maestro only loads files from the workspace.'
    );
    const fetched = fetchSpy.mock.calls.map(([input]) =>
      String(input instanceof Request ? input.url : input)
    );
    expect(fetched.filter((url) => /^https?:/i.test(url))).toEqual([]);
  });

  it('shows the resolvePart sentence when a part is missing', async () => {
    const engine = createEngine();
    const { text } = await quadGltfWithParts('tex.png');
    await engine.load(source(text, 'gltf', {}));
    const status = engine.getSnapshot().status;
    expect(status.kind === 'error' ? status.message : status.kind).toMatch(/is missing\.$/);
  });

  it.each([
    ['Draco', cubeDracoUrl],
    ['meshopt', cubeMeshoptUrl],
  ])('decodes the committed %s fixture', async (_name, url) => {
    const engine = createEngine();
    await engine.load(await fixtureSource(url));
    expect(readyStats(engine).triangles).toBe(12);
  });

  it('initialises the KTX2 transcoder from the bundled assets, in a worker', async () => {
    const renderer = new WebGLRenderer({ canvas: document.createElement('canvas') });
    const decoders = createGltfDecoders(renderer);
    try {
      // KTX2Loader fetches the transcoder through the router.
      await expect(decoders.ktx2.init()).resolves.toBeUndefined();
    } finally {
      decoders.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
    }
    // init() does not wait for the worker, so start the transcoder in a blob worker the way
    // KTX2Loader's BasisWorker does, from the same bundled script and wasm.
    const { basisJs, basisWasm } = decoderAssetUrls();
    const [script, wasm] = await Promise.all([
      fetch(basisJs).then((r) => r.text()),
      fetch(basisWasm).then((r) => r.arrayBuffer()),
    ]);
    expect(script).not.toContain('sourceMappingURL=data:');
    const body = `${script}
self.onmessage = (event) => {
  BASIS({ wasmBinary: event.data }).then(
    (module) => { module.initializeBasis(); self.postMessage('ready'); },
    (error) => self.postMessage('error: ' + error)
  );
};`;
    const workerUrl = objectUrl(new Blob([body], { type: 'text/javascript' }));
    const worker = new Worker(workerUrl);
    try {
      const reply = await new Promise<unknown>((resolve, reject) => {
        worker.onmessage = (event) => resolve(event.data);
        worker.onerror = (event) => reject(new Error(event.message));
        worker.postMessage(wasm, [wasm]);
      });
      expect(reply).toBe('ready');
    } finally {
      worker.terminate();
    }
  });
});

function variantsGltf(): string {
  const positions = new Float32Array([-1, -1, 0, 1, -1, 0, 0, 1, 0]);
  const base64 = btoa(String.fromCharCode(...new Uint8Array(positions.buffer)));
  return JSON.stringify({
    asset: { version: '2.0' },
    extensionsUsed: ['KHR_materials_variants'],
    extensions: { KHR_materials_variants: { variants: [{ name: 'Red' }, { name: 'Blue' }] } },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [
      {
        primitives: [
          {
            attributes: { POSITION: 0 },
            material: 0,
            extensions: {
              KHR_materials_variants: {
                mappings: [
                  { material: 0, variants: [0] },
                  { material: 1, variants: [1] },
                ],
              },
            },
          },
        ],
      },
    ],
    materials: [
      { name: 'red', pbrMetallicRoughness: { baseColorFactor: [1, 0, 0, 1] } },
      { name: 'blue', pbrMetallicRoughness: { baseColorFactor: [0, 0, 1, 1] } },
    ],
    buffers: [{ uri: `data:application/octet-stream;base64,${base64}`, byteLength: 36 }],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 36 }],
    accessors: [
      {
        bufferView: 0,
        componentType: 5126,
        count: 3,
        type: 'VEC3',
        min: [-1, -1, 0],
        max: [1, 1, 0],
      },
    ],
  });
}

describe('loadModel byte budget', () => {
  function partsGltf(count: number): string {
    return JSON.stringify({
      asset: { version: '2.0' },
      buffers: Array.from({ length: count }, (_, i) => ({ uri: `p${i}.bin`, byteLength: 100 })),
    });
  }

  it('refuses once the running total passes the cap, without starting more parts', async () => {
    const renderer = new WebGLRenderer({ canvas: document.createElement('canvas') });
    const decoders = createGltfDecoders(renderer);
    try {
      const text = partsGltf(8);
      const resolved: string[] = [];
      const model: ModelSource = {
        ...source(text, 'gltf'),
        resolvePart: async (uri) => {
          resolved.push(uri);
          return objectUrl(new Blob([new Uint8Array(100)]));
        },
      };
      const limit = new Blob([text]).size + 150;
      await expect(
        loadModel(model, { decoders, maxTextureSize: 8192, maxAnisotropy: 1, maxTotalBytes: limit })
      ).rejects.toThrow(/^This model and the files it refers to are more than/);
      // Parts run four at a time; once the budget is gone no further part is requested.
      expect(resolved.length).toBeLessThan(8);
    } finally {
      decoders.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
    }
  });

  it('refuses a file larger than the cap before reading it', async () => {
    const renderer = new WebGLRenderer({ canvas: document.createElement('canvas') });
    const decoders = createGltfDecoders(renderer);
    const fetchSpy = vi.spyOn(window, 'fetch');
    try {
      const model = source(partsGltf(0), 'gltf');
      await expect(
        loadModel(model, { decoders, maxTextureSize: 8192, maxAnisotropy: 1, maxTotalBytes: 10 })
      ).rejects.toThrow(/more than/);
      expect(fetchSpy.mock.calls.some(([input]) => String(input) === model.url)).toBe(false);
    } finally {
      decoders.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
    }
  });
});

describe('ModelViewerEngine variants and animation', () => {
  it('lists variants and swaps the material', async () => {
    const engine = createEngine();
    await engine.load(source(variantsGltf(), 'gltf'));
    expect(readyStats(engine).variants).toEqual(['Red', 'Blue']);
    const original = authoredMaterial(engine);
    expect(original.color.r).toBeCloseTo(1);
    engine.setVariant('Blue');
    await expect.poll(() => engine.getSnapshot().activeVariant).toBe('Blue');
    expect(authoredMaterial(engine).color.b).toBeCloseTo(1);
    expect(meshes(engine)[0].material).toBe(authoredMaterial(engine));
    engine.setVariant(null);
    await expect.poll(() => engine.getSnapshot().activeVariant).toBe(null);
    expect(authoredMaterial(engine)).toBe(original);
  });

  it('plays, seeks and lists clips', async () => {
    const engine = createEngine();
    await engine.load(source(planeGlb, 'glb'));
    readyStats(engine);
    expect(engine.getSnapshot().animation).toMatchObject({
      clips: ['Bob'],
      active: 0,
      playing: false,
    });
    engine.setPlaying(true);
    await expect
      .poll(() => engine.getSnapshot().animation?.time ?? 0, { timeout: 3000 })
      .toBeGreaterThan(0);
    engine.setPlaying(false);
    engine.seek(0.5);
    expect(engine.getSnapshot().animation?.time).toBeCloseTo(0.5);
    expect(engine.getSnapshot().animation?.duration).toBeCloseTo(1);
  });

  it('has no animation snapshot for a file without clips', async () => {
    const engine = createEngine();
    await engine.load(source(variantsGltf(), 'gltf'));
    readyStats(engine);
    expect(engine.getSnapshot().animation).toBeNull();
  });
});

describe('ModelViewerEngine lifecycle', () => {
  it('disposes twice without throwing and ignores a load after dispose', async () => {
    const engine = createEngine();
    await engine.load(source(planeGlb, 'glb'));
    engine.dispose();
    expect(() => engine.dispose()).not.toThrow();
    await expect(engine.load(source(planeGlb, 'glb'))).resolves.toBeUndefined();
  });

  it('frees what a load parsed when the viewer closed meanwhile', async () => {
    const close = vi.spyOn(ImageBitmap.prototype, 'close');
    const engine = createEngine();
    const unsubscribe = engine.subscribe(() => {
      const status = engine.getSnapshot().status;
      if (status.kind === 'loading' && status.phase === 'decoding') engine.dispose();
    });
    await engine.load(source(planeGlb, 'glb'));
    unsubscribe();
    // Both textures were decoded to ImageBitmaps and closed again; nothing was added.
    expect(close.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(engine.testInternals().pivot.children).toHaveLength(0);
  });
});
