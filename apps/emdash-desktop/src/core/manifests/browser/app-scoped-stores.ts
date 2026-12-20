import { agentRosterAppStoreContributions } from '@core/features/agent-roster/contributions/browser/app-stores';
import { browserAppStoreContributions } from '@core/features/browser/contributions/browser/app-stores';
import { claudeAccountsAppStoreContributions } from '@core/features/claude-accounts/contributions/browser/app-stores';
import { codexAccountsAppStoreContributions } from '@core/features/claude-accounts/contributions/browser/codex-app-stores';
import { ompAccountsAppStoreContributions } from '@core/features/claude-accounts/contributions/browser/omp-app-stores';
import { conductorAppStoreContributions } from '@core/features/conductor/contributions/browser/app-stores';
import { editorAppStoreContributions } from '@core/features/editor/contributions/browser/app-stores';
import { machinesAppStoreContributions } from '@core/features/machines/contributions/app-stores';
import { markdownViewerAppStoreContributions } from '@core/features/markdown-viewer/contributions/browser/app-stores';
import { mediaGenAppStoreContributions } from '@core/features/media-gen/contributions/browser/app-stores';
import { createProjectsAppStoreContributions } from '@core/features/projects/contributions/app-stores';
import { sourceControlAppStoreContributions } from '@core/features/source-control/contributions/browser/app-stores';
import { talkAppStoreContributions } from '@core/features/talk/contributions/browser/app-stores';
import { taskAppStoreContributions } from '@core/features/tasks/contributions/app-stores';
import { updateAppStoreContributions } from '@core/features/updates/contributions/app-stores';
import { createViewersAppStoreContributions } from '@core/features/viewers/contributions/browser/app-stores';
import { voiceAppStoreContributions } from '@core/features/voice/contributions/browser/app-stores';
import { workbenchAppStoreContributions } from '@core/features/workbench/contributions/browser/app-stores';
import { navigationAppStoreContributions } from '@core/primitives/navigation/browser/app-stores';
import type { AppScopedStoreContribution } from '@core/primitives/scoped-stores/browser';
import { setNotificationSoundGate } from '@core/services/notifications/browser/delivery-listener';
import { projectStoreContributions } from './project-scoped-stores';

// Order matters: the viewer session is first, so it says hello and follows the brain lease before
// any brain-only store registers with `whenBrain`. Tasks and the workbench resolve the Projects
// store at create time, so Projects must come before them. Navigation is registered before the feature slices so their stores can reach it
// as soon as they are created.
export const appStoreContributions: readonly AppScopedStoreContribution[] = [
  ...createViewersAppStoreContributions({ setNotificationSoundGate }),
  ...navigationAppStoreContributions,
  ...createProjectsAppStoreContributions(projectStoreContributions),
  ...sourceControlAppStoreContributions,
  ...taskAppStoreContributions,
  ...machinesAppStoreContributions,
  ...workbenchAppStoreContributions,
  // The roster resolves the Projects store at create time.
  ...agentRosterAppStoreContributions,
  ...browserAppStoreContributions,
  ...markdownViewerAppStoreContributions,
  // Both bridges reach navigation, the agent roster and the conductor's messenger lazily, per event.
  ...mediaGenAppStoreContributions,
  ...editorAppStoreContributions,
  ...voiceAppStoreContributions,
  ...conductorAppStoreContributions,
  // The talk line resolves the voice and conductor stores at create time.
  ...talkAppStoreContributions,
  ...updateAppStoreContributions,
  ...claudeAccountsAppStoreContributions,
  ...codexAccountsAppStoreContributions,
  ...ompAccountsAppStoreContributions,
];
