import { addonsSettingsPage } from '@core/features/agent-addons/contributions/settings-page';
import { codexAccountsSettingsPage } from '@core/features/claude-accounts/contributions/codex-settings-page';
import { ompAccountsSettingsPage } from '@core/features/claude-accounts/contributions/omp-settings-page';
import { claudeAccountsSettingsPage } from '@core/features/claude-accounts/contributions/settings-page';
import { chorusSettingsPage } from '@core/features/conductor/contributions/settings-page';
import { promptsSettingsPage } from '@core/features/library/contributions/settings-page';
import {
  conversationsSettingsPage,
  localWorkspacesSettingsPage,
  machinesConnectionsPage,
  systemSettingsPage,
} from '@core/features/machines/contributions/settings-page';
import { mcpSettingsPage } from '@core/features/mcp/contributions/settings-page';
import { mediaSettingsPage } from '@core/features/media-gen/contributions/settings-page';
import { remoteAccessSettingsPage } from '@core/features/remote-access/contributions/settings-page';
import {
  agentsSettingsPage,
  browserSettingsPage,
  generalSettingsPage,
  integrationsSettingsPage,
  interfaceSettingsPage,
  repositorySettingsPage,
} from '@core/features/settings/contributions/settings-pages';
import type { SettingsPageTab } from '@core/features/settings/contributions/views';
import { skillsSettingsPage } from '@core/features/skills/contributions/settings-page';
import type { SettingsPageContribution } from '@core/primitives/settings/api/page-contribution';

export const settingsPageContributions = [
  generalSettingsPage,
  chorusSettingsPage,
  mediaSettingsPage,
  integrationsSettingsPage,
  interfaceSettingsPage,
  browserSettingsPage,
  repositorySettingsPage,
  promptsSettingsPage,
  systemSettingsPage,
  localWorkspacesSettingsPage,
  conversationsSettingsPage,
  agentsSettingsPage,
  claudeAccountsSettingsPage,
  codexAccountsSettingsPage,
  ompAccountsSettingsPage,
  mcpSettingsPage,
  skillsSettingsPage,
  addonsSettingsPage,
  machinesConnectionsPage,
  remoteAccessSettingsPage,
] as const satisfies readonly SettingsPageContribution<Exclude<SettingsPageTab, 'docs'>>[];
