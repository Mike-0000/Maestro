import { describe, expect, it, vi } from 'vitest';
import { resyncRetry } from '../follower';
import { LiveLogClient } from './client';
import { LiveLogSource } from './source';

function setup(options: { maxBufferBytes?: number; generation?: number } = {}) {
  const server = new LiveLogSource({
    generation: options.generation ?? 1000,
    maxBufferBytes: options.maxBufferBytes,
  });
  const onReset = vi.fn<(data: { baseOffset: number; text: string; truncated: boolean }) => void>();
  const onAppend = vi.fn<(chunk: string) => void>();
  const refetchSnapshot = vi.fn(async () => server.snapshot());
  const client = new LiveLogClient({
    refetchSnapshot,
    onReset,
    onAppend,
    onResyncFailed: resyncRetry(),
  });

  client.seed(server.snapshot());
  server.subscribe((update) => client.applyUpdate(update));

  return { server, client, onReset, onAppend, refetchSnapshot };
}

describe('LiveLogSource', () => {
  it('computes suffix offsets in UTF-8 and falls back at retention and generation boundaries', () => {
    const log = new LiveLogSource({ generation: 10, maxBufferBytes: 5 });
    log.append('abc');
    log.append('é');
    log.append('字');
    const full = { baseOffset: 3, text: 'é字', truncated: true };
    expect(log.snapshot().data).toEqual(full);
    const at = (sequence: number) => log.snapshot({ generation: 10, sequence }).data;
    expect(at(0)).toEqual(full);
    expect(at(1)).toEqual(full);
    expect(at(2)).toEqual({ baseOffset: 5, text: '字', truncated: true });
    expect(at(3)).toEqual({ baseOffset: 8, text: '', truncated: true });
    expect(at(4)).toEqual(full);
    expect(at(-1)).toEqual(full);
    expect(at(2.5)).toEqual(full);
    expect(log.snapshot({ generation: 9, sequence: 2 }).data).toEqual(full);
    log.reseed({ baseOffset: 20, text: 'é', truncated: true });
    const cursor = log.snapshot();
    log.append('x');
    expect(log.snapshot(cursor).data).toEqual({ baseOffset: 22, text: 'x', truncated: true });
    expect(at(3)).toEqual({ baseOffset: 20, text: 'éx', truncated: true });
  });

  it('advances the output generation even when runs restart in the same millisecond', () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1000);
    try {
      const server = new LiveLogSource();
      const initial = server.snapshot().generation;
      expect(new LiveLogSource().snapshot().generation).not.toBe(initial);
      server.reseed();
      const next = server.snapshot().generation;
      server.reseed();
      expect(next).toBeGreaterThan(initial);
      expect(server.snapshot().generation).toBeGreaterThan(next);
    } finally {
      now.mockRestore();
    }
  });

  it('emits envelope-correct append updates', () => {
    const server = new LiveLogSource({ generation: 1000 });
    const updates: unknown[] = [];
    server.subscribe((update) => updates.push(update));

    server.append('hello');

    expect(updates).toEqual([
      {
        generation: 1000,
        baseSequence: 0,
        sequence: 1,
        timestamp: expect.any(Number),
        delta: { chunk: 'hello' },
      },
    ]);
  });

  it('snapshots the retained tail with offset and truncation metadata', () => {
    const server = new LiveLogSource({ generation: 1000, maxBufferBytes: 5 });

    server.append('abc');
    server.append('de');
    server.append('fg');

    expect(server.snapshot()).toMatchObject({
      generation: 1000,
      sequence: 3,
      data: {
        baseOffset: 3,
        text: 'defg',
        truncated: true,
      },
    });
  });
});

describe('LiveLogClient', () => {
  it('does not replace a live screen with a late suffix or repeat its last delta', async () => {
    const log = new LiveLogSource();
    log.append('seed');
    const writes: string[] = [];
    const client = new LiveLogClient({
      refetchSnapshot: async (cursor) => log.snapshot(cursor),
      onReset: (data) => writes.push(`reset:${data.text}`),
      onAppend: (chunk) => writes.push(chunk),
      onResyncFailed: resyncRetry(),
    });
    client.seed(log.snapshot());
    log.subscribe((update) => {
      client.applyUpdate(update);
      client.applyUpdate(update);
    });
    const pending = client.refresh();
    log.append('live');
    await pending;
    log.append(' next');
    await client.refresh();
    expect(writes).toEqual(['reset:seed', 'live', ' next']);
    client.dispose();
  });

  it('seeds from a snapshot and applies append updates', () => {
    const { server, client, onReset, onAppend } = setup();

    server.append('hello');
    server.append(' world');

    expect(onReset).toHaveBeenCalledWith({ baseOffset: 0, text: '', truncated: false });
    expect(onAppend).toHaveBeenNthCalledWith(1, 'hello');
    expect(onAppend).toHaveBeenNthCalledWith(2, ' world');
    expect(client.writtenOffset).toBe('hello world'.length);
  });

  it('resyncs on sequence gaps', async () => {
    const { client, refetchSnapshot } = setup();

    client.applyUpdate({
      generation: 1000,
      baseSequence: 99,
      sequence: 100,
      timestamp: 0,
      delta: { chunk: 'gap' },
    });

    await vi.waitFor(() => expect(refetchSnapshot).toHaveBeenCalledTimes(1));
  });

  it('refreshes from a fresh snapshot on demand', async () => {
    const server = new LiveLogSource({ generation: 1000 });
    const onReset =
      vi.fn<(data: { baseOffset: number; text: string; truncated: boolean }) => void>();
    const onAppend = vi.fn<(chunk: string) => void>();
    const refetchSnapshot = vi.fn(async () => server.snapshot());
    const client = new LiveLogClient({
      refetchSnapshot,
      onReset,
      onAppend,
      onResyncFailed: resyncRetry(),
    });
    client.seed(server.snapshot());

    server.append('offline output');
    await client.refresh();

    expect(client.writtenOffset).toBe('offline output'.length);
    expect(refetchSnapshot).toHaveBeenCalledTimes(1);
    expect(onReset).toHaveBeenCalledTimes(1);
    expect(onAppend).toHaveBeenCalledWith('offline output');
  });
});
