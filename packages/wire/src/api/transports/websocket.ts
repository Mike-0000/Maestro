import type { WireTransport } from '../protocol';
import { WireSocketWriter, type SocketOutput } from './socket-writer';
import { framedStreamTransport } from './stream';

/** The slice of the WHATWG `WebSocket` this transport needs; browsers and Node both satisfy it. */
export type WebSocketLike = {
  binaryType: string;
  readonly readyState: number;
  readonly bufferedAmount?: number;
  send(data: Uint8Array<ArrayBuffer>): void;
  close(code?: number, reason?: string): void;
  addEventListener(event: 'message', cb: (event: { data: unknown }) => void): void;
  addEventListener(event: 'close' | 'error', cb: () => void): void;
};

const SOCKET_OPEN = 1;

/** Carries stream-transport frames over an already-open WebSocket. */
export function webSocketTransport(socket: WebSocketLike): WireTransport {
  socket.binaryType = 'arraybuffer';
  return framedWebSocketTransport({
    get bufferedAmount() {
      return socket.bufferedAmount;
    },
    send(bytes) {
      if (socket.readyState !== SOCKET_OPEN) throw new Error('WebSocket is not open');
      // The stream encoder allocates each frame in its own ArrayBuffer.
      socket.send(bytes as Uint8Array<ArrayBuffer>);
    },
    onMessage(cb) {
      socket.addEventListener('message', ({ data }) => {
        if (data instanceof ArrayBuffer) cb(new Uint8Array(data));
        else if (ArrayBuffer.isView(data)) {
          cb(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
        }
      });
    },
    onClose(cb) {
      socket.addEventListener('close', cb);
      socket.addEventListener('error', cb);
    },
    close: () => socket.close(),
  });
}

type FramedSocket = SocketOutput & {
  onMessage(cb: (bytes: Uint8Array) => void): void;
  onClose(cb: () => void): void;
};

/** Browser and Node use exactly the same framing and scheduling on `/wire`. */
export function framedWebSocketTransport(socket: FramedSocket): WireTransport {
  const writer = new WireSocketWriter(socket, undefined, () => transport.close?.());
  const transport: WireTransport = framedStreamTransport(
    {
      on(event: 'data' | 'close' | 'end' | 'error', cb: (chunk: Uint8Array) => void): void {
        if (event === 'data') socket.onMessage(cb);
        else if (event === 'close') socket.onClose(cb as () => void);
      },
    },
    (message, bytes, topic) => writer.post(message, bytes, topic)
  );
  transport.onDisconnect(() => {
    writer.dispose();
    socket.close();
  });
  return transport;
}
