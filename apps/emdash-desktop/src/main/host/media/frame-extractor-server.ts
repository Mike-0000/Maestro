/**
 * One-shot loopback HTTP server for one frame extraction. It serves the extractor page and the
 * video to the hidden window, and takes the JPEGs the page posts back. Page and video share one
 * origin so the canvas stays untainted.
 *
 * Security: binds 127.0.0.1 only, every route sits under a random 32-hex path token, the `Host`
 * header must be exactly `127.0.0.1:<port>`, uploads are capped, must be JPEG, and are written
 * only to fixed names inside `outDir`. Anything else is refused.
 */

import { randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { rename, stat, unlink, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { mimeTypeOfPath } from '@core/features/media-gen/api/media-paths';

/** Largest JPEG the page may post (a 8x8 sheet of 1024 px tiles stays well below this). */
export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
/** Highest frame or sheet number accepted in a route. */
const MAX_INDEX = 9999;

export type FrameServerUploads = {
  /** Sheet number -> absolute path written. */
  sheets: ReadonlyMap<number, string>;
  /** Frame number -> absolute path written. */
  frames: ReadonlyMap<number, string>;
};

export type FrameServer = {
  /** `http://127.0.0.1:<port>/<token>/`: the page; every allowed URL starts with it. */
  baseUrl: string;
  uploads(): FrameServerUploads;
  close(): Promise<void>;
};

export type FrameServerOptions = {
  videoPath: string;
  outDir: string;
  page: string;
  maxUploadBytes?: number;
};

/** File name of sheet `n` inside the output folder. */
export function sheetFileName(index: number): string {
  return `sheet-${index}.jpg`;
}

/** File name of frame `n` inside the output folder: `frame-001.jpg`. */
export function frameFileName(index: number): string {
  return `frame-${String(index).padStart(3, '0')}.jpg`;
}

type Range = { start: number; end: number };

/** One `bytes=` range against a file of `size` bytes; null when it cannot be satisfied. */
export function parseRange(header: string, size: number): Range | null {
  const match = /^bytes=(\d*)-(\d*)$/u.exec(header.trim());
  if (!match || size <= 0) return null;
  const [, from = '', to = ''] = match;
  if (from === '' && to === '') return null;
  if (from === '') {
    const suffix = Number(to);
    if (suffix <= 0) return null;
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(from);
  const end = to === '' ? size - 1 : Math.min(Number(to), size - 1);
  if (!Number.isSafeInteger(start) || start >= size || end < start) return null;
  return { start, end };
}

function refuse(res: ServerResponse, status: number): void {
  res.writeHead(status, { 'content-type': 'text/plain', 'cache-control': 'no-store' });
  res.end(String(status));
}

function isJpeg(bytes: Buffer): boolean {
  return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
}

const PAGE_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  "media-src 'self'",
  "connect-src 'self'",
  "img-src 'self' blob: data:",
  "form-action 'none'",
  "base-uri 'none'",
].join('; ');

export async function startFrameServer(options: FrameServerOptions): Promise<FrameServer> {
  const token = randomBytes(16).toString('hex');
  const maxUploadBytes = options.maxUploadBytes ?? MAX_UPLOAD_BYTES;
  const videoType = mimeTypeOfPath(options.videoPath) ?? 'application/octet-stream';
  const sheets = new Map<number, string>();
  const frames = new Map<number, string>();
  let port = 0;

  const serveVideo = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    let size: number;
    try {
      size = (await stat(options.videoPath)).size;
    } catch {
      refuse(res, 404);
      return;
    }
    const headers = {
      'content-type': videoType,
      'accept-ranges': 'bytes',
      'cache-control': 'no-store',
    };
    const rangeHeader = req.headers.range;
    let range: Range = { start: 0, end: size - 1 };
    if (rangeHeader !== undefined) {
      const parsed = parseRange(rangeHeader, size);
      if (!parsed) {
        res.writeHead(416, { ...headers, 'content-range': `bytes */${size}` });
        res.end();
        return;
      }
      range = parsed;
      res.writeHead(206, {
        ...headers,
        'content-range': `bytes ${range.start}-${range.end}/${size}`,
        'content-length': String(range.end - range.start + 1),
      });
    } else {
      res.writeHead(200, { ...headers, 'content-length': String(size) });
    }
    if (size === 0) {
      res.end();
      return;
    }
    const stream = createReadStream(options.videoPath, { start: range.start, end: range.end });
    stream.on('error', () => res.destroy());
    res.on('close', () => stream.destroy());
    stream.pipe(res);
  };

  const receiveJpeg = async (
    req: IncomingMessage,
    res: ServerResponse,
    kind: 'sheet' | 'frame',
    index: number
  ): Promise<void> => {
    const declared = Number(req.headers['content-length'] ?? '0');
    if (Number.isFinite(declared) && declared > maxUploadBytes) {
      refuse(res, 413);
      req.resume();
      return;
    }
    const chunks: Buffer[] = [];
    let total = 0;
    let tooLarge = false;
    await new Promise<void>((resolve, reject) => {
      req.on('data', (chunk: Buffer) => {
        if (tooLarge) return;
        total += chunk.length;
        if (total > maxUploadBytes) {
          tooLarge = true;
          chunks.length = 0;
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => resolve());
      req.on('close', () => resolve());
      req.on('error', reject);
    });
    if (!req.complete) {
      res.destroy();
      return;
    }
    if (tooLarge) {
      refuse(res, 413);
      return;
    }
    const body = Buffer.concat(chunks);
    if (!isJpeg(body)) {
      refuse(res, 415);
      return;
    }
    const name = kind === 'sheet' ? sheetFileName(index) : frameFileName(index);
    const target = join(options.outDir, name);
    const temp = `${target}.tmp`;
    try {
      await writeFile(temp, body);
      await rename(temp, target);
    } catch {
      await unlink(temp).catch(() => undefined);
      refuse(res, 500);
      return;
    }
    (kind === 'sheet' ? sheets : frames).set(index, target);
    res.writeHead(204, { 'cache-control': 'no-store' });
    res.end();
  };

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (req.headers.host !== `127.0.0.1:${port}`) {
      refuse(res, 403);
      return;
    }
    const prefix = `/${token}/`;
    const url = req.url ?? '';
    if (!url.startsWith(prefix)) {
      refuse(res, 404);
      return;
    }
    const route = url.slice(prefix.length);
    const origin = req.headers.origin;
    if (origin !== undefined && origin !== `http://127.0.0.1:${port}`) {
      refuse(res, 403);
      return;
    }

    if (req.method === 'GET' && route === '') {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy': PAGE_CSP,
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      });
      res.end(options.page);
      return;
    }
    if (req.method === 'GET' && route === 'video') {
      await serveVideo(req, res);
      return;
    }
    const upload = /^(sheet|frame)\/([1-9]\d{0,3})$/u.exec(route);
    if (req.method === 'POST' && upload) {
      const index = Number(upload[2]);
      if (index > MAX_INDEX) {
        refuse(res, 404);
        return;
      }
      await receiveJpeg(req, res, upload[1] as 'sheet' | 'frame', index);
      return;
    }
    refuse(res, 404);
  };

  const server: Server = createServer((req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) refuse(res, 500);
      else res.destroy();
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    server.close();
    throw new Error('Frame server did not get a TCP port.');
  }
  port = address.port;

  let closed: Promise<void> | undefined;
  return {
    baseUrl: `http://127.0.0.1:${port}/${token}/`,
    uploads: () => ({ sheets, frames }),
    close: () => {
      closed ??= new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
      return closed;
    },
  };
}
