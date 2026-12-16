import type { StructuredMessagePipe } from '../api/structured-transport';

/** The WebSocket closed before it opened; a browser does not say why (no HTTP status). */
export class WebSocketOpenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WebSocketOpenError';
  }
}

/** Opens `url` and resolves with a pipe of whole binary messages once the socket is open. */
export function openWebSocketPipe(
  url: string,
  options: { signal?: AbortSignal; timeoutMs?: number } = {}
): Promise<StructuredMessagePipe> {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(new WebSocketOpenError('Aborted'));
      return;
    }
    const socket = new WebSocket(url);
    socket.binaryType = 'arraybuffer';
    let opening = true;
    const timer = setTimeout(
      () => failOpen('The host did not answer in time'),
      options.timeoutMs ?? 15_000
    );
    const onAbort = (): void => failOpen('Aborted');
    options.signal?.addEventListener('abort', onAbort, { once: true });

    function finishOpening(): void {
      opening = false;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
    }

    function failOpen(message: string): void {
      if (!opening) return;
      finishOpening();
      reject(new WebSocketOpenError(message));
      socket.close();
    }

    const messageListeners = new Set<(bytes: Uint8Array) => void>();
    const closeListeners = new Set<() => void>();
    let closed = false;
    const markClosed = (): void => {
      if (closed) return;
      closed = true;
      const listeners = [...closeListeners];
      closeListeners.clear();
      for (const listener of listeners) listener();
    };

    socket.addEventListener('open', () => {
      if (!opening) {
        socket.close();
        return;
      }
      finishOpening();
      resolve({
        get bufferedAmount() {
          return socket.bufferedAmount;
        },
        send(bytes) {
          if (closed || socket.readyState !== WebSocket.OPEN) throw new Error('Socket is closed');
          socket.send(bytes as Uint8Array<ArrayBuffer>);
        },
        onMessage(cb) {
          messageListeners.add(cb);
          return () => messageListeners.delete(cb);
        },
        onClose(cb) {
          if (closed) {
            queueMicrotask(cb);
            return () => {};
          }
          closeListeners.add(cb);
          return () => closeListeners.delete(cb);
        },
        close() {
          markClosed();
          socket.close();
        },
        get closed() {
          return closed;
        },
      });
    });
    socket.addEventListener('message', (event: MessageEvent) => {
      const data: unknown = event.data;
      if (!(data instanceof ArrayBuffer)) return;
      const bytes = new Uint8Array(data);
      for (const listener of [...messageListeners]) listener(bytes);
    });
    socket.addEventListener('close', () => {
      if (opening) {
        finishOpening();
        reject(new WebSocketOpenError('The host closed the connection'));
      }
      markClosed();
    });
    socket.addEventListener('error', () => {
      if (opening) failOpen('The host closed the connection');
      else markClosed();
    });
  });
}
