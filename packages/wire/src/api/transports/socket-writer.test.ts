import { EventEmitter } from 'node:events';
import { createManualClock } from '@emdash/shared/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { connect } from '../connect';
import type { WireMessage } from '../protocol';
import { reconnectingTransport } from './reconnecting';
import { WireSocketWriter } from './socket-writer';
import { streamTransport } from './stream';
import { webSocketTransport } from './websocket';

// Exercise the browser encoder, scheduling, and peer frame parser together.
function browserLink() {
  const input = new EventEmitter();
  const events = new EventEmitter();
  const received: WireMessage[] = [];
  const peer = streamTransport(input, {
    write(data) {
      events.emit('message', { data });
    },
  });
  peer.onMessage((message) => received.push(message));
  const socket = {
    binaryType: '',
    readyState: 1,
    bufferedAmount: 512 * 1024,
    send(bytes: Uint8Array) {
      input.emit('data', bytes);
    },
    close() {
      this.readyState = 3;
      events.emit('close');
    },
    addEventListener: events.on.bind(events),
  };
  const transport = webSocketTransport(socket);
  return { transport, socket, peer, received };
}

function output(topic: string, sequence: number, chunk: string): WireMessage {
  return {
    kind: 'update',
    topic,
    update: {
      generation: 1,
      baseSequence: sequence - 1,
      sequence,
      timestamp: 0,
      delta: { chunk },
    },
  };
}

describe('WebSocket scheduling', () => {
  afterEach(() => vi.useRealTimers());

  it('expedites input, replies and echo without reordering a topic or a blob stream', async () => {
    vi.useFakeTimers();
    const { transport, socket, received } = browserLink();
    const bulk = 'line\n'.repeat(10_000);
    const before = output('output|a', 1, bulk);
    const snapshot: WireMessage = { kind: 'result', id: 'screen', ok: true, value: bulk };
    const after = output('output|a', 2, 'echo');
    const gap: WireMessage = { kind: 'topic-gap', topic: 'output|a' };
    const echo = output('output|b', 1, 'key');
    const ack: WireMessage = { kind: 'result', id: 'ack', ok: true, value: 'ok' };
    const enter: WireMessage = { kind: 'call', id: 'key', path: 'remote.sendInput', input: '\r' };
    const transfer: WireMessage[] = [
      { kind: 'blob-pull', channel: 'upload', credit: 2 },
      { kind: 'blob-chunk', channel: 'upload', seq: 0, data: Uint8Array.of(5) },
      { kind: 'blob-chunk', channel: 'upload', seq: 1, data: Uint8Array.of(6) },
      { kind: 'blob-end', channel: 'upload' },
      { kind: 'blob-close', channel: 'upload' },
    ];
    for (const message of transfer) transport.post(message);
    transport.post(before);
    transport.post(snapshot, 'output|a');
    transport.post(after);
    transport.post(gap);
    transport.post(enter);
    transport.post(ack);
    transport.post(echo);
    await vi.advanceTimersByTimeAsync(40);
    expect(received).toEqual([]);
    socket.bufferedAmount = 0;
    await vi.advanceTimersByTimeAsync(40);
    expect(received).toEqual([enter, ack, echo, ...transfer, before, snapshot, after, gap]);
    transport.close?.();
  });

  it('never runs unsent commands after their deadline or explicit cancellation', async () => {
    vi.useFakeTimers();
    const { transport, socket, received } = browserLink();
    const connection = connect(transport);
    const abort = new AbortController();
    const cancelled = connection.call('submit', 'cancel', {
      signal: abort.signal,
      requireConnected: true,
    });
    abort.abort();
    await expect(cancelled).rejects.toMatchObject({ code: 'CANCELLED' });
    const expired = connection.call('submit', 'expire', { timeoutMs: 20, requireConnected: true });
    const rejection = expect(expired).rejects.toMatchObject({ code: 'TIMEOUT' });
    await vi.advanceTimersByTimeAsync(25);
    await rejection;
    transport.post({
      kind: 'call',
      path: 'remote.sendInput',
      id: 'paste',
      input: 'x'.repeat(70_000),
    });
    transport.post({ kind: 'call', path: 'remote.sendInput', id: 'enter', input: '\r' });
    socket.bufferedAmount = 0;
    await vi.advanceTimersByTimeAsync(40);
    expect(received).toMatchObject([{ id: 'paste' }, { id: 'enter' }]);
    connection.dispose();
    transport.close?.();
  });

  it('recovers from a flooded peer without replaying its old queue', async () => {
    vi.useFakeTimers();
    const first = browserLink();
    const next = browserLink();
    next.socket.bufferedAmount = 0;
    let opens = 0;
    const link = reconnectingTransport(async () => (++opens === 1 ? first : next).transport);
    const connection = connect(link);
    await link.ready();
    const command = connection.call('sendInput', 'dangerous', { requireConnected: true });
    expect(() => {
      for (let i = 0; i < 5000; i++) link.post(output('busy', i + 1, 'x'));
    }).toThrow('send queue');
    await expect(command).rejects.toMatchObject({ code: 'DISCONNECTED' });
    await link.ready();
    first.socket.bufferedAmount = 0;
    await vi.advanceTimersByTimeAsync(50);
    link.post({ kind: 'detach', topic: 'healthy' });
    expect(first.socket.readyState).toBe(3);
    expect(first.received).toEqual([]);
    expect(next.received).toEqual([{ kind: 'detach', topic: 'healthy' }]);
    connection.dispose();
    link.close();
  });

  it('keeps the same socket usable after a JSON serialization failure', async () => {
    const { transport, socket, peer } = browserLink();
    socket.bufferedAmount = 0;
    peer.onMessage((message) => {
      if (message.kind === 'call') {
        peer.post({ kind: 'result', id: message.id, ok: true, value: message.input });
      }
    });
    const open = vi.fn(async () => transport);
    const link = reconnectingTransport(open);
    const connection = connect(link);
    await link.ready();
    await expect(connection.call('echo', 1n)).rejects.toMatchObject({
      code: 'SERIALIZATION',
      delivery: 'not-sent',
    });
    await expect(connection.call('echo', 'ok')).resolves.toBe('ok');
    expect(open).toHaveBeenCalledOnce();
    connection.dispose();
    link.close();
  });

  it('bounds bytes independently of frame count, closing instead of silently dropping', () => {
    const close = vi.fn();
    const send = vi.fn();
    const writer = new WireSocketWriter({ send, close, bufferedAmount: 500_000 });
    const bytes = new Uint8Array(1024 * 1024);
    const chunk: WireMessage = { kind: 'blob-chunk', channel: 'c', seq: 1, data: bytes };
    expect(() => {
      for (let i = 0; i < 40; i++) writer.post(chunk, bytes);
    }).toThrow('send queue');
    expect(close).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();
  });

  it('shrinks the next write burst after a slow drain and closes a stalled socket', async () => {
    async function burstAfter(ms: number) {
      const clock = createManualClock();
      let drain!: () => void;
      const close = vi.fn();
      let sent = 0;
      const writer = new WireSocketWriter(
        {
          send: () => ++sent !== 1,
          close,
          onDrain(cb) {
            drain = cb;
            return () => {};
          },
        },
        clock
      );
      const bytes = new Uint8Array(8192);
      for (let i = 0; i < 20; i++) writer.post({ kind: 'blob-end', channel: `${i}` }, bytes);
      await clock.advanceBy(ms);
      expect(sent).toBe(1);
      drain();
      writer.dispose();
      return { sent, closed: close.mock.calls.length };
    }
    const fast = await burstAfter(1);
    const slow = await burstAfter(200);
    expect(slow.sent).toBeGreaterThan(1);
    expect(slow.sent).toBeLessThan(fast.sent);
    expect(slow.closed).toBe(0);
    expect(await burstAfter(15_000)).toEqual({ sent: 1, closed: 1 });
  });

  it('probes pressure-only adapters without a drain event and gives bulk a turn', async () => {
    const clock = createManualClock();
    const sent: number[] = [];
    const writer = new WireSocketWriter(
      {
        send(bytes) {
          sent.push(bytes[0]!);
          return false;
        },
        close: vi.fn(),
      },
      clock
    );
    writer.post({ kind: 'blob-end', channel: 'a' }, Uint8Array.of(1));
    writer.post({ kind: 'blob-end', channel: 'b' }, Uint8Array.of(2));
    for (let i = 3; i < 50; i++) writer.post({ kind: 'cancel', id: `${i}` }, Uint8Array.of(i));
    expect(sent).toEqual([1]);
    await clock.advanceBy(1000);
    expect(sent[1]).toBe(3);
    expect(sent.indexOf(2)).toBeLessThan(sent.indexOf(49));
    const order = Array.from({ length: 47 }, (_, i) => i + 3);
    expect(sent.filter((id) => id !== 2)).toEqual([1, ...order]);
    expect(sent.filter((id) => id === 2)).toEqual([2]);
    writer.dispose();
  });
});
