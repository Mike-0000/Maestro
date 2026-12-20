import {
  contributeScopedStore,
  scopedStoreToken,
  type AppScopedStoreContribution,
} from '@core/primitives/scoped-stores/browser';
import { FileOpenBridge } from '../../api/browser/open-request-bridge';

const fileOpenBridgeToken = scopedStoreToken<FileOpenBridge>('editor.fileOpenBridge');

// The bridge reaches the agent roster and navigation stores when a request arrives; register after both.
export const editorAppStoreContributions: readonly AppScopedStoreContribution[] = [
  contributeScopedStore({
    token: fileOpenBridgeToken,
    create: () => {
      const bridge = new FileOpenBridge();
      bridge.start();
      return bridge;
    },
    dispose: (bridge) => bridge.dispose(),
  }),
];
