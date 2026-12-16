import { isClientMode } from '@core/primitives/client-mode/browser/client-mode';

// The client gate feeds the very same status stream used by the connection pill. Do not open
// a second subscription per terminal or import the gate's UI into a local window.
const listeners = new Set<(connected: boolean) => void>();
let connected = false;
let generation = 0;

export function setClientConnected(next: boolean): void {
  if (connected === next) return;
  connected = next;
  if (next) generation += 1;
  for (const listener of listeners) listener(next);
}

/** Capture before an async lookup, then compare before sending to catch even a short drop. */
export function clientConnectionGeneration(): number | undefined {
  if (!isClientMode()) return 0;
  return connected ? generation : undefined;
}

/** Immediately reports the current state. Local windows have no owner link to wait for. */
export function observeClientConnected(cb: (connected: boolean) => void): () => void {
  if (!isClientMode()) {
    cb(true);
    return () => {};
  }
  listeners.add(cb);
  cb(connected);
  return () => listeners.delete(cb);
}
