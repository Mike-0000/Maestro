// The interactive 3D viewer engine (plan sections 2, 3 and 5.7). Imperative and framework-free:
// the React viewer subscribes with useSyncExternalStore and calls the methods below. Every
// fidelity rule (F1–F16) is applied here or in the modules it wires together.
import {
  AgXToneMapping,
  Box3,
  type CanvasTexture,
  Color,
  ColorManagement,
  GridHelper,
  Group,
  type Light,
  type Material,
  type Mesh,
  MOUSE,
  NeutralToneMapping,
  NoToneMapping,
  PerspectiveCamera,
  Raycaster,
  Scene,
  Sphere,
  SRGBColorSpace,
  type Texture,
  type ToneMapping,
  Vector2,
  Vector3,
  WebGLRenderer,
} from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import type {
  AnimationSnapshot,
  BackgroundChoice,
  CapturedView,
  ModelSource,
  ModelStats,
  ToneMappingChoice,
  Vec3,
  ViewCamera,
  ViewerSettings,
  ViewDirection,
  ViewerSnapshot,
  ViewerStatus,
} from '../types';
import { ClipPlayer } from './animation';
import { defaultPose, framePose, type CameraPose, gridLayout, VIEW_FOV_DEG } from './camera-fit';
import { clipPlanes } from './clip-planes';
import { createGltfDecoders, type GltfDecoders } from './decoders';
import { type AuthoredMaterial, DisplayModes } from './display-modes';
import { disposeObject, disposeTexture } from './dispose';
import { Environments } from './environment';
import { TexelView } from './fidelity';
import { disposeLoadedModel, LoadCancelledError, type LoadedModel, loadModel } from './load-model';
import { buildStats } from './stats';
import { createUvCheckerTexture } from './uv-checker-texture';
import { MaterialVariants } from './variants';
import { HELPER_LAYER, WireframePass } from './wireframe-pass';

export const DEFAULT_VIEWER_SETTINGS: ViewerSettings = {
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
};

/**
 * Stage background colours. They belong to the 3D canvas content, not to the UI theme, so they
 * are fixed values rather than theme tokens. `checker` is a transparent clear with the board's
 * CHECKERBOARD_STYLE behind the canvas (applied by the React viewer).
 */
export const BACKGROUND_COLORS: Readonly<Record<Exclude<BackgroundChoice, 'checker'>, number>> = {
  dark: 0x262626,
  grey: 0x6b6b6b,
  light: 0xe6e6e6,
};

/** F8. Set to false if reversed depth ever shows artefacts; the adaptive clip planes remain. */
export const USE_REVERSED_DEPTH = true;

/** Double-click "orbit around this point" glide time. */
const RETARGET_MS = 200;
/** The animation time is published at most this often. */
const TIME_PUBLISH_MS = 100;

/** The developer's choices for this session: moving between items keeps them. */
let lastSettings: Partial<ViewerSettings> = {};

const TONE_MAPPINGS: Readonly<Record<ToneMappingChoice, ToneMapping>> = {
  neutral: NeutralToneMapping,
  agx: AgXToneMapping,
  none: NoToneMapping,
};

function isLightBackground(background: BackgroundChoice): boolean {
  return background === 'light' || background === 'checker';
}

function vec3(v: Vector3): Vec3 {
  return [v.x, v.y, v.z];
}

export type ModelViewerEngineOptions = {
  canvas: HTMLCanvasElement;
  container: HTMLElement;
  settings?: Partial<ViewerSettings>;
  /**
   * Test hook: behave as if the GPU's texture limit were lower. three then really scales textures
   * down, and the viewer reports and warns about it exactly as it would on such a GPU.
   */
  limits?: { maxTextureSize?: number };
};

/** Internals exposed for the engine's browser tests only. Not part of the viewer API. */
export type ModelViewerTestInternals = {
  readonly renderer: WebGLRenderer;
  readonly scene: Scene;
  readonly camera: PerspectiveCamera;
  readonly controls: OrbitControls;
  readonly pivot: Group;
  readonly radius: number;
  readonly center: Vec3;
  readonly textures: readonly Texture[];
  readonly authored: ReadonlyMap<Mesh, AuthoredMaterial>;
  renderNow(): void;
};

export class ModelViewerEngine {
  private readonly canvas: HTMLCanvasElement;
  private readonly container: HTMLElement;
  private readonly renderer: WebGLRenderer;
  private readonly scene = new Scene();
  private readonly camera = new PerspectiveCamera(VIEW_FOV_DEG, 1, 0.01, 1000);
  private readonly controls: OrbitControls;
  /** Holds the model, offset by minus its bounding-box centre (F8 re-centring). */
  private readonly pivot = new Group();
  private readonly decoders: GltfDecoders;
  private readonly environments: Environments;
  private readonly displayModes: DisplayModes;
  private readonly wireframe = new WireframePass();
  private readonly raycaster = new Raycaster();
  private readonly maxTextureSize: number;
  private texelView = new TexelView();
  private uvChecker: CanvasTexture | null = null;
  private grid: GridHelper | null = null;

  private model: LoadedModel | null = null;
  private readonly authored = new Map<Mesh, AuthoredMaterial>();
  private variants: MaterialVariants | null = null;
  private readonly variantFinalMaterials = new Set<Material>();
  private clips: ClipPlayer | null = null;
  /** Model-space centre of the bounding box; world origin after re-centring. */
  private readonly center = new Vector3();
  private radius = 1;
  /** Floor height in world space (bounding-box bottom after re-centring). */
  private floorY = 0;
  private cssWidth = 0;
  private cssHeight = 0;

  private settings: ViewerSettings;
  private snapshot: ViewerSnapshot;
  private readonly listeners = new Set<() => void>();
  private loadSeq = 0;
  private disposed = false;
  private contextLost = false;
  private frameHandle: number | null = null;
  private lastTick = 0;
  private lastTimePublish = 0;
  private retarget: { from: Vector3; to: Vector3; start: number } | null = null;
  private readonly resizeObserver: ResizeObserver;
  private dprQuery: MediaQueryList | null = null;

  constructor(options: ModelViewerEngineOptions) {
    this.canvas = options.canvas;
    this.container = options.container;
    this.settings = { ...DEFAULT_VIEWER_SETTINGS, ...lastSettings, ...options.settings };

    // F6, F8: MSAA on the default framebuffer, reversed depth where EXT_clip_control exists.
    this.renderer = new WebGLRenderer({
      canvas: this.canvas,
      antialias: true,
      alpha: true,
      powerPreference: 'high-performance',
      reversedDepthBuffer: USE_REVERSED_DEPTH,
    });
    // F2: the defaults, stated so a future default change cannot slip in unnoticed.
    ColorManagement.enabled = true;
    this.renderer.outputColorSpace = SRGBColorSpace;
    // F6: full-resolution transmission.
    this.renderer.transmissionResolutionScale = 1;
    const actualMax = this.renderer.capabilities.maxTextureSize;
    this.maxTextureSize = Math.min(options.limits?.maxTextureSize ?? actualMax, actualMax);
    // three reads this when it uploads, so the test hook makes it really scale down (F1).
    this.renderer.capabilities.maxTextureSize = this.maxTextureSize;

    this.decoders = createGltfDecoders(this.renderer);
    this.environments = new Environments(this.renderer);
    this.displayModes = new DisplayModes(() => this.getUvChecker());

    this.scene.add(this.pivot);
    this.camera.layers.enable(HELPER_LAYER);

    // F9: Blender-like navigation that can get right up to a surface.
    this.controls = new OrbitControls(this.camera, this.canvas);
    this.controls.zoomToCursor = true;
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.12;
    this.controls.screenSpacePanning = true;
    // Shift + a ROTATE drag pans, so Shift+middle-drag pans like Blender.
    this.controls.mouseButtons = { LEFT: MOUSE.ROTATE, MIDDLE: MOUSE.ROTATE, RIGHT: MOUSE.PAN };
    this.controls.addEventListener('change', this.requestRender);

    this.canvas.addEventListener('dblclick', this.onDoubleClick);
    this.canvas.addEventListener('webglcontextlost', this.onContextLost);

    this.snapshot = {
      status: { kind: 'loading', phase: 'reading' },
      settings: this.settings,
      stats: null,
      animation: null,
      activeVariant: null,
      warnings: [],
    };

    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(this.container);
    this.applySettings(this.settings, null);
    this.watchDevicePixelRatio();
    this.resize();
  }

  // ---------------------------------------------------------------------------------------------
  // Store surface (bound, so they can be passed to useSyncExternalStore as they are)

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): ViewerSnapshot => this.snapshot;

  private publish(patch: Partial<ViewerSnapshot>): void {
    if (this.disposed) return;
    this.snapshot = { ...this.snapshot, ...patch };
    for (const listener of [...this.listeners]) listener();
  }

  private setStatus(status: ViewerStatus): void {
    this.publish({ status });
  }

  // ---------------------------------------------------------------------------------------------
  // Loading

  async load(source: ModelSource): Promise<void> {
    if (this.disposed) return;
    const seq = ++this.loadSeq;
    const stale = () => this.disposed || seq !== this.loadSeq;
    this.clearModel();
    this.publish({
      status: { kind: 'loading', phase: 'reading' },
      stats: null,
      animation: null,
      activeVariant: null,
      warnings: [],
    });
    try {
      const model = await loadModel(source, {
        decoders: this.decoders,
        maxTextureSize: this.maxTextureSize,
        maxAnisotropy: this.renderer.capabilities.getMaxAnisotropy(),
        onPhase: (phase) => {
          if (!stale()) this.setStatus({ kind: 'loading', phase });
        },
        isCancelled: stale,
      });
      if (stale()) {
        disposeLoadedModel(model);
        return;
      }
      this.installModel(model);
      this.setStatus({ kind: 'loading', phase: 'uploading' });
      await this.renderer.compileAsync(this.scene, this.camera);
      // A newer load or dispose has already cleared this model.
      if (stale() || this.contextLost) return;

      // First frame: uploads every texture at its native size; count draw calls on a plain pass.
      this.updateClipPlanes();
      this.renderer.render(this.scene, this.camera);
      const drawCalls = this.renderer.info.render.calls;
      if (this.settings.wireframe) this.renderNow();

      const size = new Box3().setFromObject(model.root).getSize(new Vector3());
      const stats = buildStats({
        model,
        renderer: this.renderer,
        maxTextureSize: this.maxTextureSize,
        sizeMeters: vec3(size),
        gridSquareMeters: gridLayout(this.radius).square,
        drawCalls,
      });
      this.publish({
        status: { kind: 'ready' },
        stats,
        animation: this.animationSnapshot(),
        warnings: model.warnings,
      });
    } catch (error) {
      if (error instanceof LoadCancelledError || stale()) return;
      const message = error instanceof Error ? error.message : String(error);
      this.clearModel();
      this.setStatus({ kind: 'error', message });
    }
  }

  private installModel(model: LoadedModel): void {
    this.model = model;
    // F8: measure in model space, then offset the pivot so the box centre is the world origin.
    this.pivot.position.set(0, 0, 0);
    this.pivot.add(model.root);
    this.pivot.updateMatrixWorld(true);
    const box = new Box3().setFromObject(model.root);
    if (box.isEmpty()) {
      this.center.set(0, 0, 0);
      this.radius = 1;
      this.floorY = 0;
    } else {
      box.getCenter(this.center);
      const sphere = box.getBoundingSphere(new Sphere());
      this.radius = sphere.radius > 0 && Number.isFinite(sphere.radius) ? sphere.radius : 1;
      this.floorY = box.min.y - this.center.y;
    }
    this.pivot.position.copy(this.center).negate();
    this.pivot.updateMatrixWorld(true);

    model.root.traverse((object) => {
      const mesh = object as Mesh;
      if (mesh.isMesh) this.authored.set(mesh, mesh.material);
    });
    this.variants =
      model.variants.length > 0
        ? new MaterialVariants(model.root, model.parser, model.variants)
        : null;
    this.clips =
      model.gltf.animations.length > 0 ? new ClipPlayer(model.root, model.gltf.animations) : null;

    this.controls.minDistance = this.radius * 1e-4;
    this.controls.maxDistance = this.radius * 50;
    this.applyModelSettings();
    this.rebuildGrid();
    this.resetView();
  }

  private clearModel(): void {
    this.retarget = null;
    const model = this.model;
    if (!model) return;
    this.model = null;
    this.clips?.dispose();
    this.clips = null;
    this.variants = null;
    // Put the authored materials back so disposal sees them, then free everything.
    for (const [mesh, material] of this.authored) mesh.material = material;
    this.authored.clear();
    this.texelView.apply([], false);
    this.texelView = new TexelView();
    this.displayModes.dispose();
    disposeLoadedModel(model);
    for (const material of this.variantFinalMaterials) material.dispose();
    this.variantFinalMaterials.clear();
    this.pivot.clear();
    this.requestRender();
  }

  // ---------------------------------------------------------------------------------------------
  // Settings

  update(patch: Partial<ViewerSettings>): void {
    if (this.disposed) return;
    const previous = this.settings;
    const next = { ...previous, ...patch };
    this.settings = next;
    lastSettings = { ...next };
    this.applySettings(next, previous);
    this.publish({ settings: next });
  }

  private applySettings(next: ViewerSettings, previous: ViewerSettings | null): void {
    const changed = <K extends keyof ViewerSettings>(key: K) =>
      previous === null || previous[key] !== next[key];

    // F7
    this.renderer.toneMapping = TONE_MAPPINGS[next.toneMapping];
    this.renderer.toneMappingExposure = 2 ** next.exposureStops;

    if (changed('environment')) this.scene.environment = this.environments.get(next.environment);
    this.scene.environmentRotation.y = (next.lightAngleDeg * Math.PI) / 180;

    if (changed('background')) {
      this.scene.background =
        next.background === 'checker' ? null : new Color(BACKGROUND_COLORS[next.background]);
      this.renderer.setClearColor(0x000000, 0);
      this.wireframe.setColor(isLightBackground(next.background) ? 0x000000 : 0xffffff);
      this.rebuildGrid();
    }
    if (changed('grid')) this.rebuildGrid();
    if (changed('supersample')) {
      this.applyPixelRatio();
      this.refreshGpuStats();
    }
    if (changed('display') || changed('showTexels') || changed('modelLights')) {
      this.applyModelSettings();
    }
    this.requestRender();
  }

  /** Display mode, texel view and model lights: the settings that act on the loaded model. */
  private applyModelSettings(): void {
    if (!this.model) return;
    this.displayModes.apply(this.authored, this.settings.display);
    const textures = this.model.textureUses.map((use) => use.texture);
    if (this.uvChecker) textures.push(this.uvChecker);
    this.texelView.apply(textures, this.settings.showTexels);
    this.model.root.traverse((object) => {
      if ((object as Light).isLight) object.visible = this.settings.modelLights;
    });
  }

  private getUvChecker(): Texture {
    if (!this.uvChecker) {
      this.uvChecker = createUvCheckerTexture(this.renderer.capabilities.getMaxAnisotropy());
    }
    return this.uvChecker;
  }

  private rebuildGrid(): void {
    if (this.grid) {
      this.grid.removeFromParent();
      this.grid.geometry.dispose();
      (this.grid.material as Material).dispose();
      this.grid = null;
    }
    if (!this.settings.grid || !this.model) return;
    const layout = gridLayout(this.radius);
    const light = isLightBackground(this.settings.background);
    const grid = new GridHelper(
      layout.size,
      layout.divisions,
      light ? 0x7a7a7a : 0x8a8a8a,
      light ? 0xb0b0b0 : 0x4a4a4a
    );
    const material = grid.material as Material;
    material.toneMapped = false;
    grid.position.y = this.floorY;
    grid.layers.set(HELPER_LAYER);
    this.scene.add(grid);
    this.grid = grid;
  }

  // ---------------------------------------------------------------------------------------------
  // Camera

  private aspect(): number {
    return this.cssHeight > 0 ? this.cssWidth / this.cssHeight : 1;
  }

  private setPose(pose: CameraPose): void {
    this.retarget = null;
    this.camera.position.set(...pose.position);
    this.controls.target.set(...pose.target);
    this.controls.update();
    this.requestRender();
  }

  frame(): void {
    if (this.disposed) return;
    this.setPose(
      framePose(
        vec3(this.camera.position),
        vec3(this.controls.target),
        [0, 0, 0],
        this.radius,
        this.aspect()
      )
    );
  }

  resetView(): void {
    if (this.disposed) return;
    this.setPose(defaultPose([0, 0, 0], this.radius, this.aspect()));
  }

  /**
   * Blender numpad views (1, 3, 7; Ctrl for the opposite side): snaps the camera to look along
   * an axis, keeping the orbit target and distance. Top and bottom keep a hair of +Z offset so
   * the screen's up is glTF −Z (top) or +Z (bottom), as in Blender.
   */
  setViewDirection(direction: ViewDirection, opposite = false): void {
    if (this.disposed) return;
    const sign = opposite ? -1 : 1;
    const offset =
      direction === 'front'
        ? new Vector3(0, 0, sign)
        : direction === 'right'
          ? new Vector3(sign, 0, 0)
          : new Vector3(0, sign, 1e-6).normalize();
    const target = this.controls.target.clone();
    const distance = Math.max(this.camera.position.distanceTo(target), this.controls.minDistance);
    this.setPose({
      position: vec3(offset.multiplyScalar(distance).add(target)),
      target: vec3(target),
    });
  }

  private onDoubleClick = (event: MouseEvent): void => {
    if (!this.model || this.disposed) return;
    const rect = this.canvas.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return;
    const ndc = new Vector2(
      ((event.clientX - rect.left) / rect.width) * 2 - 1,
      -((event.clientY - rect.top) / rect.height) * 2 + 1
    );
    this.raycaster.setFromCamera(ndc, this.camera);
    const hit = this.raycaster.intersectObject(this.pivot, true).find((h) => h.object.visible);
    if (!hit) return;
    this.retarget = {
      from: this.controls.target.clone(),
      to: hit.point.clone(),
      start: performance.now(),
    };
    this.requestRender();
  };

  /** F8: near/far from the pure clipPlanes() for the current camera. */
  private updateClipPlanes(): void {
    const distToTarget = Math.max(this.camera.position.distanceTo(this.controls.target), 1e-12);
    const distToCenter = this.camera.position.length();
    let extent = this.radius;
    if (this.grid) {
      const half = gridLayout(this.radius).size / 2;
      extent = Math.max(extent, Math.hypot(half, half, this.floorY));
    }
    const { near, far } = clipPlanes({ distToTarget, distToCenter, radius: this.radius, extent });
    if (this.camera.near !== near || this.camera.far !== far) {
      this.camera.near = near;
      this.camera.far = far;
      this.camera.updateProjectionMatrix();
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Rendering (F16: on demand only)

  private requestRender = (): void => {
    if (this.disposed || this.contextLost || this.frameHandle !== null) return;
    this.frameHandle = requestAnimationFrame(this.tick);
  };

  private tick = (now: number): void => {
    this.frameHandle = null;
    if (this.disposed || this.contextLost) return;
    const delta = this.lastTick > 0 ? Math.min((now - this.lastTick) / 1000, 0.1) : 0;
    this.lastTick = now;
    let again = false;

    if (this.retarget) {
      const t = Math.min((performance.now() - this.retarget.start) / RETARGET_MS, 1);
      const eased = 1 - (1 - t) ** 3;
      this.controls.target.lerpVectors(this.retarget.from, this.retarget.to, eased);
      if (t >= 1) this.retarget = null;
      else again = true;
    }
    if (this.controls.update()) again = true;
    if (this.clips?.advance(delta)) {
      again = true;
      if (now - this.lastTimePublish >= TIME_PUBLISH_MS) {
        this.lastTimePublish = now;
        this.publish({ animation: this.animationSnapshot() });
      }
    }
    this.renderNow();
    if (again) this.requestRender();
    else this.lastTick = 0;
  };

  private renderNow(): void {
    if (this.disposed || this.contextLost) return;
    this.updateClipPlanes();
    if (this.settings.wireframe && this.model) {
      this.wireframe.render(this.renderer, this.scene, this.camera, this.pivot);
    } else {
      this.renderer.render(this.scene, this.camera);
    }
  }

  private resize(): void {
    if (this.disposed) return;
    const width = this.container.clientWidth;
    const height = this.container.clientHeight;
    if (width === 0 || height === 0) return;
    if (width === this.cssWidth && height === this.cssHeight) return;
    this.cssWidth = width;
    this.cssHeight = height;
    this.applyPixelRatio();
    this.renderer.setSize(width, height, false);
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    this.refreshGpuStats();
    // Render synchronously so the resized canvas never shows a cleared frame.
    this.renderNow();
  }

  /** F5: the display's pixel ratio uncapped (2× with Supersample), within the GPU's limits. */
  private applyPixelRatio(): void {
    const dpr = window.devicePixelRatio || 1;
    let ratio = this.settings.supersample ? dpr * 2 : dpr;
    if (this.cssWidth > 0 && this.cssHeight > 0) {
      const gl = this.renderer.getContext();
      const maxRenderbuffer = gl.getParameter(gl.MAX_RENDERBUFFER_SIZE) as number;
      const viewport = gl.getParameter(gl.MAX_VIEWPORT_DIMS) as Int32Array;
      ratio = Math.min(
        ratio,
        Math.min(maxRenderbuffer, viewport[0]) / this.cssWidth,
        Math.min(maxRenderbuffer, viewport[1]) / this.cssHeight
      );
    }
    if (this.renderer.getPixelRatio() !== ratio) this.renderer.setPixelRatio(ratio);
  }

  private onDevicePixelRatioChange = (): void => {
    this.watchDevicePixelRatio();
    this.applyPixelRatio();
    this.refreshGpuStats();
    this.requestRender();
  };

  /** Re-applies the pixel ratio when the window moves to a monitor with another density. */
  private watchDevicePixelRatio(): void {
    this.dprQuery?.removeEventListener('change', this.onDevicePixelRatioChange);
    if (this.disposed || typeof window.matchMedia !== 'function') return;
    this.dprQuery = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
    this.dprQuery.addEventListener('change', this.onDevicePixelRatioChange);
  }

  private refreshGpuStats(): void {
    const stats = this.snapshot.stats;
    if (!stats) return;
    const buffer = this.renderer.getDrawingBufferSize(new Vector2());
    const gpu: ModelStats['gpu'] = {
      ...stats.gpu,
      drawingBuffer: [buffer.x, buffer.y],
      pixelRatio: this.renderer.getPixelRatio(),
    };
    this.publish({ stats: { ...stats, gpu } });
  }

  private onContextLost = (event: Event): void => {
    event.preventDefault();
    this.contextLost = true;
    if (this.frameHandle !== null) cancelAnimationFrame(this.frameHandle);
    this.frameHandle = null;
    // Invalidate any load in flight; the viewer offers "Reload viewer", which remounts.
    this.loadSeq++;
    this.setStatus({ kind: 'context-lost' });
  };

  // ---------------------------------------------------------------------------------------------
  // Variants and animation

  setVariant(name: string | null): void {
    const variants = this.variants;
    if (!variants || this.disposed) return;
    const seq = this.loadSeq;
    void variants.resolve(name).then(
      (materials) => {
        if (this.disposed || seq !== this.loadSeq || this.variants !== variants) return;
        for (const [mesh, material] of materials) {
          this.authored.set(mesh, material);
          for (const m of Array.isArray(material) ? material : [material]) {
            this.variantFinalMaterials.add(m);
          }
        }
        this.applyModelSettings();
        this.publish({ activeVariant: name });
        this.requestRender();
      },
      (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        this.publish({
          warnings: [...this.snapshot.warnings, `The variant could not be shown: ${message}`],
        });
      }
    );
  }

  private animationSnapshot(): AnimationSnapshot | null {
    const clips = this.clips;
    if (!clips) return null;
    return {
      clips: clips.names,
      active: clips.active,
      playing: clips.isPlaying,
      time: clips.time,
      duration: clips.duration,
      speed: clips.playbackSpeed,
    };
  }

  selectClip(index: number): void {
    if (!this.clips) return;
    this.clips.select(index);
    this.publish({ animation: this.animationSnapshot() });
    this.requestRender();
  }

  setPlaying(playing: boolean): void {
    if (!this.clips) return;
    this.clips.setPlaying(playing);
    this.lastTick = 0;
    this.publish({ animation: this.animationSnapshot() });
    this.requestRender();
  }

  seek(seconds: number): void {
    if (!this.clips) return;
    this.clips.seek(seconds);
    this.publish({ animation: this.animationSnapshot() });
    this.requestRender();
  }

  setSpeed(speed: number): void {
    if (!this.clips) return;
    this.clips.setSpeed(speed);
    this.publish({ animation: this.animationSnapshot() });
  }

  // ---------------------------------------------------------------------------------------------
  // Capture

  /**
   * Renders once and encodes the frame as PNG in the same task (no preserveDrawingBuffer
   * needed). The long edge is scaled to at most `maxEdge`. The camera is reported in the
   * model's own coordinates (glTF axes, metres), with the re-centring undone.
   */
  async captureView(maxEdge = 2048): Promise<CapturedView> {
    if (this.disposed || this.contextLost) throw new Error('The 3D viewer is not running.');
    if (!this.model || this.snapshot.status.kind !== 'ready') {
      throw new Error('The model is not shown yet.');
    }
    const camera: ViewCamera = {
      position: vec3(this.camera.position.clone().add(this.center)),
      target: vec3(this.controls.target.clone().add(this.center)),
      fovDeg: this.camera.fov,
    };
    this.renderNow();
    let target: HTMLCanvasElement = this.canvas;
    const longEdge = Math.max(this.canvas.width, this.canvas.height);
    if (longEdge > maxEdge) {
      const scale = maxEdge / longEdge;
      const scaled = document.createElement('canvas');
      scaled.width = Math.max(1, Math.round(this.canvas.width * scale));
      scaled.height = Math.max(1, Math.round(this.canvas.height * scale));
      const context = scaled.getContext('2d');
      if (!context) throw new Error('The view could not be captured.');
      context.imageSmoothingQuality = 'high';
      context.drawImage(this.canvas, 0, 0, scaled.width, scaled.height);
      target = scaled;
    }
    const png = await new Promise<Blob>((resolve, reject) => {
      target.toBlob(
        (blob) => (blob ? resolve(blob) : reject(new Error('The view could not be captured.'))),
        'image/png'
      );
    });
    return { png, camera };
  }

  // ---------------------------------------------------------------------------------------------
  // Teardown

  /** Idempotent. Frees GPU memory, decoder workers, ImageBitmaps and the WebGL context. */
  dispose(): void {
    if (this.disposed) return;
    this.clearModel();
    this.disposed = true;
    this.loadSeq++;
    if (this.frameHandle !== null) cancelAnimationFrame(this.frameHandle);
    this.frameHandle = null;
    this.resizeObserver.disconnect();
    this.dprQuery?.removeEventListener('change', this.onDevicePixelRatioChange);
    this.dprQuery = null;
    this.canvas.removeEventListener('dblclick', this.onDoubleClick);
    this.canvas.removeEventListener('webglcontextlost', this.onContextLost);
    this.controls.removeEventListener('change', this.requestRender);
    this.controls.dispose();
    this.displayModes.dispose();
    this.wireframe.dispose();
    if (this.uvChecker) disposeTexture(this.uvChecker);
    this.uvChecker = null;
    if (this.grid) disposeObject(this.grid);
    this.grid = null;
    this.scene.environment = null;
    this.scene.background = null;
    this.environments.dispose();
    this.decoders.dispose();
    this.renderer.dispose();
    this.renderer.forceContextLoss();
    this.listeners.clear();
  }

  /** For the engine's browser tests only. */
  testInternals(): ModelViewerTestInternals {
    return {
      renderer: this.renderer,
      scene: this.scene,
      camera: this.camera,
      controls: this.controls,
      pivot: this.pivot,
      radius: this.radius,
      center: vec3(this.center),
      textures: this.model ? this.model.textureUses.map((use) => use.texture) : [],
      authored: this.authored,
      renderNow: () => this.renderNow(),
    };
  }
}
