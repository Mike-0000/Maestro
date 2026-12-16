/**
 * Registers the shell-caching service worker in production builds. (The dev server serves
 * modules that must never be cached, and has no built shell to cache.)
 *
 * A new worker takes over for the next navigation. Never reload a backgrounded page: it can
 * still hold a recording, terminal scrollback or a draft being committed to IndexedDB.
 */
export function registerServiceWorker(): void {
  if (!import.meta.env.PROD || !('serviceWorker' in navigator)) return;
  window.addEventListener('load', () => {
    navigator.serviceWorker
      .register('/sw.js', { scope: '/', updateViaCache: 'none' })
      .then((registration) => {
        let checkedAt = Date.now();
        document.addEventListener('visibilitychange', () => {
          if (document.visibilityState !== 'visible' || Date.now() - checkedAt < 3_600_000) return;
          checkedAt = Date.now();
          void registration.update().catch(() => {});
        });
      })
      .catch(() => {
        // Without a worker the app still works; it just loads from the network.
      });
  });
}

/**
 * Calls back with the in-app path of a notification the person tapped while the app was open.
 * (When it was closed, the worker opens the app at that path instead.)
 */
export function onNotificationNavigate(handler: (path: string) => void): void {
  if (!('serviceWorker' in navigator)) return;
  navigator.serviceWorker.addEventListener('message', (event: MessageEvent<unknown>) => {
    const data = event.data;
    if (typeof data !== 'object' || data === null) return;
    const { type, path } = data as { type?: unknown; path?: unknown };
    if (type === 'maestro:navigate' && typeof path === 'string') handler(path);
  });
}
