import { describe, expect, it } from 'vitest';
import {
  describeGltf,
  isGlbHeader,
  readGlbJson,
  readGlbPrefix,
  uriProblem,
  VIEWER_SUPPORTED_EXTENSIONS,
} from './gltf-refs';

/** A GLB with `json` as its JSON chunk and an optional BIN chunk of `binBytes` zeros. */
function glbOf(json: unknown, binBytes = 0): Uint8Array {
  const encoded = new TextEncoder().encode(JSON.stringify(json));
  const jsonLength = Math.ceil(encoded.byteLength / 4) * 4;
  const binLength = Math.ceil(binBytes / 4) * 4;
  const total = 12 + 8 + jsonLength + (binLength > 0 ? 8 + binLength : 0);
  const bytes = new Uint8Array(total);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, 0x46546c67, true);
  view.setUint32(4, 2, true);
  view.setUint32(8, total, true);
  view.setUint32(12, jsonLength, true);
  view.setUint32(16, 0x4e4f534a, true);
  bytes.fill(0x20, 20, 20 + jsonLength);
  bytes.set(encoded, 20);
  if (binLength > 0) {
    view.setUint32(20 + jsonLength, binLength, true);
    view.setUint32(24 + jsonLength, 0x004e4942, true);
  }
  return bytes;
}

const cube = {
  asset: { version: '2.0', generator: 'Khronos glTF Blender I/O' },
  extensionsUsed: ['KHR_materials_variants', 'KHR_texture_transform', 'EXT_unknown_thing'],
  extensions: { KHR_materials_variants: { variants: [{ name: 'Red' }, { name: 'Blue' }, {}] } },
  accessors: [{ count: 24 }, { count: 36 }, { count: 10 }, { count: 6 }],
  meshes: [
    {
      primitives: [
        { attributes: { POSITION: 0 }, indices: 1 },
        { attributes: { POSITION: 2 }, mode: 5 },
        { attributes: { POSITION: 3 }, mode: 1 },
      ],
    },
    { primitives: [{ attributes: { POSITION: 3 } }] },
  ],
  materials: [{}, {}],
  textures: [{}, {}, {}],
  images: [
    { uri: 'tex/base.png' },
    { uri: 'data:image/png;base64,AAAA' },
    { uri: 'tex/base.png' },
    { bufferView: 2 },
  ],
  buffers: [{ uri: 'scene.bin', byteLength: 4 }, { byteLength: 8 }],
  animations: [{ name: 'Walk' }, {}],
};

describe('GLB container', () => {
  it('reads the header, the prefix and the JSON chunk', () => {
    const bytes = glbOf(cube, 10);
    expect(isGlbHeader(bytes)).toBe(true);
    const prefix = readGlbPrefix(bytes);
    expect(prefix.success && prefix.data.totalBytes).toBe(bytes.byteLength);
    const json = readGlbJson(bytes);
    expect(json.success && json.data.json).toEqual(cube);
    // The prefix plus the JSON chunk is enough.
    const head = bytes.subarray(0, 20 + (prefix.success ? prefix.data.jsonBytes : 0));
    expect(readGlbJson(head).success).toBe(true);
  });

  it('refuses bad magic, another version, a missing JSON chunk and truncation', () => {
    const bytes = glbOf(cube);
    const badMagic = bytes.slice();
    badMagic[0] = 0x78;
    expect(isGlbHeader(badMagic)).toBe(false);
    expect(readGlbJson(badMagic)).toMatchObject({ success: false });
    const v1 = bytes.slice();
    new DataView(v1.buffer).setUint32(4, 1, true);
    expect(isGlbHeader(v1)).toBe(false);
    const v1Result = readGlbJson(v1);
    expect(!v1Result.success && v1Result.error).toContain('version 1');
    const binFirst = bytes.slice();
    new DataView(binFirst.buffer).setUint32(16, 0x004e4942, true);
    expect(readGlbJson(binFirst)).toMatchObject({ success: false });
    expect(readGlbJson(bytes.subarray(0, 30))).toMatchObject({ success: false });
    expect(readGlbJson(bytes.subarray(0, 8))).toMatchObject({ success: false });
    const tooLong = bytes.slice();
    new DataView(tooLong.buffer).setUint32(12, bytes.byteLength, true);
    expect(readGlbPrefix(tooLong)).toMatchObject({ success: false });
  });

  it('refuses a JSON chunk that is not JSON', () => {
    const bytes = glbOf(cube);
    bytes[20] = 0x7d;
    expect(readGlbJson(bytes)).toMatchObject({ success: false });
  });
});

describe('describeGltf', () => {
  it('counts geometry, lists names and collects external URIs', () => {
    const result = describeGltf(cube, 'gltf');
    expect(result.success && result.data).toEqual({
      format: 'gltf',
      version: '2.0',
      // 36 indices / 3 + (10 - 2) strip + 0 lines + 6 / 3.
      triangles: 12 + 8 + 0 + 2,
      vertices: 24 + 10 + 6 + 6,
      meshes: 2,
      materials: 2,
      textures: 3,
      animations: ['Walk', '#1'],
      variants: ['Red', 'Blue', 'Variant 3'],
      extensionsUsed: ['KHR_materials_variants', 'KHR_texture_transform', 'EXT_unknown_thing'],
      externalUris: ['scene.bin', 'tex/base.png'],
      extensionsRequired: [],
      unsupportedRequired: [],
      unsupportedUsed: ['EXT_unknown_thing'],
    });
  });

  it('reports required extensions the viewer cannot show', () => {
    const result = describeGltf(
      {
        asset: { version: '2.0' },
        extensionsRequired: ['KHR_materials_pbrSpecularGlossiness', 'KHR_draco_mesh_compression'],
      },
      'glb'
    );
    expect(result.success && result.data.unsupportedRequired).toEqual([
      'KHR_materials_pbrSpecularGlossiness',
    ]);
  });

  it('refuses what is not glTF 2.0 and survives junk', () => {
    expect(describeGltf(null, 'gltf').success).toBe(false);
    expect(describeGltf([], 'gltf').success).toBe(false);
    expect(describeGltf({}, 'gltf').success).toBe(false);
    const v1 = describeGltf({ asset: { version: '1.0' } }, 'gltf');
    expect(!v1.success && v1.error).toContain('glTF 1.0');
    const junk = describeGltf(
      {
        asset: { version: '2.1' },
        meshes: [null, { primitives: [{ attributes: { POSITION: 'x' }, indices: 99 }] }],
        accessors: [{ count: -5 }],
        images: [{ uri: 7 }],
        animations: 'nope',
        extensionsUsed: [1, 'KHR_lights_punctual'],
      },
      'gltf'
    );
    expect(junk.success && junk.data).toMatchObject({
      triangles: 0,
      vertices: 0,
      meshes: 1,
      animations: [],
      externalUris: [],
      extensionsUsed: ['KHR_lights_punctual'],
    });
  });

  it('refuses more than 4096 distinct external files, counting repeats once', () => {
    const uris = (n: number) =>
      Array.from({ length: n }, (_, index) => ({ uri: `t/${index}.png` }));
    const atLimit = describeGltf(
      { asset: { version: '2.0' }, images: [...uris(4096), ...uris(4096)] },
      'gltf'
    );
    expect(atLimit.success && atLimit.data.externalUris).toHaveLength(4096);
    const over = describeGltf({ asset: { version: '2.0' }, images: uris(4097) }, 'gltf');
    expect(!over.success && over.error).toContain('more than 4096 files');
  });

  it('refuses accessor counts and totals beyond safe integers', () => {
    const mesh = (indices: number[]) => ({
      meshes: [
        {
          primitives: indices.map((index) => ({ attributes: { POSITION: index }, indices: index })),
        },
      ],
    });
    const huge = describeGltf(
      { asset: { version: '2.0' }, accessors: [{ count: 1e300 }], ...mesh([0]) },
      'glb'
    );
    expect(!huge.success && huge.error).toContain('too large to be real');
    const big = Number.MAX_SAFE_INTEGER - 1;
    const summed = describeGltf(
      { asset: { version: '2.0' }, accessors: [{ count: big }], ...mesh([0, 0]) },
      'glb'
    );
    expect(summed.success).toBe(false);
  });

  it('caps listed names at 50', () => {
    const animations = Array.from({ length: 80 }, (_, index) => ({ name: `clip ${index}` }));
    const result = describeGltf({ asset: { version: '2.0' }, animations }, 'glb');
    expect(result.success && result.data.animations).toHaveLength(50);
  });

  it('supports the planned extension set', () => {
    expect(VIEWER_SUPPORTED_EXTENSIONS).toContain('KHR_materials_variants');
    expect(VIEWER_SUPPORTED_EXTENSIONS).toContain('KHR_texture_basisu');
    expect(VIEWER_SUPPORTED_EXTENSIONS).not.toContain('KHR_materials_pbrSpecularGlossiness');
  });
});

describe('uriProblem', () => {
  it('allows relative paths, climbing and percent-encoding', () => {
    for (const uri of ['scene.bin', 'tex/a%20b.png', '../textures/a.png', 'a b.png']) {
      expect([uri, uriProblem(uri)]).toEqual([uri, null]);
    }
  });

  it('refuses network URLs with the sentence the viewer uses', () => {
    expect(uriProblem('https://example.com/a.png')).toBe(
      'This model refers to a file on the internet (https://example.com/a.png); Maestro only loads files from the workspace.'
    );
    expect(uriProblem('http%3A%2F%2Fexample.com%2Fa.png')).toContain('on the internet');
  });

  it('refuses other schemes, absolute paths, NUL bytes, bad encoding and empty URIs', () => {
    for (const uri of [
      'file:///etc/passwd',
      'data:,x',
      'blob:abc',
      'C:\\x.bin',
      'c:x.bin',
      '/etc/x.bin',
      '\\\\server\\share\\x.bin',
      '%2Fetc%2Fx.bin',
      'C%3A%5Cx.bin',
      'a\0.bin',
      'a%00.bin',
      'a%ZZ.bin',
      '',
      '  ',
    ]) {
      expect([uri, typeof uriProblem(uri)]).toEqual([uri, 'string']);
    }
  });

  it('shortens a very long URI in its sentence', () => {
    const problem = uriProblem(`https://example.com/${'x'.repeat(1000)}`);
    expect(problem && problem.length).toBeLessThan(400);
  });
});
