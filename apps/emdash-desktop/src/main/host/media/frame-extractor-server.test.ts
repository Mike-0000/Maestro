import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  frameFileName,
  parseRange,
  sheetFileName,
  startFrameServer,
  type FrameServer,
} from './frame-extractor-server';

type Reply = {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
};

function send(
  url: string,
  init: { method?: string; headers?: Record<string, string>; body?: Buffer; path?: string } = {}
): Promise<Reply> {
  const target = new URL(url);
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: '127.0.0.1',
        port: target.port,
        method: init.method ?? 'GET',
        // `path` is sent verbatim: Node does not normalise `..`.
        path: init.path ?? target.pathname,
        headers: { host: target.host, ...init.headers },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          })
        );
        res.on('error', reject);
      }
    );
    req.on('error', reject);
    req.end(init.body);
  });
}

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 0xff, 0xd9]);

let dir: string;
let videoPath: string;
let outDir: string;
let server: FrameServer;
const video = Buffer.from(Array.from({ length: 1000 }, (_, index) => index % 251));

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'frame-server-'));
  videoPath = join(dir, 'clip.mp4');
  outDir = join(dir, 'out');
  await writeFile(videoPath, video);
  await mkdir(outDir);
  server = await startFrameServer({ videoPath, outDir, page: '<p>page</p>', maxUploadBytes: 64 });
});

afterEach(async () => {
  await server.close();
  await rm(dir, { recursive: true, force: true });
});

describe('startFrameServer', () => {
  it('binds 127.0.0.1 under a 32-hex token and serves the page', async () => {
    expect(server.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{32}\/$/u);
    const reply = await send(server.baseUrl);
    expect(reply.status).toBe(200);
    expect(reply.body.toString()).toBe('<p>page</p>');
    expect(reply.headers['content-security-policy']).toContain("default-src 'none'");
  });

  it('answers 404 to a wrong token or no token', async () => {
    const origin = new URL(server.baseUrl).origin;
    expect((await send(`${origin}/${'0'.repeat(32)}/`)).status).toBe(404);
    expect((await send(`${origin}/${'0'.repeat(32)}/video`)).status).toBe(404);
    expect((await send(`${origin}/`)).status).toBe(404);
  });

  it('answers 403 to any other Host header', async () => {
    const port = new URL(server.baseUrl).port;
    for (const host of [`localhost:${port}`, 'evil.example', `127.0.0.1:${Number(port) + 1}`]) {
      const reply = await send(server.baseUrl, { headers: { host } });
      expect(reply.status).toBe(403);
    }
  });

  it('answers 403 to a cross-origin request', async () => {
    const reply = await send(`${server.baseUrl}sheet/1`, {
      method: 'POST',
      headers: { origin: 'http://evil.example' },
      body: JPEG,
    });
    expect(reply.status).toBe(403);
    expect(await readdir(outDir)).toEqual([]);
  });

  it('serves the video whole and by range', async () => {
    const whole = await send(`${server.baseUrl}video`);
    expect(whole.status).toBe(200);
    expect(whole.headers['accept-ranges']).toBe('bytes');
    expect(whole.headers['content-type']).toBe('video/mp4');
    expect(whole.body.equals(video)).toBe(true);

    const part = await send(`${server.baseUrl}video`, { headers: { range: 'bytes=100-199' } });
    expect(part.status).toBe(206);
    expect(part.headers['content-range']).toBe('bytes 100-199/1000');
    expect(part.body.equals(video.subarray(100, 200))).toBe(true);

    const open = await send(`${server.baseUrl}video`, { headers: { range: 'bytes=990-' } });
    expect(open.status).toBe(206);
    expect(open.body.equals(video.subarray(990))).toBe(true);

    const bad = await send(`${server.baseUrl}video`, { headers: { range: 'bytes=5000-' } });
    expect(bad.status).toBe(416);
    expect(bad.headers['content-range']).toBe('bytes */1000');
  });

  it('writes a posted sheet and frame under the expected names', async () => {
    const sheet = await send(`${server.baseUrl}sheet/2`, { method: 'POST', body: JPEG });
    const frame = await send(`${server.baseUrl}frame/7`, { method: 'POST', body: JPEG });
    expect(sheet.status).toBe(204);
    expect(frame.status).toBe(204);

    expect((await readFile(join(outDir, 'sheet-2.jpg'))).equals(JPEG)).toBe(true);
    expect((await readFile(join(outDir, 'frame-007.jpg'))).equals(JPEG)).toBe(true);
    expect(server.uploads().sheets.get(2)).toBe(join(outDir, sheetFileName(2)));
    expect(server.uploads().frames.get(7)).toBe(join(outDir, frameFileName(7)));
    expect((await readdir(outDir)).sort()).toEqual(['frame-007.jpg', 'sheet-2.jpg']);
  });

  it('refuses a body over the cap', async () => {
    const big = Buffer.concat([JPEG, Buffer.alloc(100)]);
    const declared = await send(`${server.baseUrl}sheet/1`, { method: 'POST', body: big });
    expect(declared.status).toBe(413);

    const chunked = await send(`${server.baseUrl}sheet/1`, {
      method: 'POST',
      headers: { 'transfer-encoding': 'chunked' },
      body: big,
    });
    expect(chunked.status).toBe(413);
    expect(await readdir(outDir)).toEqual([]);
  });

  it('refuses a body that is not a JPEG', async () => {
    const reply = await send(`${server.baseUrl}frame/1`, {
      method: 'POST',
      body: Buffer.from('<svg/>'),
    });
    expect(reply.status).toBe(415);
    expect(await readdir(outDir)).toEqual([]);
  });

  it('refuses paths with .. and anything outside the fixed routes', async () => {
    const base = new URL(server.baseUrl).pathname;
    const paths = [
      `${base}../video`,
      `${base}sheet/../../escape`,
      `${base}sheet/..%2F..%2Fescape`,
      `${base}frame/1/..`,
      `${base}frame/0`,
      `${base}frame/-1`,
      `${base}frame/10000`,
      `${base}sheet/01`,
      `${base}video?x=1`,
      `${base}other`,
    ];
    for (const path of paths) {
      const reply = await send(server.baseUrl, { method: 'POST', path, body: JPEG });
      expect(reply.status, path).toBe(404);
    }
    expect((await send(`${server.baseUrl}video`, { method: 'POST', body: JPEG })).status).toBe(404);
    expect((await send(`${server.baseUrl}sheet/1`)).status).toBe(404);
    expect(await readdir(outDir)).toEqual([]);
    expect(await readdir(dir)).toEqual(['clip.mp4', 'out']);
  });

  it('stops answering after close', async () => {
    await server.close();
    await expect(send(server.baseUrl)).rejects.toThrow();
  });
});

describe('parseRange', () => {
  it('parses single byte ranges and rejects the rest', () => {
    expect(parseRange('bytes=0-9', 100)).toEqual({ start: 0, end: 9 });
    expect(parseRange('bytes=90-', 100)).toEqual({ start: 90, end: 99 });
    expect(parseRange('bytes=-10', 100)).toEqual({ start: 90, end: 99 });
    expect(parseRange('bytes=50-500', 100)).toEqual({ start: 50, end: 99 });
    expect(parseRange('bytes=100-', 100)).toBeNull();
    expect(parseRange('bytes=9-1', 100)).toBeNull();
    expect(parseRange('bytes=0-1,5-6', 100)).toBeNull();
    expect(parseRange('items=0-1', 100)).toBeNull();
    expect(parseRange('bytes=-', 100)).toBeNull();
  });
});
