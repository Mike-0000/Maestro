import { describe, expect, it } from 'vitest';
import {
  assetKindOfPath,
  fileKindOfPath,
  fileNameOf,
  mediaKindOfPath,
  mimeTypeOfPath,
  newGenerationId,
  newReviewId,
  toStoredPath,
} from './media-paths';

describe('mediaKindOfPath', () => {
  it.each([
    ['A.PNG', 'image'],
    ['shots/photo.jpeg', 'image'],
    ['C:\\repo\\art\\Logo.WebP', 'image'],
    ['anim.gif', 'image'],
    ['clip.mp4', 'video'],
    ['/home/me/take.MOV', 'video'],
    ['loop.webm', 'video'],
  ] as const)('reads %j as %s', (path, kind) => {
    expect(mediaKindOfPath(path)).toBe(kind);
  });

  it.each(['notes.md', 'image.svg', 'png', '.png', 'clip.mp4/readme.txt', 'archive', ''])(
    'refuses %j',
    (path) => expect(mediaKindOfPath(path)).toBeNull()
  );
});

describe('mimeTypeOfPath', () => {
  it('names the MIME type of each media extension', () => {
    expect(mimeTypeOfPath('a.png')).toBe('image/png');
    expect(mimeTypeOfPath('a.JPG')).toBe('image/jpeg');
    expect(mimeTypeOfPath('a.jpeg')).toBe('image/jpeg');
    expect(mimeTypeOfPath('a.webp')).toBe('image/webp');
    expect(mimeTypeOfPath('a.gif')).toBe('image/gif');
    expect(mimeTypeOfPath('a.mp4')).toBe('video/mp4');
    expect(mimeTypeOfPath('a.webm')).toBe('video/webm');
    expect(mimeTypeOfPath('a.mov')).toBe('video/quicktime');
  });

  it('names the MIME type of 3D models and their parts', () => {
    expect(mimeTypeOfPath('a.glb')).toBe('model/gltf-binary');
    expect(mimeTypeOfPath('a.GLTF')).toBe('model/gltf+json');
    expect(mimeTypeOfPath('a.bin')).toBe('application/octet-stream');
    expect(mimeTypeOfPath('a.ktx2')).toBe('image/ktx2');
  });

  it('is null for anything else', () => {
    expect(mimeTypeOfPath('a.md')).toBeNull();
    expect(mimeTypeOfPath('noext')).toBeNull();
  });
});

describe('ids', () => {
  const now = new Date('2026-12-18T23:59:00.000Z');

  it('forms generation ids as g-<yyyymmdd>-<6 hex>', () => {
    const id = newGenerationId(now, 'A1b2C3');
    expect(id).toBe('g-20261218-a1b2c3');
    expect(id).toMatch(/^g-\d{8}-[0-9a-f]{6}$/u);
  });

  it('forms review ids as r-<yyyymmdd>-<6 hex>', () => {
    const id = newReviewId(new Date('2027-01-05T00:00:00.000Z'), '0f0f0f');
    expect(id).toBe('r-20270105-0f0f0f');
    expect(id).toMatch(/^r-\d{8}-[0-9a-f]{6}$/u);
  });
});

describe('toStoredPath', () => {
  it('stores a path inside a POSIX workspace relative to it', () => {
    expect(toStoredPath('/work/repo', '/work/repo/.maestro/media/g-1/a.png')).toBe(
      '.maestro/media/g-1/a.png'
    );
    expect(toStoredPath('/work/repo/', '/work/repo/a.png')).toBe('a.png');
  });

  it('stores a path inside a Windows workspace with forward slashes, ignoring case', () => {
    expect(toStoredPath('C:\\Work\\Repo', 'c:\\work\\repo\\.maestro\\media\\a.png')).toBe(
      '.maestro/media/a.png'
    );
  });

  it('keeps a path outside the workspace absolute and unchanged', () => {
    expect(toStoredPath('/work/repo', '/work/repo-other/a.png')).toBe('/work/repo-other/a.png');
    expect(toStoredPath('/work/repo', '/work/other/a.png')).toBe('/work/other/a.png');
    expect(toStoredPath('C:\\Work\\Repo', 'D:\\art\\a.png')).toBe('D:\\art\\a.png');
    expect(toStoredPath('/work/repo', '/work/repo/../secret.png')).toBe('/work/repo/../secret.png');
  });

  it('is case sensitive for POSIX paths', () => {
    expect(toStoredPath('/work/repo', '/Work/Repo/a.png')).toBe('/Work/Repo/a.png');
  });

  it('keeps the workspace folder itself absolute', () => {
    expect(toStoredPath('/work/repo', '/work/repo')).toBe('/work/repo');
  });
});

describe('fileNameOf', () => {
  it('takes the last segment with either separator', () => {
    expect(fileNameOf('C:\\a\\b\\clip.mp4')).toBe('clip.mp4');
    expect(fileNameOf('a/b/c.png')).toBe('c.png');
    expect(fileNameOf('a/b/')).toBe('b');
    expect(fileNameOf('solo.gif')).toBe('solo.gif');
  });
});

describe('fileKindOfPath and assetKindOfPath', () => {
  it.each([
    ['chair.glb', 'model', 'model'],
    ['C:\\art\\Chair.GLTF', 'model', 'model'],
    ['scene.bin', 'model-part', null],
    ['tex/albedo.KTX2', 'model-part', null],
    ['a.png', 'image', 'image'],
    ['a.mov', 'video', 'video'],
    ['a.obj', null, null],
    ['glb', null, null],
  ] as const)('reads %j as %s (review item: %s)', (path, file, asset) => {
    expect(fileKindOfPath(path)).toBe(file);
    expect(assetKindOfPath(path)).toBe(asset);
  });

  it('keeps mediaKindOfPath to images and videos', () => {
    expect(mediaKindOfPath('chair.glb')).toBeNull();
    expect(mediaKindOfPath('scene.bin')).toBeNull();
  });
});
