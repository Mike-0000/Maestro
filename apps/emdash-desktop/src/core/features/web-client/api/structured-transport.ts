import type { Unsubscribe } from '@emdash/shared';
import {
  isWireMessage,
  WireSocketWriter,
  type WireMessage,
  type WireTransport,
} from '@emdash/wire/rpc';
import { decodeStructured, encodeStructured } from './structured-codec';

// The web client's owner link: one structured-codec message per WebSocket message. It is the
// browser counterpart of the V8 transport a Maestro client uses (`src/main/owner-link/`), with
// the same failure rules, and runs on both ends: the host wraps its server-side pipe in it, the
// page wraps its `WebSocket`.

/** A pipe of whole binary messages: a server-side WebSocket pipe, or a page's WebSocket. */
export type StructuredMessagePipe = {
  send(bytes: Uint8Array): unknown;
  onMessage(cb: (bytes: Uint8Array) => void): Unsubscribe;
  onClose(cb: () => void): Unsubscribe;
  close(): void;
  readonly closed: boolean;
  readonly bufferedAmount?: number;
  onDrain?(cb: () => void): Unsubscribe;
};

/** The largest message either side accepts: the listener's WebSocket cap. */
export const WEB_LINK_MAX_MESSAGE_BYTES = 32 * 1024 * 1024;

/**
 * A Wire transport over a message pipe.
 *
 * - A message that cannot be encoded, or encodes larger than the cap, throws a `DataCloneError`
 *   from `post`, so Wire fails that one call with `SERIALIZATION` and the link stays up.
 * - A received message over the cap, or one that does not decode, closes the pipe.
 */
export function structuredMessageTransport(
  pipe: StructuredMessagePipe,
  options: { maxMessageBytes?: number } = {}
): WireTransport {
  const maxMessageBytes = Math.min(
    options.maxMessageBytes ?? WEB_LINK_MAX_MESSAGE_BYTES,
    WEB_LINK_MAX_MESSAGE_BYTES
  );
  const messageListeners = new Set<(message: WireMessage) => void>();
  const disconnectListeners = new Set<() => void>();
  let disconnected = false;
  const writer = new WireSocketWriter(pipe);

  const notifyDisconnect = (): void => {
    if (disconnected) return;
    disconnected = true;
    writer.dispose();
    const listeners = [...disconnectListeners];
    disconnectListeners.clear();
    for (const listener of listeners) listener();
  };

  pipe.onMessage((bytes) => {
    if (disconnected) return;
    if (bytes.byteLength > maxMessageBytes) {
      pipe.close();
      return;
    }
    let message: unknown;
    try {
      message = decodeStructured(bytes);
    } catch {
      pipe.close();
      return;
    }
    if (!isWireMessage(message)) return;
    for (const listener of [...messageListeners]) listener(message);
  });
  pipe.onClose(notifyDisconnect);

  return {
    post(message, orderedTopic) {
      if (disconnected || pipe.closed) throw new Error('Web link is closed');
      let bytes: Uint8Array;
      try {
        bytes = encodeStructured(message);
      } catch (error) {
        throw dataCloneError(
          `Wire message could not be encoded: ${error instanceof Error ? error.message : String(error)}`
        );
      }
      if (bytes.byteLength > maxMessageBytes) {
        throw dataCloneError(
          `Wire message of ${bytes.byteLength} bytes is over the ${maxMessageBytes} byte limit`
        );
      }
      writer.post(message, bytes, orderedTopic);
    },
    onMessage(cb): Unsubscribe {
      messageListeners.add(cb);
      return () => messageListeners.delete(cb);
    },
    onDisconnect(cb): Unsubscribe {
      if (disconnected) {
        queueMicrotask(cb);
        return () => {};
      }
      disconnectListeners.add(cb);
      return () => disconnectListeners.delete(cb);
    },
    close() {
      notifyDisconnect();
      messageListeners.clear();
      pipe.close();
    },
  };
}

/** Wire recognises clone failures by this name and fails the call instead of the link. */
function dataCloneError(message: string): Error {
  const error = new Error(message);
  error.name = 'DataCloneError';
  return error;
}
