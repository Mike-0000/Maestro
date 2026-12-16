import { remoteDeviceWireContract } from '@emdash/core/services/remote-control/api';
import { systemClock } from '@emdash/shared/scheduling';
import {
  client,
  connect,
  reconnectingTransport,
  webSocketTransport,
  type ContractClient,
  type WireTransport,
} from '@emdash/wire/rpc';
import { createReconnectSchedule } from './backoff';

export type LinkStatus = 'connecting' | 'online' | 'reconnecting';

/** The typed host API: `api.remote.*`. */
export type RemoteApi = ContractClient<typeof remoteDeviceWireContract>;

export type WireLink = {
  readonly api: RemoteApi;
  /** Wake a pending retry, or verify the current socket after sleep or a network change. */
  probe(): Promise<boolean>;
  interrupt(): void;
  close(): void;
};

export type WireLinkOptions = {
  url: string;
  /** Revalidate the HttpOnly cookie and device before restoring any subscriptions. */
  verifySession(): Promise<boolean>;
  onStatus(status: LinkStatus): void;
  onSlow(slow: boolean): void;
};

const CONNECT_TIMEOUT_MS = 10_000;
const SLOW_MS = 1_500;

/** `wss://host/wire` for a page served over https, `ws://` otherwise. */
export function wireUrlFor(location: { protocol: string; host: string }): string {
  return `${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}/wire`;
}

/** One stable logical connection. Only the outbox, not Wire, may retain unsent calls. */
export function createWireLink(options: WireLinkOptions): WireLink {
  let closed = false;
  let firstDial = true;
  let dial: AbortController | undefined;
  let abandonCurrent: (() => void) | undefined;
  let wakeRetry: (() => void) | undefined;
  let heartbeat: ReturnType<typeof setTimeout> | undefined;
  let slowTimer: ReturnType<typeof setTimeout> | undefined;
  let probing: Promise<boolean> | undefined;
  let lastReply = 0;
  let roundTrip = 1_000;

  async function connectOnce(): Promise<WireTransport> {
    // The first dial immediately follows /session or /pair. On subsequent dials even a working
    // socket might now belong to a different device (another tab changed the cookie).
    if (!firstDial && !(await options.verifySession())) throw new Error('Session changed');
    firstDial = false;
    if (closed) throw new Error('Link closed');
    dial = new AbortController();
    const socket = await openSocket(options.url, dial.signal);
    dial = undefined;
    const inner = webSocketTransport(socket);
    const disconnect = new Set<() => void>();
    let dead = false;
    const abandon = (): void => {
      if (dead) return;
      dead = true;
      if (abandonCurrent === abandon) abandonCurrent = undefined;
      for (const listener of disconnect) listener();
      inner.close?.();
    };
    abandonCurrent = abandon;
    inner.onDisconnect(abandon);
    return {
      post: (message) => inner.post(message),
      onMessage: (cb) =>
        inner.onMessage((message) => {
          if (dead) return;
          if (message.kind === 'result') lastReply = Date.now();
          cb(message);
        }),
      onDisconnect(cb) {
        disconnect.add(cb);
        return () => disconnect.delete(cb);
      },
      close: abandon,
    };
  }

  const transport = reconnectingTransport(connectOnce, {
    retrySchedule: createReconnectSchedule(),
    clock: {
      ...systemClock,
      // Let an explicit online/resume event cut short backoff without starting a second dial.
      sleep(delay, { signal } = {}) {
        return new Promise<void>((resolve) => {
          const finish = (): void => {
            clearTimeout(timer);
            signal?.removeEventListener('abort', finish);
            wakeRetry = undefined;
            resolve();
          };
          const timer = setTimeout(finish, delay);
          wakeRetry = finish;
          signal?.addEventListener('abort', finish, { once: true });
        });
      },
    },
  });
  const connection = connect(transport, { maxHeldCalls: 0 });
  const api = client(remoteDeviceWireContract, connection);

  function scheduleHeartbeat(): void {
    clearTimeout(heartbeat);
    if (closed || !abandonCurrent || document.visibilityState !== 'visible') return;
    // Recent RPC replies already prove the round trip. On slow links send less traffic and give
    // each probe more time, but never leave a half-open mobile socket hanging indefinitely.
    const interval = Math.min(30_000, 10_000 + 10 * roundTrip);
    const remaining = lastReply + interval - Date.now();
    if (remaining <= 0) void probe();
    else heartbeat = setTimeout(scheduleHeartbeat, Math.min(remaining, interval));
  }

  function probe(): Promise<boolean> {
    const abandon = abandonCurrent;
    if (closed || !abandon) {
      wakeRetry?.();
      return Promise.resolve(false);
    }
    if (probing) return probing;
    clearTimeout(heartbeat);
    const start = Date.now();
    const timeoutMs = Math.min(12_000, Math.max(3_500, 4 * roundTrip + SLOW_MS));
    slowTimer = setTimeout(() => options.onSlow(true), SLOW_MS);
    const pending = api.remote.ping(undefined, { timeoutMs }).then(
      () => {
        if (abandon !== abandonCurrent) return false;
        roundTrip = Math.round(0.7 * roundTrip + 0.3 * Math.max(0, Date.now() - start));
        clearTimeout(slowTimer);
        probing = undefined;
        options.onSlow(false);
        scheduleHeartbeat();
        return true;
      },
      () => {
        if (abandonCurrent === abandon) abandon();
        return false;
      }
    );
    if (abandonCurrent === abandon) probing = pending;
    return pending;
  }

  function stopHeartbeat(): void {
    clearTimeout(heartbeat);
    clearTimeout(slowTimer);
    probing = undefined;
  }

  transport.onReconnect(() => {
    if (closed || !abandonCurrent) return;
    lastReply = Date.now();
    options.onStatus('online');
    scheduleHeartbeat();
  });
  transport.onDisconnect(() => {
    if (closed) return;
    stopHeartbeat();
    options.onStatus('reconnecting');
    // A failed post can detach the transport even before the browser emits a close event.
    abandonCurrent?.();
  });

  return {
    api,
    probe,
    interrupt() {
      dial?.abort();
      abandonCurrent?.();
    },
    close() {
      if (closed) return;
      closed = true;
      stopHeartbeat();
      dial?.abort();
      connection.dispose();
      transport.close();
    },
  };
}

function openSocket(url: string, signal: AbortSignal): Promise<WebSocket> {
  return new Promise<WebSocket>((resolve, reject) => {
    const socket = new WebSocket(url);
    socket.binaryType = 'arraybuffer';
    const fail = (message: string): void => {
      cleanup();
      socket.close();
      reject(new Error(message));
    };
    const timer = setTimeout(() => fail('Timed out connecting to the host'), CONNECT_TIMEOUT_MS);
    const onOpen = (): void => {
      cleanup();
      resolve(socket);
    };
    const onFailure = (): void => fail('Could not connect to the host');
    function cleanup(): void {
      clearTimeout(timer);
      signal.removeEventListener('abort', onFailure);
      socket.removeEventListener('open', onOpen);
      socket.removeEventListener('error', onFailure);
      socket.removeEventListener('close', onFailure);
    }
    signal.addEventListener('abort', onFailure, { once: true });
    socket.addEventListener('open', onOpen);
    socket.addEventListener('error', onFailure);
    socket.addEventListener('close', onFailure);
  });
}
