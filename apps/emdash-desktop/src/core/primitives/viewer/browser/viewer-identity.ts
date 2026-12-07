import { isClientMode } from '@core/primitives/client-mode/browser/client-mode';

/**
 * This page's viewer identity. A viewer is one loaded renderer page, so the id is minted once
 * per page load; a reload is a new viewer.
 */
export const viewerId: string = globalThis.crypto.randomUUID();

/** The device scope of the host's own window. */
const HOST_SCOPE = 'host';

let scope: string | undefined;
let waiters: Array<(scope: string) => void> = [];

function hostScopeIfLocal(): string | undefined {
  // The host window is never in client mode, so it knows its scope without asking the host.
  if (scope === undefined && !isClientMode()) scope = HOST_SCOPE;
  return scope;
}

/**
 * The key for this device's presentation state: `'host'` for the host window (known at once),
 * the paired `deviceId` for a client (known once the viewer session's `hello` answered).
 */
export function deviceScope(): Promise<string> {
  const known = hostScopeIfLocal();
  if (known !== undefined) return Promise.resolve(known);
  return new Promise((resolve) => waiters.push(resolve));
}

/** The device scope if it is known yet. */
export function deviceScopeNow(): string | undefined {
  return hostScopeIfLocal();
}

/** Set by the viewer session from `hello`'s answer; settles every pending `deviceScope()`. */
export function setDeviceScope(next: string): void {
  scope = next;
  const pending = waiters;
  waiters = [];
  for (const resolve of pending) resolve(next);
}

/** Tests only: forget the scope and any waiters. */
export function resetDeviceScopeForTesting(): void {
  scope = undefined;
  waiters = [];
}
