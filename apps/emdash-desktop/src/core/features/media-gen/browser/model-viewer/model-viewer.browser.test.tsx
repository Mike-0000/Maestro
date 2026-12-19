import { act, createRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  AnimationClip,
  CanvasTexture,
  Mesh,
  MeshStandardMaterial,
  PlaneGeometry,
  Scene,
  SRGBColorSpace,
  VectorKeyframeTrack,
} from 'three';
import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_VIEWER_SETTINGS, ModelViewerEngine } from './engine/model-viewer-engine';
import ModelViewer from './model-viewer';
import type { ModelSource, ModelViewerHandle } from './types';
import '@emdash/ui/style.css';

// Real engine, real WebGL2 (SwiftShader in headless Chromium). Fixtures are built here with
// GLTFExporter rather than committed: a plane with a 2048 × 1024 base colour texture and one clip,
// and the same plane without clips.

function patternTexture(width: number, height: number, name: string): CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('No 2D context for the fixture texture');
  context.fillStyle = '#808080';
  context.fillRect(0, 0, width, height);
  context.fillStyle = '#ffffff';
  for (let x = 0; x < width; x += 16) context.fillRect(x, 0, 1, height);
  const texture = new CanvasTexture(canvas);
  texture.name = name;
  texture.colorSpace = SRGBColorSpace;
  return texture;
}

async function planeGlb(withClip: boolean): Promise<ArrayBuffer> {
  const scene = new Scene();
  const mesh = new Mesh(
    new PlaneGeometry(2, 1),
    new MeshStandardMaterial({ map: patternTexture(2048, 1024, 'albedo') })
  );
  mesh.name = 'Plane';
  scene.add(mesh);
  const animations = withClip
    ? [
        new AnimationClip('Bob', 1.5, [
          new VectorKeyframeTrack('Plane.position', [0, 0.75, 1.5], [0, 0, 0, 0, 0.2, 0, 0, 0, 0]),
        ]),
      ]
    : [];
  const result = await new GLTFExporter().parseAsync(scene, { binary: true, animations });
  if (!(result instanceof ArrayBuffer)) throw new Error('GLTFExporter did not return a GLB');
  return result;
}

const urls: string[] = [];

function sourceOf(bytes: ArrayBuffer, name: string): ModelSource {
  const url = URL.createObjectURL(new Blob([bytes], { type: 'model/gltf-binary' }));
  urls.push(url);
  return {
    url,
    format: 'glb',
    name,
    bytes: bytes.byteLength,
    resolvePart: (uri) => Promise.reject(new Error(`No part ${uri} in this test.`)),
  };
}

let withClip: ArrayBuffer;
let withoutClip: ArrayBuffer;
let host: HTMLDivElement;
let root: Root;
let engines: ModelViewerEngine[];

beforeAll(async () => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  const probe = document.createElement('canvas').getContext('webgl2');
  if (!probe)
    throw new Error('WebGL2 is not available in this browser; the viewer cannot be tested.');
  [withClip, withoutClip] = await Promise.all([planeGlb(true), planeGlb(false)]);
});

beforeEach(() => {
  engines = [];
  const load = ModelViewerEngine.prototype.load;
  vi.spyOn(ModelViewerEngine.prototype, 'load').mockImplementation(function (
    this: ModelViewerEngine,
    source: ModelSource
  ) {
    engines.push(this);
    return load.call(this, source);
  });
  host = document.createElement('div');
  host.style.width = '960px';
  host.style.height = '640px';
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  // The engine keeps the session's settings; put them back for the next test.
  engines.at(-1)?.update(DEFAULT_VIEWER_SETTINGS);
  await act(async () => root.unmount());
  host.remove();
  for (const url of urls.splice(0)) URL.revokeObjectURL(url);
  vi.restoreAllMocks();
});

async function mount(source: ModelSource, ref = createRef<ModelViewerHandle>()) {
  await act(async () => {
    root.render(<ModelViewer source={source} label="Knight" ref={ref} />);
  });
  return ref;
}

function viewer(): HTMLElement {
  const element = host.querySelector<HTMLElement>('[data-viewer-status]');
  if (!element) throw new Error('The viewer is not mounted');
  return element;
}

async function waitForStatus(status: string) {
  await vi.waitFor(() => expect(viewer().dataset.viewerStatus).toBe(status), {
    timeout: 30_000,
    interval: 50,
  });
}

function button(label: string): HTMLButtonElement {
  const found = host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
  if (!found) throw new Error(`No button labelled ${label}`);
  return found;
}

function engine(): ModelViewerEngine {
  const current = engines.at(-1);
  if (!current) throw new Error('No engine was created');
  return current;
}

async function press(key: string, target: Element = viewer(), init: KeyboardEventInit = {}) {
  await act(async () => {
    target.dispatchEvent(
      new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init })
    );
  });
}

// SwiftShader renders slowly; each test loads one or two models.
describe('ModelViewer', { timeout: 60_000 }, () => {
  it('drives engine settings from the toolbar and from keys', async () => {
    await mount(sourceOf(withClip, 'knight.glb'));
    await waitForStatus('ready');

    expect(engine().getSnapshot().settings.wireframe).toBe(false);
    await act(async () => button('Wireframe').click());
    expect(engine().getSnapshot().settings.wireframe).toBe(true);
    expect(button('Wireframe').getAttribute('aria-pressed')).toBe('true');

    await act(async () => button('Grid').click());
    expect(engine().getSnapshot().settings.grid).toBe(true);

    await press('w');
    expect(engine().getSnapshot().settings.wireframe).toBe(false);
    await press('z');
    expect(engine().getSnapshot().settings.display).toBe('base-color');
    await press('b');
    expect(engine().getSnapshot().settings.background).toBe('grey');

    // A key typed in a text field is not a viewer key.
    const input = document.createElement('input');
    viewer().append(input);
    await press('w', input);
    expect(engine().getSnapshot().settings.wireframe).toBe(false);
    input.remove();
  });

  it('turns the camera to the Blender view directions from the numpad and the digit row', async () => {
    await mount(sourceOf(withoutClip, 'statue.glb'));
    await waitForStatus('ready');
    const setViewDirection = vi.spyOn(engine(), 'setViewDirection');

    // NumLock off: the key is "End", the physical code is still Numpad1.
    await press('End', viewer(), { code: 'Numpad1' });
    await press('3', viewer(), { code: 'Numpad3', ctrlKey: true });
    await press('7', viewer(), { code: 'Digit7' });
    await press('1', viewer(), { code: 'Digit1', ctrlKey: true });
    expect(setViewDirection.mock.calls).toEqual([
      ['front', false],
      ['right', true],
      ['top', false],
      ['front', true],
    ]);

    // The camera really moves: a top view looks straight down at the target.
    const camera = (await engine().captureView()).camera;
    const [px, , pz] = camera.position;
    const [tx, , tz] = camera.target;
    expect(Math.hypot(px - tx, pz - tz)).toBeGreaterThan(0.1);
    setViewDirection.mockClear();
    await press('7', viewer(), { code: 'Numpad7' });
    const top = (await engine().captureView()).camera;
    expect(
      Math.hypot(top.position[0] - top.target[0], top.position[2] - top.target[2])
    ).toBeLessThan(1e-3);

    // Not with Shift or Alt, and never while typing.
    await press('!', viewer(), { code: 'Digit1', shiftKey: true });
    await press('1', viewer(), { code: 'Digit1', altKey: true });
    const input = document.createElement('input');
    viewer().append(input);
    await press('1', input, { code: 'Digit1' });
    input.remove();
    expect(setViewDirection).toHaveBeenCalledTimes(1);
  });

  it('shows each texture at its file resolution in the info panel', async () => {
    await mount(sourceOf(withClip, 'knight.glb'));
    await waitForStatus('ready');

    expect(host.querySelector('aside[aria-label="Model info"]')).toBeNull();
    await act(async () => button('Model info').click());
    const panel = host.querySelector('aside[aria-label="Model info"]');
    expect(panel?.textContent).toContain('2048 × 1024');
    expect(panel?.textContent).toContain('albedo');

    await press('n');
    expect(host.querySelector('aside[aria-label="Model info"]')).toBeNull();
  });

  it('shows the animation bar only for a file with clips', async () => {
    await mount(sourceOf(withClip, 'knight.glb'));
    await waitForStatus('ready');
    const bar = host.querySelector('[role="group"][aria-label="Animation"]');
    expect(bar?.textContent).toContain('Bob');

    await act(async () => button('Play').click());
    expect(engine().getSnapshot().animation?.playing).toBe(true);
    await vi.waitFor(() => expect(engine().getSnapshot().animation?.time ?? 0).toBeGreaterThan(0));
    await act(async () => button('Pause').click());
    expect(engine().getSnapshot().animation?.playing).toBe(false);

    await act(async () => root.render(<div />));
    await mount(sourceOf(withoutClip, 'statue.glb'));
    await waitForStatus('ready');
    expect(host.querySelector('[role="group"][aria-label="Animation"]')).toBeNull();
    expect(host.querySelector('[role="group"][aria-label="Viewer tools"]')).not.toBeNull();
  });

  it('shows the error notice for a broken file and recovers on Try again', async () => {
    const broken = new Uint8Array(64).fill(7).buffer;
    await mount(sourceOf(broken, 'broken.glb'));
    await waitForStatus('error');
    expect(host.textContent).toContain('This model cannot be shown');
    expect(host.querySelector('[role="group"][aria-label="Viewer tools"]')).toBeNull();

    const before = engines.length;
    const tryAgain = [...host.querySelectorAll('button')].find(
      (candidate) => candidate.textContent === 'Try again'
    );
    if (!tryAgain) throw new Error('No Try again button');
    await act(async () => tryAgain.click());
    await vi.waitFor(() => expect(engines.length).toBe(before + 1));
    await waitForStatus('error');
  });

  it('captures the view through the ref', async () => {
    const ref = await mount(sourceOf(withoutClip, 'statue.glb'));
    await waitForStatus('ready');
    const handle = ref.current;
    if (!handle) throw new Error('No viewer handle');
    const captured = await handle.captureView();
    const magic = new Uint8Array(await captured.png.slice(0, 8).arrayBuffer());
    expect([...magic]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    expect(captured.camera.position).toHaveLength(3);
    expect(captured.camera.fovDeg).toBeGreaterThan(0);
  });
});
