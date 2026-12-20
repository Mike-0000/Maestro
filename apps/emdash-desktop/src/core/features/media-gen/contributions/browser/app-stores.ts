import {
  contributeScopedStore,
  scopedStoreToken,
  type AppScopedStoreContribution,
} from '@core/primitives/scoped-stores/browser';
import { AgentNoticeBridge } from '../../api/browser/agent-notice-bridge';
import { ReviewRequestBridge } from '../../api/browser/review-request-bridge';

const reviewRequestBridgeToken = scopedStoreToken<ReviewRequestBridge>(
  'mediaGen.reviewRequestBridge'
);
const agentNoticeBridgeToken = scopedStoreToken<AgentNoticeBridge>('mediaGen.agentNoticeBridge');

// The review bridge reaches the agent roster and navigation stores when a request arrives, and the
// notice bridge reaches the conductor's messenger: register after those.
export const mediaGenAppStoreContributions: readonly AppScopedStoreContribution[] = [
  contributeScopedStore({
    token: reviewRequestBridgeToken,
    create: () => {
      const bridge = new ReviewRequestBridge();
      bridge.start();
      return bridge;
    },
    dispose: (bridge) => bridge.dispose(),
  }),
  contributeScopedStore({
    token: agentNoticeBridgeToken,
    create: () => {
      const bridge = new AgentNoticeBridge();
      bridge.start();
      return bridge;
    },
    dispose: (bridge) => bridge.dispose(),
  }),
];
