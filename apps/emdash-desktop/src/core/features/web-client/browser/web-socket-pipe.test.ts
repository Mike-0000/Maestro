import { getEventListeners } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { decodeStructured } from '../api/structured-codec';
import { structuredMessageTransport } from '../api/structured-transport';
import { openWebSocketPipe } from './web-socket-pipe';

class BrowserSocket extends EventTarget {
  static readonly OPEN = 1;
  static current: BrowserSocket;
  readyState = 0;
  bufferedAmount = 0;
  readonly sent: unknown[] = [];

  constructor() {
    super();
    BrowserSocket.current = this;
  }

  open(): void {
    this.readyState = BrowserSocket.OPEN;
    this.dispatchEvent(new Event('open'));
  }

  send(bytes: Uint8Array): void {
    this.sent.push(decodeStructured(bytes));
  }

  close(): void {
    this.readyState = 3;
    this.dispatchEvent(new Event('close'));
  }
}

describe('web owner socket', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it.each(['close', 'error', 'timeout', 'abort'])(
    'releases the handshake signal on %s and refuses late opens',
    async (reason) => {
      vi.useFakeTimers();
      vi.stubGlobal('WebSocket', BrowserSocket);
      const abort = new AbortController();
      const opened = openWebSocketPipe('wss://example.test/', {
        signal: abort.signal,
        timeoutMs: 100,
      });
      const failure = expect(opened).rejects.toMatchObject({ name: 'WebSocketOpenError' });
      const socket = BrowserSocket.current;
      if (reason === 'abort') abort.abort();
      else if (reason === 'timeout') await vi.advanceTimersByTimeAsync(100);
      else socket.dispatchEvent(new Event(reason));
      await failure;
      expect(getEventListeners(abort.signal, 'abort')).toEqual([]);
      socket.open();
      expect(socket.readyState).toBe(3);
    }
  );

  it('sends interactive calls before buffered bulk after drain', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('WebSocket', BrowserSocket);
    const abort = new AbortController();
    const opened = openWebSocketPipe('wss://example.test/', { signal: abort.signal });
    const socket = BrowserSocket.current;
    socket.open();
    const transport = structuredMessageTransport(await opened);
    expect(getEventListeners(abort.signal, 'abort')).toEqual([]);
    socket.bufferedAmount = 512 * 1024;
    const end = { kind: 'blob-end', channel: 'file' } as const;
    const input = {
      kind: 'call',
      id: 'key',
      path: 'desktop.conversations.tui.sendInput',
      input: { data: 'x' },
    } as const;
    transport.post(end);
    transport.post(input);
    await vi.advanceTimersByTimeAsync(50);
    expect(socket.sent).toEqual([]);
    socket.bufferedAmount = 0;
    await vi.advanceTimersByTimeAsync(50);
    expect(socket.sent).toEqual([input, end]);
    transport.close?.();
  });
});
