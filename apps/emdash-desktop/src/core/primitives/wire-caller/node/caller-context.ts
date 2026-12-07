import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Who made the Wire call being served, when it did not come from the host's own window. Only the
 * owner tier sets one: it wraps each `bridge.*` and `desktop.*` call of an owner connection in
 * `runWithWireCaller`. The host window and in-process callers have none.
 */
export type WireCaller = {
  kind: 'owner';
  /** The owner connection the call arrived on; one per socket. */
  connectionId: string;
  /** The owner session attached on that connection. */
  sessionId: string;
  /** The paired owner device. */
  deviceId: string;
  /** The device's name as paired, when the owner tier knows it. */
  deviceName?: string;
  /** Which route accepted the socket: the desktop client app or a browser at `/app/`. */
  client: 'desktop' | 'web';
};

const storage = new AsyncLocalStorage<WireCaller>();

/**
 * Runs `fn` with `caller` as the current Wire caller. Everything `fn` starts, including the
 * promises it awaits, sees the same caller; code outside it does not.
 */
export function runWithWireCaller<T>(caller: WireCaller, fn: () => T): T {
  return storage.run(caller, fn);
}

/** The caller of the Wire call being served; undefined for the host window or in-process calls. */
export function currentWireCaller(): WireCaller | undefined {
  return storage.getStore();
}

/**
 * Runs `fn` with no Wire caller. Long-lived work started while serving a call (timers, sweeps)
 * should not carry that caller into callbacks that run later on behalf of nobody in particular.
 */
export function outsideWireCaller<T>(fn: () => T): T {
  return storage.exit(fn);
}
