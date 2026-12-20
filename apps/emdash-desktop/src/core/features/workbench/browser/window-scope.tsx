import { toast } from '@emdash/ui/react/primitives';
import { useLayoutEffect, type ReactNode } from 'react';
import { openNextWaitingAgent } from '@core/features/agent-roster/api/browser/open-next-waiting-agent';
import {
  canSwitchCodexAccount,
  showCodexUsage,
  switchCodexAccount,
} from '@core/features/claude-accounts/contributions/browser/codex-command-actions';
import {
  canSwitchClaudeAccount,
  showClaudeUsage,
  switchClaudeAccount,
} from '@core/features/claude-accounts/contributions/browser/command-actions';
import {
  canSwitchOmpAccount,
  showOmpUsage,
  switchOmpAccount,
} from '@core/features/claude-accounts/contributions/browser/omp-command-actions';
import { captureDevPerfTrace } from '@core/features/dev-perf/api/browser/capture-trace';
import { projectViewDef } from '@core/features/projects/contributions/views';
import { toggleAppTheme } from '@core/features/settings/api/browser/theme-toggle';
import {
  getRegisteredTaskData,
  taskHostActionAvailability,
} from '@core/features/tasks/api/browser/task-state/task-selectors';
import { taskViewDef } from '@core/features/tasks/contributions/views';
import {
  brainRole,
  canClaimConductor,
  setConductorClaim,
} from '@core/features/viewers/api/browser/brain-role';
import { getVoiceStore } from '@core/features/voice/contributions/browser/app-stores';
import { applyHistoryEntry } from '@core/features/workbench/browser/nav-buttons';
import { useWorkspaceLayoutContext } from '@core/features/workbench/contributions/browser/layout-provider';
import { openModal } from '@core/manifests/browser/modal-api';
import { projectAvailabilityUi } from '@core/manifests/browser/project-availability-ui';
import { windowScope } from '@core/manifests/browser/scope-catalog';
import { confirmRegistry } from '@core/primitives/keybindings/browser';
import {
  useViewParams,
  useWorkspaceSlots,
} from '@core/primitives/navigation/browser/navigation-hooks';
import { getNavigationHistory } from '@core/primitives/navigation/browser/navigation-selectors';
import { toggleSettingsView } from '@core/primitives/navigation/browser/settings-toggle';
import { openInCommandRegistry } from '@core/primitives/open-in-apps/browser/open-in-command-registry';
import { disabled, enabled, hidden, type ViewScopeImpl } from '@core/primitives/view-scopes/api';
import { scopes } from '@core/primitives/view-scopes/browser';
import { useViewScope, ViewScopeInstanceProvider } from '@core/primitives/view-scopes/react';

export function WindowScope({ children }: { readonly children: ReactNode }) {
  const { currentView } = useWorkspaceSlots();
  const taskParams = useViewParams(taskViewDef);
  const projectParams = useViewParams(projectViewDef);
  const { toggleLeftSidebar, toggleZenMode } = useWorkspaceLayoutContext();

  const currentProjectId =
    currentView === 'task'
      ? taskParams?.projectId
      : currentView === 'project'
        ? projectParams?.projectId
        : undefined;
  const currentTaskId = currentView === 'task' ? taskParams?.taskId : undefined;

  const implementation = {
    'app.settings': () => ({
      execute: () => toggleSettingsView(),
    }),
    'app.newProject': () => ({
      execute: () => {
        void openModal('addProjectModal', { strategy: 'local', mode: 'pick' });
      },
    }),
    'app.newTask': () => ({
      availability: () => {
        if (!currentProjectId) return hidden;
        return taskHostActionAvailability(currentProjectId).kind === 'enabled'
          ? enabled
          : disabled(
              projectAvailabilityUi.getLiveActionDisabledReason(currentProjectId) ??
                projectAvailabilityUi.defaultLiveActionDisabledReason
            );
      },
      execute: (input) => {
        const projectId = input?.projectId ?? currentProjectId;
        if (projectId && taskHostActionAvailability(projectId).kind === 'enabled') {
          void openModal('taskModal', { projectId });
        }
      },
    }),
    'app.giveFeedback': () => ({
      execute: () => {
        void openModal('feedbackModal', {});
      },
    }),
    'app.toggleTheme': () => ({
      execute: () => {
        void toggleAppTheme().then((result) => {
          if (result.success) return;
          toast.error('Theme not changed', { description: result.error.message });
        });
      },
    }),
    'app.navigateBack': () => ({
      availability: () =>
        getNavigationHistory().canGoBack ? enabled : disabled('No previous location'),
      execute: () => getNavigationHistory().back(applyHistoryEntry),
    }),
    'app.navigateForward': () => ({
      availability: () =>
        getNavigationHistory().canGoForward ? enabled : disabled('No next location'),
      execute: () => getNavigationHistory().forward(applyHistoryEntry),
    }),
    'app.commandPalette': () => ({
      execute: () => {
        const workspaceId =
          currentProjectId && currentTaskId
            ? (getRegisteredTaskData(currentProjectId, currentTaskId)?.workspaceId ?? undefined)
            : undefined;
        void openModal('commandPaletteModal', {
          projectId: currentProjectId,
          taskId: currentTaskId,
          workspaceId,
        });
      },
    }),
    'app.openInEditor': () => ({
      availability: () => (openInCommandRegistry.get() ? enabled : hidden),
      execute: () => openInCommandRegistry.get()?.trigger(),
    }),
    'app.confirm': () => ({
      availability: () => (confirmRegistry.current?.isEnabled() ? enabled : hidden),
      execute: () => confirmRegistry.current?.trigger(),
    }),
    'workbench.toggleLeftSidebar': () => ({
      execute: () => toggleLeftSidebar(),
    }),
    'devPerf.processPanel': () => ({
      execute: () => {
        void openModal('devProcessPanelModal');
      },
    }),
    'devPerf.captureTrace': () => ({
      execute: () => {
        toast('Recording performance trace', { description: 'Capturing 10 seconds…' });
        void captureDevPerfTrace().then((outcome) =>
          outcome.ok
            ? toast.success('Trace captured', { description: outcome.path })
            : toast.error('Trace capture failed', { description: outcome.message })
        );
      },
    }),
    'agents.nextAttention': () => ({
      execute: () => {
        void openNextWaitingAgent().then((agent) => {
          if (!agent) toast('No agent is waiting for you');
        });
      },
    }),
    'claudeAccounts.showUsage': () => ({
      execute: () => showClaudeUsage(),
    }),
    'claudeAccounts.switchDefault': () => ({
      availability: () => (canSwitchClaudeAccount() ? enabled : hidden),
      execute: (input) => void switchClaudeAccount(input?.accountId),
    }),
    'codexAccounts.showUsage': () => ({
      execute: () => showCodexUsage(),
    }),
    'codexAccounts.switchDefault': () => ({
      availability: () => (canSwitchCodexAccount() ? enabled : hidden),
      execute: (input) => void switchCodexAccount(input?.accountId),
    }),
    'ompAccounts.showUsage': () => ({
      execute: () => showOmpUsage(),
    }),
    'ompAccounts.switchDefault': () => ({
      availability: () => (canSwitchOmpAccount() ? enabled : hidden),
      execute: (input) => void switchOmpAccount(input?.accountId),
    }),
    'viewers.claimConductor': () => ({
      availability: () => (canClaimConductor() ? enabled : hidden),
      execute: () => {
        void setConductorClaim(true).then(
          () => toast('The conductor will run on this device'),
          () => toast.error('Could not move the conductor here')
        );
      },
    }),
    'viewers.releaseConductor': () => ({
      availability: () => (brainRole.isClaimant ? enabled : hidden),
      execute: () => {
        void setConductorClaim(false).catch(() => toast.error('Could not give the conductor back'));
      },
    }),
    'voice.toggleListening': () => ({
      execute: () => void getVoiceStore().toggle(),
    }),
    'voice.toggleMute': () => ({
      execute: () => {
        const voice = getVoiceStore();
        voice.setMuted(!voice.muted);
      },
    }),
    // Zen is workspace-chrome data; the task sidebar hides while zen is
    // active as a derived condition (no task-chrome mutation).
    'workbench.zenMode': () => ({
      execute: () => toggleZenMode(),
    }),
  } satisfies ViewScopeImpl<typeof windowScope>;

  const { instance } = useViewScope(windowScope(), implementation);

  useLayoutEffect(() => {
    if (instance) scopes.activate(instance);
  }, [instance]);

  if (!instance) return null;
  return <ViewScopeInstanceProvider instance={instance}>{children}</ViewScopeInstanceProvider>;
}
