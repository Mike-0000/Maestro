import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import type { WireTransport } from '../api/protocol';
import { framedWebSocketTransport } from '../api/transports/websocket';
import {
  acceptWebSocketPipe,
  connectWebSocketPipe,
  type ConnectWebSocketOptions,
  type WebSocketEndpointOptions,
} from './websocket-pipe';

/** True when the request asks to upgrade to a version 13 WebSocket. */
export function isWebSocketUpgrade(request: IncomingMessage): boolean {
  return (
    request.method === 'GET' &&
    String(request.headers.upgrade ?? '').toLowerCase() === 'websocket' &&
    typeof request.headers['sec-websocket-key'] === 'string' &&
    request.headers['sec-websocket-version'] === '13'
  );
}

/** The caller authenticates the request before handing off the socket. */
export function acceptWebSocket(
  request: IncomingMessage,
  socket: Duplex,
  head: Uint8Array,
  options: WebSocketEndpointOptions = {}
): WireTransport {
  return framedWebSocketTransport(acceptWebSocketPipe(request, socket, head, options));
}

/** Dials a WebSocket endpoint and resolves once the upgrade completes. */
export async function connectWebSocket(options: ConnectWebSocketOptions): Promise<WireTransport> {
  return framedWebSocketTransport(await connectWebSocketPipe(options));
}
