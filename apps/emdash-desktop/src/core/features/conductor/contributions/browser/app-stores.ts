import type { CanvasStore } from '@core/features/canvas/api/browser/stores/canvas-store';
import { canvasStoreToken } from '@core/features/canvas/contributions/browser/app-stores';
import { whenBrain } from '@core/features/viewers/api/browser/brain-role';
import {
  dictationStoreToken,
  voiceStoreToken,
} from '@core/features/voice/contributions/browser/app-stores';
import {
  contributeScopedStore,
  getAppStores,
  scopedStoreToken,
  type AppScopedStoreContribution,
} from '@core/primitives/scoped-stores/browser';
import { seedAgentMessenger } from '../../api/browser/agent-message-seam';
import { CONDUCTOR_COMMAND_CHANNEL } from '../../api/view-relay';
import { createAgentMessenger } from '../../browser/agent-message-delivery';
import { startAgentRequestBridge } from '../../browser/agent-request-bridge';
import { ChatConductorManager } from '../../browser/chat-conductor/manager';
import { ConductorStore } from '../../browser/conductor-store';
import { startRemoteVoiceBridge } from '../../browser/remote-voice-bridge';
import { startCanvasRestartStallWatcher } from '../../browser/restart-stall';
import { seedWorkbenchView } from '../../browser/roster';
import { startWhenBrain } from '../../browser/view/brain-work';
import { createConductorCommandHandler } from '../../browser/view/view-commands';
import { createConductorViewLink } from '../../browser/view/view-link';
import { readWorkbenchView } from '../../browser/workbench-view';

export const conductorStoreToken = scopedStoreToken<ConductorStore>('conductor');
export const chatConductorManagerToken = scopedStoreToken<ChatConductorManager>(
  'conductor.chat-conductors'
);

/** One link for both stores: this page's brain role and the viewers relay. */
const viewLink = createConductorViewLink();

let stopConductorBrain: (() => void) | undefined;
let stopChatsBrain: (() => void) | undefined;
/** The canvas each conductor store was made with, for its brain work. */
const canvasOf = new WeakMap<ConductorStore, CanvasStore>();
/** The conductor store each manager was made with, for the views' commands. */
const conductorOf = new WeakMap<ChatConductorManager, ConductorStore>();

// Resolves the canvas and voice stores at create time; register after both. Everything
// autonomous starts only on the brain (the one page that runs the conductor), through
// `whenBrain`; every other page shows the brain's conductor and sends it the developer's input.
export const conductorAppStoreContributions: readonly AppScopedStoreContribution[] = [
  contributeScopedStore({
    token: conductorStoreToken,
    create: (_context, stores) => {
      const canvas = stores.get(canvasStoreToken);
      // Focus follows the view on screen (canvas, task view, or neither), not the canvas alone.
      seedWorkbenchView(readWorkbenchView);
      const conductor = new ConductorStore(canvas, stores.get(voiceStoreToken), viewLink);
      canvasOf.set(conductor, canvas);
      // Finished dictation goes straight to the agent in front, on whichever page dictated.
      stores.get(dictationStoreToken).setSender((text) => conductor.sendDictation(text));
      return conductor;
    },
    activate: (store) => {
      store.activate();
      const canvas = canvasOf.get(store);
      if (!canvas) return;
      stopConductorBrain?.();
      stopConductorBrain = startWhenBrain(whenBrain, [
        // Attention pipeline, finished-turn relay, calls, and publishing the display.
        () => store.activateBrain(),
        // Paired devices drive the brain's conductor.
        () => startRemoteVoiceBridge(store, canvas),
        // Agents on the canvas reach the brain's conductor through their session's MCP tool.
        () => startAgentRequestBridge(store.requests),
        // Claude sessions a restart left idle on "didn't finish before the previous session
        // ended" are told to continue.
        () => startCanvasRestartStallWatcher(canvas),
        // Other slices (media review feedback, finished media jobs) type messages into agents
        // through the brain only, so each message is delivered once.
        () => {
          seedAgentMessenger(createAgentMessenger(canvas));
          return () => seedAgentMessenger(undefined);
        },
      ]);
    },
    dispose: (store) => {
      stopConductorBrain?.();
      stopConductorBrain = undefined;
      store.dispose();
    },
  }),
  // Each chat's own conductor. Reads readiness and defaults from the conductor store's status.
  contributeScopedStore({
    token: chatConductorManagerToken,
    create: (_context, stores) => {
      const conductor = stores.get(conductorStoreToken);
      const manager = new ChatConductorManager(stores.get(canvasStoreToken), conductor, viewLink);
      // The chat conductor in front takes the typed box and voice commands instead of Maestro.
      conductor.setChatConductors(manager);
      conductorOf.set(manager, conductor);
      return manager;
    },
    activate: (manager) => {
      manager.activate();
      const conductor = conductorOf.get(manager);
      if (!conductor) return;
      stopChatsBrain?.();
      stopChatsBrain = startWhenBrain(whenBrain, [
        // Saved threads, the decision desk, and publishing each conductor for the views.
        () => manager.activateBrain(),
        // The views' input, run on this page's stores; registered once both run here.
        () =>
          viewLink.onCommand(
            CONDUCTOR_COMMAND_CHANNEL,
            createConductorCommandHandler({ conductor, chats: manager })
          ),
      ]);
    },
    dispose: (manager) => {
      // A real shutdown first, so held decisions go back to main's rules; then the brain work
      // is unregistered (its handover stop has nothing left to do).
      manager.dispose();
      stopChatsBrain?.();
      stopChatsBrain = undefined;
    },
  }),
];

/** Returns the app-scoped manager of the per-chat conductors. */
export function getChatConductorManager(): ChatConductorManager {
  return getAppStores().get(chatConductorManagerToken);
}

/** Returns the app-scoped ConductorStore. */
export function getConductorStore(): ConductorStore {
  return getAppStores().get(conductorStoreToken);
}
