import { err } from '@emdash/shared';
import { createController, type Controller } from '@emdash/wire/rpc';
import { expose } from '@emdash/wire/state';
import { clientSessionContract } from '@core/features/client-mode/api/client-session-contract';
import type { WebLink } from './web-link';

/**
 * `clientSession` for the web client: the domain a Maestro client's main process serves its
 * renderer, answered from the page's own link, so the client gate (pairing, connecting, busy,
 * takeover, revoked) and the connection pill work unchanged in a browser.
 */
export function createWebSessionController(deps: { link: WebLink; reload(): void }): Controller {
  return createController(clientSessionContract, {
    status: expose(clientSessionContract.status, { state: deps.link.status }),
    // The page can only pair with the host that served it, whatever address was typed.
    pair: ({ code }) => deps.link.pair(code),
    retryNow: () => deps.link.retryNow(),
    takeOver: () => deps.link.takeOver(),
    forget: async () => {
      await deps.link.forget();
      deps.reload();
    },
    relaunch: () => deps.reload(),
    requestHostUpdate: (input) => deps.link.requestHostUpdate(input),
    createShortcut: async () =>
      err({
        type: 'unsupported',
        message:
          'In Safari, use Share → Add to Home Screen. In Chrome or Edge, use Install app from the menu.',
      }),
  });
}
