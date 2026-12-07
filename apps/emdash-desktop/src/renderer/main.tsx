import {
  connectSession,
  createChatContext,
  createChatState,
  createChatView,
  pinTopMode,
} from '@emdash/chat-ui';
import ReactDOM from 'react-dom/client';
import { composeCanvasBoardHandle } from '@core/features/canvas/api/browser/stores/board-handle';
import { getCanvasStore } from '@core/features/canvas/contributions/browser/app-stores';
import {
  canvasBoardMemento,
  canvasViewMemento,
} from '@core/features/canvas/contributions/mementos';
import { canvasViewDef } from '@core/features/canvas/contributions/views';
import { runClientGate } from '@core/features/client-mode/browser/run-client-gate';
import { installChatUiRuntime } from '@core/features/conversations/api/browser/chat/chat-ui-runtime';
import { configureDevPerfClient } from '@core/features/dev-perf/api/browser/client';
import { installMonacoFacetBinder } from '@core/features/editor/browser/monaco/install-monaco-facet-binder';
import { monacoBootstrap } from '@core/features/editor/browser/monaco/monaco-bootstrap';
import { getProjectManagerStore } from '@core/features/projects/api/browser/stores/project-selectors';
import { prefetchAppSettingsKey } from '@core/features/settings/api/browser/use-app-settings-key';
import { initSoundPlayer, soundPlayer } from '@core/features/settings/browser/sound-player';
import { brainRole } from '@core/features/viewers/api/browser/brain-role';
import { FramelessTitlebarOverlay } from '@core/features/workbench/browser/window-controls';
import { getSidebarStore } from '@core/features/workbench/contributions/browser/app-stores';
import { workbenchSidebarMemento } from '@core/features/workbench/contributions/mementos';
import { appStoreContributions } from '@core/manifests/browser/app-scoped-stores';
import { featureViewRuntimes } from '@core/manifests/browser/browser-contributions';
import { viewCatalog } from '@core/manifests/browser/view-catalog';
import { mementoCatalog } from '@core/manifests/shared/memento-catalog';
import { isClientMode } from '@core/primitives/client-mode/browser/client-mode';
import { log } from '@core/primitives/logging/browser/logger';
import { getMementosWireClient } from '@core/primitives/mementos/api/client';
import { configureMementos, initMementos } from '@core/primitives/mementos/browser';
import '@fontsource-variable/inter/index.css';
import '@emdash/ui/style.css';
import '@emdash/chat-ui/style.css';
import './index.css';
import 'devicon/devicon.min.css';
import 'katex/dist/katex.min.css';
import { MementoClientProvider, SubjectProvider } from '@core/primitives/mementos/react';
import {
  workbenchHistoryMemento,
  workbenchNavigationMemento,
} from '@core/primitives/navigation/api/mementos';
import { getNavigation } from '@core/primitives/navigation/browser/navigation-selectors';
import { setNotificationSoundPlayer } from '@core/primitives/notifications/browser/notification-sound';
import { createAppScope } from '@core/primitives/scoped-stores/browser';
import { appSubject } from '@core/primitives/subjects/api';
import { deviceScope } from '@core/primitives/viewer/browser/viewer-identity';
import { assertViewRuntimesComplete, registerViewRuntime } from '@core/primitives/views/react';
import { ErrorBoundary } from '@renderer/error-boundary';
import {
  dismissBootSplash,
  initBootSplash,
  showBootSplashEscapeHatch,
} from '@renderer/lib/boot/boot-splash';
import {
  appQueriesSettled,
  raceSplashGate,
  SPLASH_GATE_TIMEOUT_MS,
  waitForActiveProjectContext,
} from '@renderer/lib/boot/splash-gate';
import { wireExternalLinkRequests } from '@renderer/lib/external-link-requests';
import { getDesktopWireClient } from '@renderer/lib/runtime/desktop-wire-client';
import { seedDesktopWire } from '@renderer/lib/runtime/seed-desktop-wire';
import { seedRendererNavigationHost } from '@renderer/lib/runtime/seed-navigation-host';
import { initRendererPerfVitals } from '@renderer/utils/perf-vitals';
import { initStallLog } from '@renderer/utils/stall-log';
import { initNotificationDeliveryListener } from '@root/src/core/services/notifications/browser';
import { App } from './App';
import { wireNavigationTelemetry } from './lib/stores/navigation-telemetry';

const bootstrapStartedAt = performance.now();
let lastBootMarkAt = bootstrapStartedAt;
function bootMark(mark: string, extra?: Record<string, unknown>): void {
  const now = performance.now();
  log.info('boot-timeline renderer', {
    mark,
    sincePageStartMs: Math.round(now),
    sinceBootstrapMs: Math.round(now - bootstrapStartedAt),
    sincePreviousMarkMs: Math.round(now - lastBootMarkAt),
    ...extra,
  });
  lastBootMarkAt = now;
}

async function bootstrap() {
  bootMark('bootstrap-start');
  // The static splash from index.html is already painted; wire its watchdog
  // escape hatch before anything that could block.
  initBootSplash();
  // Core owns wire access through the seeded-connection seam; seed it before
  // React mounts so any slice can reach the wire without host imports.
  seedDesktopWire();

  // A client window boots only once its link to the host is attached. Until then the gate
  // shows pairing, connecting, or why the host refused. A local window never enters here.
  if (isClientMode()) await runClientGate({ windowChrome: <FramelessTitlebarOverlay /> });

  // Navigation lives in core behind a seeded host seam; the bootstrap hands it
  // the aggregated view catalog before the app scope creates the stores.
  seedRendererNavigationHost();

  installChatUiRuntime({
    connectSession,
    createChatContext,
    createChatState,
    createChatView,
    pinTopMode,
  });
  wireExternalLinkRequests();

  // Builds and activates all app-scoped stores (projects, machines, sidebar,
  // updates) before React mounts.
  createAppScope([...appStoreContributions]);
  // Give the app-global OpenFileStore its Monaco implementation before any
  // file tab can acquire facets (handle creation awaits Monaco internally).
  installMonacoFacetBinder();
  // Monaco starts first but is never awaited before render: facet handles
  // resolve it internally, so editors opened in the first second still work.
  void monacoBootstrap
    .init()
    .catch((error: unknown) => {
      log.warn('[monaco-bootstrap] init failed:', error);
    })
    .then(() => bootMark('monaco-ready'));
  initSoundPlayer();
  initNotificationDeliveryListener((sound, dedupeKey) => soundPlayer.play(sound, dedupeKey));
  setNotificationSoundPlayer((sound, dedupeKey) => soundPlayer.playIfEnabled(sound, dedupeKey));
  initRendererPerfVitals();
  initStallLog();
  configureDevPerfClient(async () => (await getDesktopWireClient()).devPerf);

  // Per-device presentation state is keyed by this viewer's device scope: 'host' at once for
  // the host window; a client learns its scope from the viewer session's hello, which the app
  // scope above has already started (it needs only the wire, never mementos).
  const scope = await awaitDeviceScope();

  // Stores may acquire memento spaces while project data loads, so initialize
  // the singleton before starting any store construction.
  configureMementos({
    getWireClient: getMementosWireClient,
    catalog: mementoCatalog,
    onError: (error) => log.error('Memento operation failed:', error),
    deviceScope: scope,
  });
  const mementoClient = await initMementos();
  bootMark('mementos-initialized');

  void prefetchAppSettingsKey('interface');
  void prefetchAppSettingsKey('browser');

  for (const contribution of featureViewRuntimes) registerViewRuntime(contribution);
  assertViewRuntimesComplete(viewCatalog);

  const appSpace = mementoClient.subject(appSubject({}));
  const historyHandle = appSpace.handle(workbenchHistoryMemento);
  const legacyNavigationHandle = appSpace.handle(workbenchNavigationMemento);
  const sidebarHandle = appSpace.handle(workbenchSidebarMemento);
  // The canvas sees one board: the shared `canvas.board` with this device's `canvas.view` over it.
  const canvasHandle = composeCanvasBoardHandle(
    appSpace.handle(canvasBoardMemento),
    appSpace.handle(canvasViewMemento)
  );
  const projectsLoaded = getProjectManagerStore()
    .load()
    .then(() => bootMark('projects-loaded'));
  // Memento reads queue behind the wire until the backend registers its
  // controllers, so navigation restore is a gate condition rather than a
  // render prerequisite. On the timeout path the restore lands after render;
  // the stores are observable, so the last-active view snaps in when ready.
  const navigationRestored = appSpace.ready.then(() => {
    bootMark('memento-handles-ready');
    getNavigation().attachMemento(historyHandle, legacyNavigationHandle);
    getSidebarStore().attachMemento(sidebarHandle);
    // Automatic writes to the shared board run on the brain only.
    getCanvasStore().attachMemento(canvasHandle, { brain: brainRole });
    if (getCanvasStore().openOnLaunch) getNavigation().navigate(canvasViewDef({}));
    wireNavigationTelemetry(getNavigation());
  });
  const sidebarInitialized = Promise.all([navigationRestored, projectsLoaded]).then(() => {
    if (!sidebarHandle.hasStoredValue) getSidebarStore().expandAllProjects();
  });

  // The gate below awaits only desktop context for the Project required by the restored view.
  const activeProjectReady = waitForActiveProjectContext({
    navigationRestored,
    projectsLoaded,
    activeProjectId: () => {
      const ref = getNavigation().currentRef;
      return ref.viewId === 'project' || ref.viewId === 'task'
        ? (ref.params as { projectId?: string }).projectId
        : undefined;
    },
    hydrateProjectContext: (projectId) => getProjectManagerStore().hydrateProjectContext(projectId),
  });

  const gate = raceSplashGate(
    [sidebarInitialized, activeProjectReady, appQueriesSettled()],
    SPLASH_GATE_TIMEOUT_MS
  );

  // Render immediately behind the splash; the gate only decides when the
  // splash lifts. Avoid double-mount in dev which can duplicate PTY sessions.
  ReactDOM.createRoot(document.getElementById('root') as HTMLElement).render(
    <ErrorBoundary>
      <MementoClientProvider client={mementoClient}>
        <SubjectProvider subject={appSubject({})}>
          <App />
        </SubjectProvider>
      </MementoClientProvider>
    </ErrorBoundary>
  );
  bootMark('react-render-called');

  const outcome = await gate;
  dismissBootSplash();
  bootMark('app-content-ready', { gate: outcome });
  window.electronAPI.reportBootUsable();
}

const DEVICE_SCOPE_SLOW_MS = 10_000;

/** This viewer's device scope; logs once if a client's hello is slow to answer. */
async function awaitDeviceScope(): Promise<string> {
  if (!isClientMode()) return await deviceScope();
  const slow = setTimeout(() => {
    log.warn('Still waiting for the host to answer hello; mementos are not loaded yet');
  }, DEVICE_SCOPE_SLOW_MS);
  try {
    const scope = await deviceScope();
    bootMark('device-scope-known');
    return scope;
  } finally {
    clearTimeout(slow);
  }
}

bootstrap().catch((error: unknown) => {
  log.error('Renderer bootstrap failed:', error);
  // A fatal bootstrap error leaves nothing behind the splash; surface the
  // escape hatch so the user can restart or reach recovery.
  showBootSplashEscapeHatch();
});
