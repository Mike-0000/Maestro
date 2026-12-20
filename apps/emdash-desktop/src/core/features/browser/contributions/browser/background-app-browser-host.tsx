import { observer } from 'mobx-react-lite';
import { browserSessionStore } from '@core/features/browser/api/browser/browser-session-store';
import { BrowserSurface } from '@core/features/browser/contributions/browser/browser-surface';
import { getTaskAppBrowsers } from './app-stores';

/** Size a hidden page keeps, so model screenshots look like a browser tab beside a chat. */
const HIDDEN_PAGE_SIZE = { width: 1280, height: 800 };

/**
 * Renders the hidden pages of task app browsers whose task view is closed, so agents and the
 * conductor can open and drive a task's app while the developer looks at something else. Each
 * is the same browser as its task-view tab; it unmounts as soon as that tab mounts (the
 * developer opened the view) and the tab loads the same session there.
 *
 * Pages stay rendered but transparent and out of reach (opacity, not `visibility`): a guest the
 * compositor stops painting cannot be captured. Children are keyed and only ever appended or
 * removed, so React never moves a webview node (Electron reloads a guest whose element moves).
 */
export const BackgroundAppBrowserHost = observer(function BackgroundAppBrowserHost() {
  const pages = getTaskAppBrowsers().background.pages;
  if (pages.length === 0) return null;
  return (
    <div className="pointer-events-none fixed inset-0 z-[5] overflow-hidden" aria-hidden="true">
      {pages.map((browserId) => (
        <HiddenAppBrowser key={browserId} browserId={browserId} />
      ))}
    </div>
  );
});

const HiddenAppBrowser = observer(function HiddenAppBrowser({ browserId }: { browserId: string }) {
  const service = getTaskAppBrowsers();
  const session = browserSessionStore.getSession(browserId);

  // Out of the accessibility tree (the host is aria-hidden) but not `inert`: that blocks focus
  // inside the guest, so a model could not type into the page.
  return (
    <div
      data-background-browser={browserId}
      className="absolute overflow-hidden bg-background"
      style={{ left: 0, top: 0, ...HIDDEN_PAGE_SIZE, opacity: 0, pointerEvents: 'none' }}
    >
      <BrowserSurface
        browserId={browserId}
        visible={false}
        devServerUrls={
          session
            ? service.devServerUrls({
                projectId: session.projectId,
                workspaceId: session.workspaceId,
              })
            : []
        }
        profileLocked
        keepPageMounted
      />
    </div>
  );
});
