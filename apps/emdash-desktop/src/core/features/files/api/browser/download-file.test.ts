import { describe, expect, it, vi } from 'vitest';
import { MAX_SAVE_DOWNLOAD_BYTES } from '@core/primitives/desktop-host/api/host-contract';
import { hostFileRefFromNativePath } from '@core/primitives/desktop-runtime/api';
import { downloadWorkspaceFile, type DownloadFileDeps } from './download-file';

vi.mock('@core/features/files/api/browser/client', () => ({ getFilesClient: vi.fn() }));
vi.mock('@core/primitives/desktop-host/browser/host-client', () => ({ getHostClient: vi.fn() }));

const REF = hostFileRefFromNativePath('/repo/image.png', undefined);
const BYTES = new Uint8Array([1, 2, 3]);

function deps(options: {
  type?: 'file' | 'directory';
  size?: number;
  truncated?: boolean;
  save?: { success: true; path: string | undefined } | { success: false; error: string };
}) {
  const cancel = vi.fn();
  const bytes = vi.fn(async () => BYTES);
  const readBytes = vi.fn(async () =>
    options.type === 'directory'
      ? { success: false, error: { type: 'is-a-directory', path: 'image.png' } }
      : {
          success: true,
          data: {
            meta: {
              name: 'image.png',
              mimeType: 'image/png',
              truncated: options.truncated ?? false,
              totalSize: options.size ?? BYTES.length,
              etag: 'e',
            },
            bytes,
            cancel,
          },
        }
  );
  const saveFileToDownloads = vi.fn(async () => options.save ?? { success: true, path: '/dl/x' });
  const value = {
    files: async () => ({
      readBytes,
    }),
    host: async () => ({ saveFileToDownloads }),
  } as unknown as DownloadFileDeps;
  return { value, readBytes, saveFileToDownloads, bytes, cancel };
}

describe('downloadWorkspaceFile', () => {
  it('reports the saved path when a desktop window wrote the file', async () => {
    const d = deps({ save: { success: true, path: 'C:\\Users\\me\\Downloads\\image (1).png' } });
    const outcome = await downloadWorkspaceFile(REF, d.value);
    expect(outcome).toEqual({ kind: 'saved', path: 'C:\\Users\\me\\Downloads\\image (1).png' });
    expect(d.saveFileToDownloads).toHaveBeenCalledWith({
      name: 'image.png',
      bytes: BYTES,
      mimeType: 'image/png',
    });
  });

  it('reports a started browser download when the web client saved it', async () => {
    const d = deps({ save: { success: true, path: undefined } });
    expect(await downloadWorkspaceFile(REF, d.value)).toEqual({
      kind: 'started',
      name: 'image.png',
    });
  });

  it('refuses files over the cap and stops the transfer', async () => {
    const d = deps({ size: MAX_SAVE_DOWNLOAD_BYTES + 1, truncated: true });
    const outcome = await downloadWorkspaceFile(REF, d.value);
    expect(outcome).toEqual({ kind: 'error', message: expect.stringMatching(/100 MB/) });
    expect(d.cancel).toHaveBeenCalledOnce();
    expect(d.bytes).not.toHaveBeenCalled();
    expect(d.saveFileToDownloads).not.toHaveBeenCalled();
  });

  it('reads with the cap as the byte limit', async () => {
    const d = deps({});
    await downloadWorkspaceFile(REF, d.value);
    expect(d.readBytes).toHaveBeenCalledWith(
      expect.objectContaining({ options: { maxBytes: MAX_SAVE_DOWNLOAD_BYTES } })
    );
  });

  it('refuses folders', async () => {
    const d = deps({ type: 'directory' });
    expect(await downloadWorkspaceFile(REF, d.value)).toEqual({
      kind: 'error',
      message: 'Folders cannot be downloaded.',
    });
  });

  it('passes a save failure through', async () => {
    const d = deps({ save: { success: false, error: 'disk full' } });
    expect(await downloadWorkspaceFile(REF, d.value)).toEqual({
      kind: 'error',
      message: 'disk full',
    });
  });
});
