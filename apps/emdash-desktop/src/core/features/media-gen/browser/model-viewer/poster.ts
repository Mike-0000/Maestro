// Static posters for 3D model tiles. One hidden WebGL renderer is shared by every poster and
// reused; posters render one at a time (FIFO), the model is disposed after each one, and the
// renderer itself is disposed after 30 s without work. The board imports this module lazily.
//
// A poster that takes longer than 60 s rejects its caller at once, but the queue still waits
// until that job has really stopped (it is cancelled and stops at its next check), so two jobs
// never share the renderer, and the idle timer never disposes the renderer under a job.
import {
  Box3,
  Group,
  PerspectiveCamera,
  Scene,
  Sphere,
  SRGBColorSpace,
  NeutralToneMapping,
  Vector3,
  WebGLRenderer,
} from 'three';
import { defaultPose, VIEW_FOV_DEG } from './engine/camera-fit';
import { clipPlanes } from './engine/clip-planes';
import { createGltfDecoders, type GltfDecoders } from './engine/decoders';
import { Environments } from './engine/environment';
import { disposeLoadedModel, LoadCancelledError, loadModel } from './engine/load-model';
import type { ModelPosterRequest, RenderModelPoster } from './types';

const IDLE_DISPOSE_MS = 30_000;
const POSTER_TIMEOUT_MS = 60_000;
let posterTimeoutMs = POSTER_TIMEOUT_MS;
const TIMEOUT_MESSAGE = 'Rendering the preview took too long.';

type PosterContext = {
  readonly canvas: HTMLCanvasElement;
  readonly renderer: WebGLRenderer;
  readonly decoders: GltfDecoders;
  readonly environments: Environments;
  lost: boolean;
};

let shared: PosterContext | null = null;
let idleTimer: ReturnType<typeof setTimeout> | null = null;
let queue: Promise<void> = Promise.resolve();
let pending = 0;
let created = 0;

function createContext(): PosterContext {
  const canvas = document.createElement('canvas');
  const renderer = new WebGLRenderer({
    canvas,
    antialias: true,
    alpha: true,
    preserveDrawingBuffer: true,
    powerPreference: 'high-performance',
    reversedDepthBuffer: true,
  });
  renderer.setPixelRatio(1);
  renderer.outputColorSpace = SRGBColorSpace;
  renderer.toneMapping = NeutralToneMapping;
  renderer.toneMappingExposure = 1;
  renderer.transmissionResolutionScale = 1;
  renderer.setClearColor(0x000000, 0);
  const context: PosterContext = {
    canvas,
    renderer,
    decoders: createGltfDecoders(renderer),
    environments: new Environments(renderer),
    lost: false,
  };
  canvas.addEventListener('webglcontextlost', (event) => {
    event.preventDefault();
    context.lost = true;
  });
  created++;
  return context;
}

function disposeContext(context: PosterContext): void {
  context.environments.dispose();
  context.decoders.dispose();
  context.renderer.dispose();
  context.renderer.forceContextLoss();
}

function acquire(): PosterContext {
  if (idleTimer !== null) clearTimeout(idleTimer);
  idleTimer = null;
  if (shared?.lost) {
    disposeContext(shared);
    shared = null;
  }
  shared ??= createContext();
  return shared;
}

function scheduleIdleDispose(): void {
  if (idleTimer !== null) clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    idleTimer = null;
    if (pending > 0 || !shared) return;
    disposeContext(shared);
    shared = null;
  }, IDLE_DISPOSE_MS);
}

function canvasToPng(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error('The preview could not be encoded.'))),
      'image/png'
    );
  });
}

async function renderOne(request: ModelPosterRequest, isCancelled: () => boolean): Promise<Blob> {
  const context = acquire();
  const { renderer, canvas } = context;
  const stopped = () => isCancelled() || context.lost;
  const model = await loadModel(request.source, {
    decoders: context.decoders,
    maxTextureSize: renderer.capabilities.maxTextureSize,
    maxAnisotropy: renderer.capabilities.getMaxAnisotropy(),
    isCancelled: stopped,
  });
  if (stopped()) {
    disposeLoadedModel(model);
    throw new LoadCancelledError();
  }
  // Each job has its own scene, pivot and camera; only the renderer and its caches are shared.
  const scene = new Scene();
  scene.environment = context.environments.get('studio');
  const camera = new PerspectiveCamera(VIEW_FOV_DEG, 4 / 3, 0.01, 1000);
  const pivot = new Group();
  try {
    pivot.add(model.root);
    pivot.updateMatrixWorld(true);
    const box = new Box3().setFromObject(model.root);
    const center = box.isEmpty() ? new Vector3() : box.getCenter(new Vector3());
    const sphereRadius = box.isEmpty() ? 1 : box.getBoundingSphere(new Sphere()).radius;
    const radius = sphereRadius > 0 && Number.isFinite(sphereRadius) ? sphereRadius : 1;
    pivot.position.copy(center).negate();
    scene.add(pivot);

    const width = Math.max(1, Math.round(request.width));
    const height = Math.max(1, Math.round(request.height));
    renderer.setSize(width, height, false);
    camera.aspect = width / height;
    const pose = defaultPose([0, 0, 0], radius, camera.aspect);
    camera.position.set(...pose.position);
    camera.lookAt(...pose.target);
    const distance = camera.position.length();
    const planes = clipPlanes({
      distToTarget: distance,
      distToCenter: distance,
      radius,
      extent: radius,
    });
    camera.near = planes.near;
    camera.far = planes.far;
    camera.updateProjectionMatrix();

    await renderer.compileAsync(scene, camera);
    if (stopped()) throw new LoadCancelledError();
    renderer.render(scene, camera);
    return await canvasToPng(canvas);
  } finally {
    scene.remove(pivot);
    scene.environment = null;
    disposeLoadedModel(model);
  }
}

/**
 * Renders a poster of a model: studio light, neutral tone mapping, transparent background,
 * framed like the viewer's initial view. Rejects with a sentence on failure or after 60 s.
 */
export const renderModelPoster: RenderModelPoster = (request) => {
  pending++;
  let cancelled = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let startTimer = () => {};
  const timedOut = new Promise<never>((_, reject) => {
    startTimer = () => {
      timer = setTimeout(() => {
        cancelled = true;
        reject(new Error(TIMEOUT_MESSAGE));
      }, posterTimeoutMs);
    };
  });
  // The work itself: the queue waits for it to settle, whatever happened to the caller.
  const work = queue.then(() => {
    startTimer();
    return renderOne(request, () => cancelled);
  });
  const settle = () => {
    if (timer !== null) clearTimeout(timer);
    pending--;
    scheduleIdleDispose();
  };
  queue = work.then(settle, settle);
  return Promise.race([work, timedOut]).catch((error: unknown) => {
    throw error instanceof Error ? error : new Error(String(error));
  });
};

/** For tests: shorten the per-poster timeout (null restores 60 s). */
export function setPosterTimeoutForTests(ms: number | null): void {
  posterTimeoutMs = ms ?? POSTER_TIMEOUT_MS;
}

/** For tests: how many poster renderers were created, and whether one is alive now. */
export function posterRendererStats(): { created: number; alive: boolean } {
  return { created, alive: shared !== null };
}

/** For tests and teardown: dispose the shared renderer now. */
export function disposePosterRenderer(): void {
  if (idleTimer !== null) clearTimeout(idleTimer);
  idleTimer = null;
  if (shared) disposeContext(shared);
  shared = null;
}
