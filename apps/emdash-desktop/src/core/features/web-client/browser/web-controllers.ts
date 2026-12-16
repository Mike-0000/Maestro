import { createEventStreamHost } from '@emdash/wire/live';
import {
  createController,
  forwardContractImpl,
  forwardController,
  queuedClient,
  type Contract,
  type ContractClient,
  type ContractDefinitions,
  type Controller,
} from '@emdash/wire/rpc';
import { browserContract } from '@core/features/browser/api/contract';
import { guardOwnerControllers } from '@core/features/client-mode/api/owner-connection';
import { ownerHostWireContract } from '@core/features/client-mode/api/owner-contract';
import { clientProfilesContract } from '@core/features/client-profiles/api/contract';
import { devPerfContract } from '@core/features/dev-perf/api';
import { updatesContract, type DesktopUpdateState } from '@core/features/updates/api';
import { voiceContract, type VoiceEvent } from '@core/features/voice/api';
import {
  clientModeDomains,
  clientModeRouting,
  type DesktopDomain,
} from '@core/manifests/shared/client-mode-routing';
import { desktopDomainContracts } from '@core/manifests/shared/domain-contracts';
import {
  desktopHostContract,
  MAX_SAVE_DOWNLOAD_BYTES,
} from '@core/primitives/desktop-host/api/host-contract';
import { loggingWireContract } from '@core/primitives/logging/api/wire-contract';
import { downloadBytesInBrowser } from './browser-download';
import type { WebHostClient } from './web-link';

// The web client's desktop Wire bundle: what a Maestro client's main process serves its renderer
// (`src/main/client/client-controllers.ts`), rebuilt for a page. It reads the same routing table:
// a `forward` domain goes to the host as is; every other domain is answered here, because the
// page has no Electron main process behind it. The browser has no window chrome, OS dialogs,
// embedded webviews, updater or local files, so those answer "not available" in the shapes the
// renderer already handles; host paths and everything the agents touch are the host's.

type Routing = typeof clientModeRouting;

/** The desktop domains a client answers itself, in whole or in part. */
type ClientHandledDomain = {
  [Domain in DesktopDomain]: Routing[Domain]['client'] extends 'forward' ? never : Domain;
}[DesktopDomain];

/** A view of the host's owner contract whose calls wait for the first attach. */
export function queuedWebHostClient(ready: () => Promise<WebHostClient>): WebHostClient {
  return queuedClient(ownerHostWireContract, ready);
}

export type WebControllerDeps = {
  host: WebHostClient;
  attached(): boolean;
  /** The host's app version, once attached. */
  appVersion(): string;
  /** Opens a URL in a new browser tab. */
  openUrl(url: string): void;
  /** Ends the web session (the renderer asked to quit). */
  close(): void;
};

export function buildWebControllers(
  deps: WebControllerDeps,
  extra: Record<string, Controller>
): Record<string, Controller> {
  const controllers: Record<string, Controller> = {};
  for (const domain of clientModeDomains('forward')) {
    controllers[domain] = forwardDomain(domain, deps.host);
  }
  const handled: Record<ClientHandledDomain, Controller> = {
    appSettings: forwardDomain('appSettings', deps.host),
    browser: createWebBrowserController(),
    clientProfiles: createController(clientProfilesContract, {
      list: async () => [],
      add: async () => ({ success: false as const, error: UNAVAILABLE_PROFILES }),
      open: async () => ({ success: false as const, error: UNAVAILABLE_PROFILES }),
    }),
    // A page has no local file paths (it cannot read them), so every attachment is the host's.
    conversations: forwardDomain('conversations', deps.host),
    terminals: forwardDomain('terminals', deps.host),
    devPerf: createController(devPerfContract, {
      processSnapshot: () => ({ supported: false, processes: [] }),
      captureTrace: () => ({ success: false as const, error: { type: 'trace_in_progress' } }),
      setVerboseSpawnLogging: () => ({ enabled: false }),
      getVerboseSpawnLogging: () => ({ enabled: false }),
    }),
    host: createWebDesktopHostController(deps),
    logging: createController(loggingWireContract, {
      writeRendererLog: (input) => {
        const level = (input as { level?: string }).level;
        if (level === 'error' || level === 'warn') console[level]('[maestro]', input);
      },
    }),
    updates: createWebUpdatesController(deps),
    voice: createWebVoiceController(deps.host.desktop.voice),
  };
  for (const domain of Object.keys(clientModeRouting) as DesktopDomain[]) {
    if (controllers[domain]) continue;
    const controller = (handled as Partial<Record<DesktopDomain, Controller>>)[domain];
    if (!controller) throw new Error(`The web client has no controller for '${domain}'`);
    controllers[domain] = controller;
  }
  guardOwnerControllers(controllers, deps.attached);
  for (const [domain, controller] of Object.entries(extra)) {
    if (controllers[domain]) throw new Error(`Web client domain '${domain}' is already registered`);
    controllers[domain] = controller;
  }
  return controllers;
}

/** One controller for the whole bundle, routing `<domain>.<path>` the way the desktop gateway does. */
export function routeWebControllers(controllers: Record<string, Controller>): Controller {
  const route = (path: string): { controller: Controller; path: string } => {
    const dot = path.indexOf('.');
    const controller = dot > 0 ? controllers[path.slice(0, dot)] : undefined;
    if (!controller) throw new Error(`Unknown desktop wire path '${path}'`);
    return { controller, path: path.slice(dot + 1) };
  };
  return {
    async call(path, input, meta) {
      const routed = route(path);
      return await routed.controller.call(routed.path, input, meta);
    },
    resolveLive(topic) {
      const routed = route(topic);
      return routed.controller.resolveLive(routed.path);
    },
    acquireLive(topic) {
      const routed = route(topic);
      return routed.controller.acquireLive(routed.path);
    },
    async dispose() {
      for (const controller of Object.values(controllers)) await controller.dispose?.();
    },
  };
}

function forwardDomain(domain: DesktopDomain, host: WebHostClient): Controller {
  return forwardController(
    desktopDomainContracts[domain] as Contract<ContractDefinitions>,
    host.desktop[domain] as ContractClient<ContractDefinitions>
  );
}

const UNAVAILABLE_PROFILES = {
  type: 'unsupported',
  message: 'Client profiles are managed from Maestro on a computer.',
} as const;

const NOT_IN_BROWSER = 'Not available in the web client.';

/** The embedded browser needs Electron webviews, which a page does not have. */
function createWebBrowserController(): Controller {
  const unavailable = { success: false, error: NOT_IN_BROWSER };
  const notBound = {
    success: false as const,
    error: { type: 'not-bound' as const, message: NOT_IN_BROWSER },
  };
  return createController(browserContract, {
    registerSession: () => unavailable,
    unregisterSession: () => unavailable,
    bindWebContents: () => unavailable,
    setActiveBrowser: () => unavailable,
    getActiveBrowser: () => ({ browserId: null }),
    openDevTools: () => unavailable,
    captureScreenshot: () => unavailable,
    clearData: () => unavailable,
    clearProfileStorage: () => unavailable,
    clearBrowsingData: () => unavailable,
    observe: () => notBound,
    act: () => notBound,
    consoleTail: () => notBound,
    setControl: () => notBound,
    stopLease: () => unavailable,
    forgetControl: () => unavailable,
    ackOpenRequest: () => unavailable,
    capturePreview: () => null,
    events: createEventStreamHost(browserContract.events),
  });
}

/** The page is served by the host, so it is always the host's build: nothing to update here. */
function createWebUpdatesController(deps: WebControllerDeps): Controller {
  const state = (): DesktopUpdateState => ({ status: 'idle', currentVersion: deps.appVersion() });
  return createController(updatesContract, {
    check: () => ({ success: true as const, result: null }),
    download: () => ({ success: true as const, data: state() }),
    quitAndInstall: () => ({ success: false as const, error: NOT_IN_BROWSER }),
    openLatest: () => ({ success: false as const, error: NOT_IN_BROWSER }),
    getState: () => ({ success: true as const, data: state() }),
    getReleaseNotes: () => ({ success: true as const, data: null }),
    events: createEventStreamHost(updatesContract.events),
  });
}

/**
 * `host` (desktopHost): the page is the window. Links open in a new tab, the clipboard is the
 * browser's, and what needs the operating system (dialogs, menus, opening apps) is unavailable.
 * As for a Maestro client, a dropped blob lands on the host and the platform is the host's.
 */
function createWebDesktopHostController(deps: WebControllerDeps): Controller {
  const events = createEventStreamHost(desktopHostContract.events);
  const unsupported = () => ({ success: false, error: NOT_IN_BROWSER });
  return createController(desktopHostContract, {
    openExternal: ({ url }) => {
      deps.openUrl(url);
      return { success: true };
    },
    openPath: unsupported,
    showWorkspaceItemInFolder: unsupported,
    clipboardWriteText: async ({ text }) => {
      try {
        await navigator.clipboard.writeText(text);
        return { success: true };
      } catch (error) {
        return { success: false, error: error instanceof Error ? error.message : String(error) };
      }
    },
    persistDroppedBlob: async (input, meta) =>
      await deps.host.desktop.host.persistDroppedBlob(input, { signal: meta.signal }),
    persistClipboardImage: () => ({ success: true as const, path: null }),
    showTerminalContextMenu: unsupported,
    setMenuKeybindings: () => {},
    quit: () => {
      deps.close();
      return { success: true };
    },
    resolveQuitConfirmation: () => {},
    ackShutdownFlush: () => {},
    shutdownReady: () => {},
    openIn: unsupported,
    checkInstalledApps: () => ({}),
    listInstalledFonts: () => ({ success: true, fonts: [], cached: true }),
    openSelectDirectoryDialog: () => undefined,
    openSelectAudioFileDialog: () => undefined,
    saveTextFile: ({ defaultPath, content }) => {
      downloadText(defaultPath, content);
      return { success: true as const, path: undefined };
    },
    // A browser download: the page cannot pick the folder or learn the saved path.
    saveFileToDownloads: ({ name, bytes, mimeType }) => {
      if (bytes.byteLength > MAX_SAVE_DOWNLOAD_BYTES) {
        return { success: false as const, error: 'The file is too large to download.' };
      }
      downloadBytesInBrowser({ name, bytes, mimeType });
      return { success: true as const, path: undefined };
    },
    showDownloadedItem: unsupported,
    readAudioFileDataUrl: unsupported,
    minimizeWindow: unsupported,
    toggleMaximizeWindow: unsupported,
    closeWindow: () => {
      deps.close();
      return { success: true };
    },
    isWindowMaximized: () => true,
    getAppVersion: () => deps.appVersion(),
    getElectronVersion: () => '',
    getPlatform: async (_input, meta) =>
      await deps.host.desktop.host.getPlatform(undefined, { signal: meta.signal }),
    getPlatformDisplayName: () => 'Web',
    getDiagnosticLogAttachment: () => ({
      filename: 'maestro-web-client.txt',
      mimeType: 'text/plain' as const,
      content: `Maestro web client\n${navigator.userAgent}\n`,
    }),
    submitFeedback: unsupported,
    events,
  });
}

/**
 * `voice`: forwarded (settings, credentials, speech engines and synthesis are the host's), except
 * what belongs to the computer the person sits at: the host's global talk-key events are dropped,
 * as a Maestro client drops them, and the microphone settings are the browser's own.
 */
function createWebVoiceController(remote: ContractClient<typeof voiceContract>): Controller {
  let relay: AbortController | null = null;
  const events = createEventStreamHost(voiceContract.events, {
    onActive: () => {
      if (relay) return;
      const current = new AbortController();
      relay = current;
      remote.events
        .subscribe(undefined, {
          onEvent: (event: VoiceEvent) => {
            if (event.type !== 'global-toggle' && event.type !== 'global-hold') {
              events.emit(undefined, event);
            }
          },
          signal: current.signal,
        })
        .catch(() => {
          if (relay === current) relay = null;
        });
    },
    onIdle: () => {
      relay?.abort();
      relay = null;
    },
  });
  return createController(voiceContract, {
    ...forwardContractImpl(voiceContract, remote),
    openMicrophoneSettings: async () => {},
    events,
  });
}

function downloadText(name: string, content: string): void {
  const url = URL.createObjectURL(new Blob([content], { type: 'text/plain;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name.split(/[\\/]/).pop() || 'download.txt';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
