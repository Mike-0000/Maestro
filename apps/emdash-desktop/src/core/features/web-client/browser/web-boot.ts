import { domPortTransport, serve } from '@emdash/wire/rpc';
import { clientSessionDomain } from '@core/features/client-mode/api/client-session-contract';
import { CLIENT_MODE_SEARCH_PARAM } from '@core/primitives/client-mode/api/client-mode-search';
import { buildWebControllers, queuedWebHostClient, routeWebControllers } from './web-controllers';
import { createWebLink } from './web-link';
import { createWebSessionController } from './web-session-controller';

// The web client's boot script. The host serves the desktop renderer at `/app/` with this module
// ahead of the renderer's own, so by the time any renderer code runs the page already has what an
// Electron window gets from its preload and main process:
//
// - the page URL carries `maestroClient=1`, so the renderer runs as a Maestro client (pairing
//   gate, connection pill, host paths instead of local ones);
// - `window.electronAPI` hands out the desktop Wire port, served in the page by the web client's
//   controllers, which forward to the host over `/owner/web/wire`.
//
// Nothing here touches the renderer bundle: the page runs the same code a desktop window does.

const url = new URL(window.location.href);
if (url.searchParams.get(CLIENT_MODE_SEARCH_PARAM) !== '1') {
  url.searchParams.set(CLIENT_MODE_SEARCH_PARAM, '1');
  window.history.replaceState(window.history.state, '', url);
}

const reload = (): void => window.location.reload();

const link = createWebLink({
  origin: window.location.origin,
  clientName: browserDeviceName(),
  clientPlatform: 'web',
  onHostChanged: reload,
});
const host = queuedWebHostClient(() => link.ready());
const controller = routeWebControllers(
  buildWebControllers(
    {
      host,
      attached: () => link.current().phase === 'connected',
      appVersion: () => link.hostVersion(),
      openUrl: (target) => {
        window.open(target, '_blank', 'noopener,noreferrer');
      },
      close: () => window.close(),
    },
    { [clientSessionDomain]: createWebSessionController({ link, reload }) }
  )
);

let served = false;
window.electronAPI = {
  getPathForFile: () => '',
  requestWirePort: async (channel: string) => {
    if (served) throw new Error('The web client serves one Wire port per page');
    served = true;
    const channelPair = new MessageChannel();
    serve(domPortTransport(channelPair.port1), controller);
    window.postMessage({ kind: `${channel}:port` }, window.location.origin, [channelPair.port2]);
  },
  onBootStuck: () => () => {},
  requestBootEscape: async () => reload(),
  reportBootUsable: () => {},
};

void link.start();
startBridges();

// A frozen page can keep a stale socket and overdue timers. Park it, and resume the same
// renderer (including its drafts and scrollback) when the browser restores the page.
const lifecycle = new AbortController();
const { signal } = lifecycle;
document.addEventListener(
  'visibilitychange',
  () => {
    if (document.visibilityState === 'visible') link.probe();
  },
  { signal }
);
document.addEventListener('freeze', link.suspend, { signal });
document.addEventListener('resume', link.probe, { signal });
window.addEventListener('offline', link.suspend, { signal });
window.addEventListener('online', link.probe, { signal });
window.addEventListener('pageshow', link.probe, { signal });
window.addEventListener(
  'pagehide',
  (event) => {
    if (event.persisted) link.suspend();
    else {
      lifecycle.abort();
      link.close();
    }
  },
  { signal }
);

/**
 * What the host would have shown or opened on its own screen comes to the attached client: OS
 * notifications become browser notifications (when the person allowed them) and sign-in pages
 * open in a new tab.
 */
function startBridges(): void {
  void link.ready().then((owner) => {
    void owner.bridge.externalOpenRequests
      .subscribe(undefined, {
        onEvent: (request) => {
          window.open(request.url, '_blank', 'noopener,noreferrer');
        },
      })
      .catch(() => {});
    void owner.bridge.notifications
      .subscribe(undefined, {
        onEvent: (notification) => {
          if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
          const shown = new Notification(notification.title, {
            body: notification.body,
            tag: notification.groupKey,
          });
          shown.addEventListener('click', () => {
            window.focus();
            void owner.bridge
              .notificationOpened({
                notificationId: notification.notificationId,
                target: notification.target,
              })
              .catch(() => {});
          });
        },
      })
      .catch(() => {});
  });
}

/** A readable name for this browser in the host's device list. */
function browserDeviceName(): string {
  const agent = navigator.userAgent;
  const device = /iPad/.test(agent)
    ? 'iPad'
    : /iPhone/.test(agent)
      ? 'iPhone'
      : /Android/.test(agent)
        ? 'Android'
        : /Macintosh/.test(agent)
          ? navigator.maxTouchPoints > 1
            ? 'iPad'
            : 'Mac'
          : /Windows/.test(agent)
            ? 'Windows'
            : 'Browser';
  const browser = /Edg\//.test(agent)
    ? 'Edge'
    : /Chrome\//.test(agent)
      ? 'Chrome'
      : /Firefox\//.test(agent)
        ? 'Firefox'
        : /Safari\//.test(agent)
          ? 'Safari'
          : 'browser';
  return `${device} (${browser}, web)`;
}
