// Geometry and texture decoders for glTF (fidelity F10), bundled locally (wrapper scripts as
// `?raw` text, wasm binaries as `?url` assets): nothing is fetched from a CDN. three's own `new URL('../libs/…', import.meta.url)`
// defaults are never fetched, because every decoder path is overridden here.
//
// Every URL three asks for goes through `routeModelUrl`: decoder assets are mapped to the
// bundled files, `data:` and `blob:` pass through, a model's own parts are looked up in the
// per-load route table, and anything else is refused (and recorded so the load can fail with
// a sentence instead of rendering a model with silently missing textures).
import { LoadingManager, type WebGLRenderer } from 'three';
// The JS wrappers are imported as text (`?raw`): fetched through `?url`, Vite's dev server
// transforms .js files as modules (and appends a source map), which breaks them as worker
// scripts. `?raw` is the untouched file in dev and in the build. The .wasm files are served raw.
import basisJsSource from 'three/examples/jsm/libs/basis/basis_transcoder.js?raw';
import basisWasmUrl from 'three/examples/jsm/libs/basis/basis_transcoder.wasm?url';
import dracoWasmUrl from 'three/examples/jsm/libs/draco/gltf/draco_decoder.wasm?url';
import dracoWrapperSource from 'three/examples/jsm/libs/draco/gltf/draco_wasm_wrapper.js?raw';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import { DRACOLoader } from 'three/examples/jsm/loaders/DRACOLoader.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { KTX2Loader } from 'three/examples/jsm/loaders/KTX2Loader.js';

/** Object URLs of the wrapper scripts; made once and kept for the page's lifetime. */
let scriptUrls: { dracoWrapper: string; basisJs: string } | null = null;

function decoderScriptUrls(): { dracoWrapper: string; basisJs: string } {
  scriptUrls ??= {
    dracoWrapper: URL.createObjectURL(new Blob([dracoWrapperSource], { type: 'text/javascript' })),
    basisJs: URL.createObjectURL(new Blob([basisJsSource], { type: 'text/javascript' })),
  };
  return scriptUrls;
}

/** Virtual folders the decoders load from; the router maps them to the bundled files. */
const BASIS_PREFIX = 'maestro-basis/';
const DRACO_WRAPPER = 'maestro-draco/draco_wasm_wrapper.js';
const DRACO_WASM = 'maestro-draco/draco_decoder.wasm';

function decoderFile(url: string): string | undefined {
  switch (url) {
    case `${BASIS_PREFIX}basis_transcoder.js`:
      return decoderScriptUrls().basisJs;
    case `${BASIS_PREFIX}basis_transcoder.wasm`:
      return basisWasmUrl;
    case DRACO_WRAPPER:
      return decoderScriptUrls().dracoWrapper;
    case DRACO_WASM:
      return dracoWasmUrl;
    default:
      return undefined;
  }
}

/** What three gets instead of a URL that is not allowed; it fails to decode as anything. */
export const REFUSED_URL = 'data:application/x-maestro-refused,';

/** Per-load table of the URIs a model refers to, under a unique virtual folder. */
type PartRoute = {
  readonly parts: ReadonlyMap<string, string>;
  readonly refused: string[];
};

const PART_PREFIX = 'maestro-part-';
const partRoutes = new Map<string, PartRoute>();
let nextRouteId = 1;

export type PartRouteHandle = {
  /** Pass to `GLTFLoader.parseAsync` as `path`: URIs arrive at the router under it. */
  readonly path: string;
  /** URLs the router refused while this route was open. */
  readonly refused: readonly string[];
  release(): void;
};

/**
 * Opens a route for one load. `parts` maps each URI exactly as written in the file to the
 * object URL that holds its bytes; the decoded spelling is added automatically.
 */
export function openPartRoute(parts: ReadonlyMap<string, string>): PartRouteHandle {
  const id = `${nextRouteId++}`;
  const table = new Map<string, string>();
  for (const [uri, url] of parts) {
    table.set(uri, url);
    try {
      table.set(decodeURI(uri), url);
    } catch {
      // A malformed escape cannot be the decoded spelling of anything.
    }
  }
  const route: PartRoute = { parts: table, refused: [] };
  partRoutes.set(id, route);
  return {
    path: `${PART_PREFIX}${id}/`,
    refused: route.refused,
    release: () => {
      partRoutes.delete(id);
    },
  };
}

/** The URL modifier for every loader the viewer creates. */
export function routeModelUrl(url: string): string {
  if (url.startsWith('blob:') || url.startsWith('data:')) return url;
  const decoder = decoderFile(url);
  if (decoder) return decoder;
  if (url.startsWith(PART_PREFIX)) {
    const slash = url.indexOf('/');
    const route = slash > 0 ? partRoutes.get(url.slice(PART_PREFIX.length, slash)) : undefined;
    const target = route?.parts.get(url.slice(slash + 1));
    if (target) return target;
    route?.refused.push(url.slice(slash + 1));
    return REFUSED_URL;
  }
  // Not ours: a network or file URL that slipped past the up-front URI checks. Every open load
  // records it, so whichever load asked for it fails with the network sentence.
  for (const route of partRoutes.values()) route.refused.push(url);
  return REFUSED_URL;
}

export type GltfDecoders = {
  readonly manager: LoadingManager;
  readonly draco: DRACOLoader;
  readonly ktx2: KTX2Loader;
  /** A fresh GLTFLoader wired to this renderer's decoders. */
  createLoader(): GLTFLoader;
  /** Terminates the decoder workers. Idempotent. */
  dispose(): void;
};

/** One DRACOLoader and one KTX2Loader per renderer; dispose them with the renderer. */
export function createGltfDecoders(renderer: WebGLRenderer): GltfDecoders {
  const manager = new LoadingManager();
  manager.setURLModifier(routeModelUrl);

  const draco = new DRACOLoader(manager);
  draco.setDecoderPath({ js: DRACO_WRAPPER, wasm: DRACO_WASM });

  const ktx2 = new KTX2Loader(manager);
  ktx2.setTranscoderPath(BASIS_PREFIX);
  ktx2.detectSupport(renderer);

  let disposed = false;
  return {
    manager,
    draco,
    ktx2,
    createLoader: () => {
      const loader = new GLTFLoader(manager);
      loader.setDRACOLoader(draco);
      loader.setKTX2Loader(ktx2);
      loader.setMeshoptDecoder(MeshoptDecoder);
      return loader;
    },
    dispose: () => {
      if (disposed) return;
      disposed = true;
      draco.dispose();
      ktx2.dispose();
    },
  };
}

/** The URLs the decoders load from, for tests. */
export function decoderAssetUrls(): {
  dracoWrapper: string;
  dracoWasm: string;
  basisJs: string;
  basisWasm: string;
} {
  const scripts = decoderScriptUrls();
  return {
    dracoWrapper: scripts.dracoWrapper,
    dracoWasm: dracoWasmUrl,
    basisJs: scripts.basisJs,
    basisWasm: basisWasmUrl,
  };
}
