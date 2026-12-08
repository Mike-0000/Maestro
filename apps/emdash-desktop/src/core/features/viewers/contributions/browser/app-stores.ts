import { toast } from '@emdash/ui/react/primitives';
import { isClientMode } from '@core/primitives/client-mode/browser/client-mode';
import {
  contributeScopedStore,
  getAppStores,
  scopedStoreToken,
  type AppScopedStoreContribution,
} from '@core/primitives/scoped-stores/browser';
import { setDeviceScope, viewerId } from '@core/primitives/viewer/browser/viewer-identity';
import { brainRole, playsNotificationSounds } from '../../api/browser/brain-role';
import { getViewersClient } from '../../api/browser/client';
import { viewerRelay } from '../../api/browser/relay';
import { ViewerSession } from '../../browser/viewer-session';

export const viewerSessionToken = scopedStoreToken<ViewerSession>('viewer-session');

/** What this page calls itself; the host prefers a paired device's own name. */
function describeThisPage(): { name: string; platform: string } {
  const nav = globalThis.navigator as
    | (Navigator & { userAgentData?: { platform?: string } })
    | undefined;
  const platform = (nav?.userAgentData?.platform || nav?.platform || 'unknown').slice(0, 60);
  if (!isClientMode()) return { name: 'Host window', platform };
  const app = nav?.userAgent.includes('Electron') ?? false;
  return { name: `${platform} ${app ? 'app' : 'browser'}`.slice(0, 120), platform };
}

export type ViewersAppStoreDeps = {
  /**
   * Installs the notification sound gate (the notifications service's
   * `setNotificationSoundGate`); null removes it. Passed in by the manifest, since a feature
   * slice may not import a service's browser surface.
   */
  setNotificationSoundGate(gate: (() => boolean) | null): void;
};

// First in the app scope: every brain-only store registers with `whenBrain` when it is created,
// and the lease only arrives after this session's hello.
export function createViewersAppStoreContributions(
  deps: ViewersAppStoreDeps
): readonly AppScopedStoreContribution[] {
  return [
    contributeScopedStore({
      token: viewerSessionToken,
      create: () =>
        new ViewerSession({
          viewerId,
          getClient: getViewersClient,
          describe: describeThisPage,
          applyState: (state) => brainRole.applyState(state),
          startRelay: () => viewerRelay.start(),
          setDeviceScope,
          toast: (message) => void toast(message),
          target: typeof window === 'undefined' ? null : window,
          byeOnPageHide: isClientMode(),
          isVisible: () => globalThis.document?.visibilityState !== 'hidden',
        }),
      activate: (session) => {
        // Notification sounds play only on the active viewer.
        deps.setNotificationSoundGate(() => playsNotificationSounds());
        session.start();
      },
      dispose: (session) => {
        deps.setNotificationSoundGate(null);
        session.stop();
      },
    }),
  ];
}

/** Returns the app-scoped viewer session. */
export function getViewerSession(): ViewerSession {
  return getAppStores().get(viewerSessionToken);
}
