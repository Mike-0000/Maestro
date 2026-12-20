import { AgentRosterStore } from '@core/features/agent-roster/api/browser/stores/agent-roster-store';
import { setDefaultTitleAvoidance } from '@core/features/conversations/api/browser/conversation-title-utils';
import { projectManagerStoreToken } from '@core/features/projects/contributions/app-store-tokens';
import {
  contributeScopedStore,
  getAppStores,
  scopedStoreToken,
  type AppScopedStoreContribution,
} from '@core/primitives/scoped-stores/browser';

const stopAvoidance = new WeakMap<AgentRosterStore, () => void>();

export const agentRosterStoreToken = scopedStoreToken<AgentRosterStore>('agents.roster');

// Resolves the projects store at create time; register after the projects contribution.
export const agentRosterAppStoreContributions: readonly AppScopedStoreContribution[] = [
  contributeScopedStore({
    token: agentRosterStoreToken,
    create: (_context, stores) => {
      const store = new AgentRosterStore(stores.get(projectManagerStoreToken));
      // New default titles keep clear of names agents hold or gave up recently.
      stopAvoidance.set(
        store,
        setDefaultTitleAvoidance(() => store.namesToAvoid())
      );
      return store;
    },
    dispose: (store) => {
      stopAvoidance.get(store)?.();
      stopAvoidance.delete(store);
      store.dispose();
    },
  }),
];

/** Returns the app-scoped roster of agents and their spoken names. */
export function getAgentRosterStore(): AgentRosterStore {
  return getAppStores().get(agentRosterStoreToken);
}
