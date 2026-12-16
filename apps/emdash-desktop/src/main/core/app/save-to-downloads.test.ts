import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MAX_SAVE_DOWNLOAD_BYTES } from '@core/primitives/desktop-host/api/host-contract';
import {
  downloadNameCandidate,
  isPathInsideDirectory,
  sanitizeDownloadName,
  saveBytesToDownloads,
} from './save-to-downloads';

describe('downloadNameCandidate', () => {
  it('numbers the stem before the extension', () => {
    expect(downloadNameCandidate('report.pdf', 0)).toBe('report.pdf');
    expect(downloadNameCandidate('report.pdf', 1)).toBe('report (1).pdf');
    expect(downloadNameCandidate('report.pdf', 12)).toBe('report (12).pdf');
  });

  it('treats dotfiles and extensionless names as stems', () => {
    expect(downloadNameCandidate('.env', 1)).toBe('.env (1)');
    expect(downloadNameCandidate('Makefile', 2)).toBe('Makefile (2)');
  });
});

describe('sanitizeDownloadName', () => {
  it('keeps the last path segment only', () => {
    expect(sanitizeDownloadName('../../etc/passwd')).toBe('passwd');
    expect(sanitizeDownloadName('C:\\Windows\\win.ini')).toBe('win.ini');
  });

  it('replaces characters Windows refuses', () => {
    expect(sanitizeDownloadName('a:b*c?.txt')).toBe('a_b_c_.txt');
    expect(sanitizeDownloadName('tab\there.txt')).toBe('tab_here.txt');
  });

  it('never yields an empty, dot or device name', () => {
    expect(sanitizeDownloadName('')).toBe('download');
    expect(sanitizeDownloadName('..')).toBe('download');
    expect(sanitizeDownloadName('trailing. ')).toBe('trailing');
    expect(sanitizeDownloadName('CON.txt')).toBe('_CON.txt');
  });
});

describe('saveBytesToDownloads', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'maestro-downloads-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('writes the bytes under the original name', async () => {
    const bytes = new Uint8Array([0, 1, 2, 255]);
    const path = await saveBytesToDownloads({ dir, name: 'blob.bin', bytes });
    expect(path).toBe(join(dir, 'blob.bin'));
    expect(new Uint8Array(await readFile(path))).toEqual(bytes);
  });

  it('picks a unique name instead of overwriting', async () => {
    await writeFile(join(dir, 'photo.png'), 'existing');
    await writeFile(join(dir, 'photo (1).png'), 'existing too');
    const path = await saveBytesToDownloads({
      dir,
      name: 'photo.png',
      bytes: new Uint8Array([9]),
    });
    expect(path).toBe(join(dir, 'photo (2).png'));
    expect(await readFile(join(dir, 'photo.png'), 'utf8')).toBe('existing');
    expect((await readdir(dir)).sort()).toEqual(['photo (1).png', 'photo (2).png', 'photo.png']);
  });

  it('creates the Downloads folder when it is missing', async () => {
    const nested = join(dir, 'Downloads');
    const path = await saveBytesToDownloads({
      dir: nested,
      name: 'a.txt',
      bytes: new Uint8Array(),
    });
    expect(path).toBe(join(nested, 'a.txt'));
  });

  it('refuses files over the size cap', async () => {
    const tooBig = { byteLength: MAX_SAVE_DOWNLOAD_BYTES + 1 } as Uint8Array;
    await expect(saveBytesToDownloads({ dir, name: 'big.zip', bytes: tooBig })).rejects.toThrow(
      /too large/
    );
    expect(await readdir(dir)).toEqual([]);
  });
});

describe('isPathInsideDirectory', () => {
  const downloads = join(tmpdir(), 'Downloads');

  it('accepts files inside the folder', () => {
    expect(isPathInsideDirectory(downloads, join(downloads, 'a.txt'))).toBe(true);
    expect(isPathInsideDirectory(downloads, join(downloads, '..a.txt'))).toBe(true);
  });

  it('rejects the folder itself, its parents, siblings and relative paths', () => {
    expect(isPathInsideDirectory(downloads, downloads)).toBe(false);
    expect(isPathInsideDirectory(downloads, join(downloads, '..', 'secret.txt'))).toBe(false);
    expect(isPathInsideDirectory(downloads, `${downloads}-other`)).toBe(false);
    expect(isPathInsideDirectory(downloads, 'a.txt')).toBe(false);
  });
});
