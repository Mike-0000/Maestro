import { mkdir, unlink, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { MAX_SAVE_DOWNLOAD_BYTES } from '@core/primitives/desktop-host/api/host-contract';

const MAX_NAME_ATTEMPTS = 1000;
const MAX_NAME_LENGTH = 200;
const WINDOWS_RESERVED_STEM = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i;
// Characters no Windows file name may hold, plus control characters. A file on a Linux or macOS
// host can be named with them, so they are replaced on every platform for one predictable result.
const UNSAFE_NAME_CHARS = /[<>:"/\\|?*\u0000-\u001f\u007f]/g;

/**
 * A file name that is safe to create in the Downloads folder: the last path segment only, without
 * characters any of Windows, macOS or Linux refuses, and never a Windows device name.
 */
export function sanitizeDownloadName(name: string): string {
  const segment = name.split(/[\\/]/).pop() ?? '';
  let cleaned = segment.replace(UNSAFE_NAME_CHARS, '_').replace(/[. ]+$/, '');
  if (cleaned.length > MAX_NAME_LENGTH) {
    const { stem, ext } = splitExtension(cleaned);
    cleaned = `${stem.slice(0, Math.max(1, MAX_NAME_LENGTH - ext.length))}${ext}`;
  }
  if (!cleaned || cleaned === '.' || cleaned === '..') return 'download';
  const { stem } = splitExtension(cleaned);
  return WINDOWS_RESERVED_STEM.test(stem) ? `_${cleaned}` : cleaned;
}

function splitExtension(name: string): { stem: string; ext: string } {
  const dot = name.lastIndexOf('.');
  // A leading dot names a dotfile (".env"), not an extension.
  if (dot <= 0) return { stem: name, ext: '' };
  return { stem: name.slice(0, dot), ext: name.slice(dot) };
}

/** The name for the given attempt: `name.ext`, then `name (1).ext`, `name (2).ext`, … */
export function downloadNameCandidate(name: string, attempt: number): string {
  if (attempt === 0) return name;
  const { stem, ext } = splitExtension(name);
  return `${stem} (${attempt})${ext}`;
}

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error;
}

/**
 * Writes `bytes` into `dir` under the first free name from {@link downloadNameCandidate}. Each
 * attempt creates the file exclusively (`wx`), so an existing file is never overwritten, even one
 * that appears between attempts. Returns the path written.
 */
export async function saveBytesToDownloads(args: {
  dir: string;
  name: string;
  bytes: Uint8Array;
}): Promise<string> {
  if (args.bytes.byteLength > MAX_SAVE_DOWNLOAD_BYTES) {
    throw new Error('The file is too large to download.');
  }
  await mkdir(args.dir, { recursive: true });
  const name = sanitizeDownloadName(args.name);
  for (let attempt = 0; attempt < MAX_NAME_ATTEMPTS; attempt += 1) {
    const path = join(args.dir, downloadNameCandidate(name, attempt));
    try {
      await writeFile(path, args.bytes, { flag: 'wx' });
      return path;
    } catch (error) {
      if (isErrnoException(error) && error.code === 'EEXIST') continue;
      // The file was created but not fully written: do not leave a partial download behind.
      await unlink(path).catch(() => {});
      throw error;
    }
  }
  throw new Error(`No free name for ${name} in ${args.dir}.`);
}

/** True when `path` is a file inside `dir` (not `dir` itself, and not outside it). */
export function isPathInsideDirectory(dir: string, path: string): boolean {
  if (!isAbsolute(path)) return false;
  const rel = relative(resolve(dir), resolve(path));
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}
