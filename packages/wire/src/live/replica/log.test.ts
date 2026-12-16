import { waitFor } from '@emdash/shared/testing';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { LiveLogSnapshotData, LiveSnapshot } from '../../api/channel';
import { connect } from '../../api/connect';
import { defineContract, liveLog } from '../../api/define';
import { serve } from '../../api/serve';
import { memoryTransportPair } from '../../api/transports/memory';
import { replaceableTransport } from '../../api/transports/replaceable';
import { client } from '../../rpc/client';
import { forwardController } from '../../rpc/forward';
import { queuedClient } from '../../rpc/queued-client';
import { createTestWire } from '../../testing';
import { LiveLogSource } from '../log';
import { createLiveLogReplicaCache, ReplicaLog } from './log';

const api = defineContract({
  output: liveLog({ key: z.object({ id: z.string() }) }),
});

describe('createLiveLogReplicaCache', () => {
  it('resumes through both forwarding hops and resets after truncation or replacement', async () => {
    const log = new LiveLogSource({ generation: 1000, maxBufferBytes: 32 });
    log.append('initial terminal screen');
    const runtime = createTestWire(api, { output: () => log });
    const host = forwardController(
      api,
      queuedClient(api, async () => runtime.client)
    );
    const network = replaceableTransport();
    const connection = connect(network);
    const owner = client(api, connection);
    const ui = createTestWire(
      api,
      forwardController(
        api,
        queuedClient(api, async () => owner)
      )
    );
    const transferred: string[] = [];
    const install = () => {
      const pair = memoryTransportPair();
      const stop = serve(pair.right, host);
      pair.right.onDisconnect(stop);
      pair.left.onMessage((msg) => {
        if (msg.kind === 'result' && msg.ok && msg.value) {
          transferred.push((msg.value as LiveSnapshot<LiveLogSnapshotData>).data.text);
        }
      });
      network.install(pair.left);
    };
    install();
    const replica = new ReplicaLog(ui.client.output.handle({ id: 'terminal' }));
    try {
      await replica.ready;
      expect(replica.text()).toBe('initial terminal screen');
      network.detach();
      log.append(' 字');
      install();
      await waitFor(() => replica.text() === 'initial terminal screen 字');
      network.detach();
      install();
      await waitFor(() => transferred.length === 3);
      expect(transferred).toEqual(['initial terminal screen', ' 字', '']);
      network.detach();
      log.append('a full line of evicted history');
      log.append('retained');
      install();
      await waitFor(() => replica.text() === 'retained');
      network.detach();
      log.reseed();
      log.append('replacement');
      install();
      await waitFor(() => replica.text() === 'replacement');
      log.append('!');
      await waitFor(() => replica.text() === 'replacement!');
      expect(transferred.slice(-2)).toEqual(['retained', 'replacement']);
    } finally {
      await replica.dispose();
      await ui.dispose();
      connection.dispose();
      network.close();
      await runtime.dispose();
    }
  });

  it('seeds retained text and passes through appends under local cursors', async () => {
    const key = { id: 'session' };
    const log = new LiveLogSource({ generation: 1000 });
    log.append('seed\n');
    const contractClient = createTestWire(api, { output: () => log }).client;

    const replica = createLiveLogReplicaCache(api.output, contractClient.output);
    const lease = replica.acquire(key);
    const output = await lease.ready();
    const appends: string[] = [];
    output.onAppend((chunk) => appends.push(chunk));

    expect(output.text()).toBe('seed\n');
    log.append('next\n');
    await waitFor(() => appends.length === 1);

    expect(appends).toEqual(['next\n']);
    expect((await output.snapshot()).data.text).toBe('seed\nnext\n');

    await lease.release();
    await replica.dispose();
  });

  it('writes through to a custom log store', async () => {
    const key = { id: 'session' };
    const log = new LiveLogSource({ generation: 1000 });
    log.append('seed');
    const contractClient = createTestWire(api, { output: () => log }).client;
    let text = '';

    const replica = createLiveLogReplicaCache(api.output, contractClient.output, {
      store: () => ({
        reset: (data) => {
          text = data.text;
        },
        append: (chunk) => {
          text += chunk;
        },
        text: () => text,
      }),
    });
    const lease = replica.acquire(key);
    const output = await lease.ready();

    expect(output.text()).toBe('seed');
    log.append('\nnext');
    await waitFor(() => output.text() === 'seed\nnext');

    await lease.release();
    await replica.dispose();
  });

  it('supports write-only log sinks without readable text', async () => {
    const key = { id: 'session' };
    const log = new LiveLogSource({ generation: 1000 });
    log.append('seed');
    const contractClient = createTestWire(api, { output: () => log }).client;
    const writes: string[] = [];

    const replica = createLiveLogReplicaCache(api.output, contractClient.output, {
      store: () => ({
        reset: (data) => {
          writes.push(`reset:${data.text}`);
        },
        append: (chunk) => {
          writes.push(`append:${chunk}`);
        },
      }),
    });
    const lease = replica.acquire(key);
    const output = await lease.ready();

    expect(() => output.text()).toThrow('write-only LogSink');
    log.append('\nnext');
    await waitFor(() => writes.length === 2);
    expect(writes).toEqual(['reset:seed', 'append:\nnext']);

    await lease.release();
    await replica.dispose();
  });

  it('serves downstream clients from the local log buffer', async () => {
    const key = { id: 'session' };
    const log = new LiveLogSource({ generation: 1000 });
    const upstream = createTestWire(api, { output: () => log }).client;
    const replica = createLiveLogReplicaCache(api.output, upstream.output);
    const downstream = createTestWire(api, { output: replica }).client;

    const handle = downstream.output.handle(key);
    const updates: string[] = [];
    const detach = await handle.attach((update) => {
      updates.push((update.delta as { chunk: string }).chunk);
    });
    await handle.snapshot();
    log.append('served\n');
    await waitFor(() => updates.length === 1);

    expect((await handle.snapshot()).data.text).toBe('served\n');

    detach();
    await replica.dispose();
  });
});
