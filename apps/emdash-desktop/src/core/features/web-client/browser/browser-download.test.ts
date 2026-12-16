import { describe, expect, it, vi } from 'vitest';
import { downloadBytesInBrowser, type BrowserDownloadEnv } from './browser-download';

function fakeEnv() {
  const anchor = { href: '', download: '', click: vi.fn() };
  const scheduled: Array<() => void> = [];
  const blobs: Blob[] = [];
  const env: BrowserDownloadEnv = {
    createAnchor: () => anchor,
    createObjectURL: (blob) => {
      blobs.push(blob);
      return 'blob:fake';
    },
    revokeObjectURL: vi.fn(),
    schedule: (fn) => void scheduled.push(fn),
  };
  return { env, anchor, scheduled, blobs };
}

describe('downloadBytesInBrowser', () => {
  it('clicks a download link for the bytes and revokes the URL later', async () => {
    const { env, anchor, scheduled, blobs } = fakeEnv();
    const bytes = new Uint8Array([137, 80, 78, 71]);
    downloadBytesInBrowser({ name: 'image.png', bytes, mimeType: 'image/png' }, env);

    expect(anchor.href).toBe('blob:fake');
    expect(anchor.download).toBe('image.png');
    expect(anchor.click).toHaveBeenCalledOnce();
    expect(blobs[0]?.type).toBe('image/png');
    expect(new Uint8Array(await blobs[0]!.arrayBuffer())).toEqual(bytes);

    expect(env.revokeObjectURL).not.toHaveBeenCalled();
    scheduled.forEach((fn) => fn());
    expect(env.revokeObjectURL).toHaveBeenCalledWith('blob:fake');
  });

  it('uses the last path segment and a generic type', () => {
    const { env, anchor, blobs } = fakeEnv();
    downloadBytesInBrowser({ name: 'dir/sub\\archive.zip', bytes: new Uint8Array() }, env);
    expect(anchor.download).toBe('archive.zip');
    expect(blobs[0]?.type).toBe('application/octet-stream');
  });
});
