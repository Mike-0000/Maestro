import { encodeResourceUri, type HostFileRef } from '@emdash/core/primitives/path/api';
import { getFilesClient, type FilesClient } from '@core/features/files/api/browser/client';
import { MAX_SAVE_DOWNLOAD_BYTES } from '@core/primitives/desktop-host/api/host-contract';
import { getHostClient, type HostClient } from '@core/primitives/desktop-host/browser/host-client';

export type DownloadFileOutcome =
  /** A desktop window wrote the file into this computer's Downloads folder. */
  | { kind: 'saved'; path: string }
  /** A web client handed the file to the browser, which saves it in its Downloads folder. */
  | { kind: 'started'; name: string }
  | { kind: 'error'; message: string };

export type DownloadFileDeps = {
  files: () => Promise<Pick<FilesClient['fs'], 'readBytes'>>;
  host: () => Promise<Pick<HostClient, 'saveFileToDownloads'>>;
};

const defaultDeps: DownloadFileDeps = {
  files: async () => (await getFilesClient()).fs,
  host: getHostClient,
};

const TOO_LARGE_MESSAGE = `Files larger than ${MAX_SAVE_DOWNLOAD_BYTES / (1024 * 1024)} MB cannot be downloaded.`;

function errorMessage(error: unknown, fallback: string): string {
  if (typeof error === 'string') return error;
  if (error instanceof Error) return error.message;
  if (error && typeof error === 'object') {
    if ('message' in error && typeof error.message === 'string' && error.message) {
      return error.message;
    }
    if ('type' in error && typeof error.type === 'string') return error.type;
  }
  return fallback;
}

/**
 * Copies a workspace file from wherever the workspace lives (this computer, an SSH machine, a
 * workspace server or a client-mode host) into the Downloads folder of the computer the person
 * sits at. The read goes through the files domain like every other file read, so it is held to
 * the same host path checks; the save goes through the `host` domain, which is always answered
 * on this side (the local main process, a client's own main process, or the web client's page).
 */
export async function downloadWorkspaceFile(
  ref: HostFileRef,
  deps: DownloadFileDeps = defaultDeps
): Promise<DownloadFileOutcome> {
  try {
    const files = await deps.files();
    const uri = encodeResourceUri(ref);
    // The files domain has no stat, and a zero-byte probe would cost the host a full read for its
    // ETag, so read once with the cap as the limit: a larger file comes back truncated.
    const read = await files.readBytes({ uri, options: { maxBytes: MAX_SAVE_DOWNLOAD_BYTES } });
    if (!read.success) {
      if (read.error.type === 'is-a-directory') {
        return { kind: 'error', message: 'Folders cannot be downloaded.' };
      }
      return { kind: 'error', message: errorMessage(read.error, 'Unknown error') };
    }
    const { meta } = read.data;
    if (meta.truncated || meta.totalSize > MAX_SAVE_DOWNLOAD_BYTES) {
      // The metadata arrives first: stop the host sending bytes we will not use.
      read.data.cancel();
      return { kind: 'error', message: TOO_LARGE_MESSAGE };
    }
    const bytes = await read.data.bytes();

    const saved = await (
      await deps.host()
    ).saveFileToDownloads({ name: meta.name, bytes, mimeType: meta.mimeType });
    if (!saved.success) return { kind: 'error', message: saved.error };
    return saved.path ? { kind: 'saved', path: saved.path } : { kind: 'started', name: meta.name };
  } catch (error) {
    return { kind: 'error', message: errorMessage(error, 'The file could not be downloaded.') };
  }
}
