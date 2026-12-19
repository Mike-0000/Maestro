import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import cubeDracoUrl from './engine/__fixtures__/cube-draco.glb?url';
import cubeMeshoptUrl from './engine/__fixtures__/cube-meshopt.glb?url';
import {
  disposePosterRenderer,
  posterRendererStats,
  renderModelPoster,
  setPosterTimeoutForTests,
} from './poster';
import type { ModelSource } from './types';

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function fixtureSource(url: string): ModelSource {
  return {
    url,
    format: 'glb',
    name: url.split('/').pop() ?? 'cube.glb',
    bytes: 0,
    resolvePart: () => Promise.reject(new Error('The cube has no parts.')),
  };
}

async function centreAlpha(png: Blob): Promise<number> {
  const bitmap = await createImageBitmap(png);
  const canvas = document.createElement('canvas');
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('No 2D context.');
  context.drawImage(bitmap, 0, 0);
  bitmap.close();
  return context.getImageData(canvas.width >> 1, canvas.height >> 1, 1, 1).data[3];
}

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(() => {
  disposePosterRenderer();
});

describe('renderModelPoster', () => {
  it('renders posters one at a time on one shared renderer', async () => {
    const gl = document.createElement('canvas').getContext('webgl2');
    if (!gl) throw new Error('WebGL2 is not available; the poster tests need it.');

    const before = posterRendererStats().created;
    const realFetch = window.fetch.bind(window);
    const fetchedAt = new Map<string, number>();
    vi.spyOn(window, 'fetch').mockImplementation((input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      if (!fetchedAt.has(url)) fetchedAt.set(url, performance.now());
      return realFetch(input, init);
    });

    // When the first poster's frame was encoded: the end of its use of the renderer.
    const encodedAt: number[] = [];
    const realToBlob = HTMLCanvasElement.prototype.toBlob;
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(function (
      this: HTMLCanvasElement,
      callback: BlobCallback,
      type?: string,
      quality?: number
    ) {
      encodedAt.push(performance.now());
      realToBlob.call(this, callback, type, quality);
    });

    const first = renderModelPoster({
      source: fixtureSource(cubeDracoUrl),
      width: 320,
      height: 240,
    });
    const second = renderModelPoster({
      source: fixtureSource(cubeMeshoptUrl),
      width: 320,
      height: 240,
    });
    const [a, b] = await Promise.all([first, second]);

    // The second poster's file was not even read until the first poster had been encoded.
    const secondFetchedAt = [...fetchedAt].find(([url]) => url.includes('cube-meshopt'))?.[1];
    expect(secondFetchedAt).toBeDefined();
    expect(encodedAt.length).toBeGreaterThanOrEqual(1);
    expect(secondFetchedAt).toBeGreaterThanOrEqual(encodedAt[0]);

    for (const png of [a, b]) {
      expect(png.type).toBe('image/png');
      expect([...new Uint8Array(await png.slice(0, 8).arrayBuffer())]).toEqual(PNG_MAGIC);
      // The cube covers the centre; the background is transparent elsewhere.
      expect(await centreAlpha(png)).toBe(255);
    }
    expect(posterRendererStats()).toEqual({ created: before + 1, alive: true });
  });

  it('times out the caller but does not start the next poster until the slow one stops', async () => {
    setPosterTimeoutForTests(50);
    try {
      const before = posterRendererStats().created;
      let partResolvedAt = Number.POSITIVE_INFINITY;
      const text = JSON.stringify({
        asset: { version: '2.0' },
        buffers: [{ uri: 'slow.bin', byteLength: 4 }],
      });
      const slowUrl = URL.createObjectURL(new Blob([text]));
      const slow: ModelSource = {
        url: slowUrl,
        format: 'gltf',
        name: 'slow.gltf',
        bytes: text.length,
        resolvePart: async () => {
          await new Promise((resolve) => setTimeout(resolve, 300));
          partResolvedAt = performance.now();
          return URL.createObjectURL(new Blob([new Uint8Array(4)]));
        },
      };
      const realFetch = window.fetch.bind(window);
      let nextFetchedAt = Number.NaN;
      vi.spyOn(window, 'fetch').mockImplementation((input, init) => {
        if (String(input).includes('cube-draco') && Number.isNaN(nextFetchedAt)) {
          nextFetchedAt = performance.now();
        }
        return realFetch(input, init);
      });

      const first = renderModelPoster({ source: slow, width: 64, height: 64 });
      const second = renderModelPoster({
        source: fixtureSource(cubeDracoUrl),
        width: 64,
        height: 64,
      });
      await expect(first).rejects.toThrow('Rendering the preview took too long.');
      // The next job reads the timeout when it starts, after the slow job has stopped.
      setPosterTimeoutForTests(null);
      // The caller heard at once; the slow job is still waiting for its part.
      expect(partResolvedAt).toBe(Number.POSITIVE_INFINITY);
      const png = await second;
      expect(png.type).toBe('image/png');
      expect(nextFetchedAt).toBeGreaterThanOrEqual(partResolvedAt);
      expect(posterRendererStats().created).toBe(before);
      URL.revokeObjectURL(slowUrl);
    } finally {
      setPosterTimeoutForTests(null);
    }
  });

  it('rejects with a sentence for a broken file and keeps working', async () => {
    const broken: ModelSource = {
      url: URL.createObjectURL(new Blob([new Uint8Array([1, 2, 3, 4])])),
      format: 'glb',
      name: 'broken.glb',
      bytes: 4,
      resolvePart: () => Promise.reject(new Error('none')),
    };
    try {
      await expect(renderModelPoster({ source: broken, width: 64, height: 64 })).rejects.toThrow(
        /\.$/
      );
    } finally {
      URL.revokeObjectURL(broken.url);
    }
    const png = await renderModelPoster({
      source: fixtureSource(cubeDracoUrl),
      width: 64,
      height: 64,
    });
    expect(png.size).toBeGreaterThan(0);
  });
});
