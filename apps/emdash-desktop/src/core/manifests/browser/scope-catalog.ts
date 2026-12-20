import { AGENT_ROSTER_COMMAND_DEFS } from '@core/features/agent-roster/contributions/commands';
import { CODEX_ACCOUNTS_COMMAND_DEFS } from '@core/features/claude-accounts/contributions/codex-commands';
import { CLAUDE_ACCOUNTS_COMMAND_DEFS } from '@core/features/claude-accounts/contributions/commands';
import { OMP_ACCOUNTS_COMMAND_DEFS } from '@core/features/claude-accounts/contributions/omp-commands';
import { DEV_PERF_COMMAND_DEFS } from '@core/features/dev-perf/contributions/commands';
import { fileTreeScope } from '@core/features/editor/contributions/scopes';
import { settingsScope } from '@core/features/settings/contributions/scopes';
import { taskListScope, taskViewScope } from '@core/features/tasks/contributions/scopes';
import { VIEWERS_COMMAND_DEFS } from '@core/features/viewers/contributions/commands';
import { VOICE_COMMAND_DEFS } from '@core/features/voice/contributions/commands';
import {
  defineWindowScope,
  editorScope,
  modalScope,
  paneScope,
  terminalInputScope,
  terminalSearchScope,
} from '@core/features/workbench/contributions/scopes';
import { COMMAND_CATALOG } from '../shared/command-catalog';

export const windowScope = defineWindowScope([
  ...DEV_PERF_COMMAND_DEFS,
  ...AGENT_ROSTER_COMMAND_DEFS,
  ...VOICE_COMMAND_DEFS,
  ...CLAUDE_ACCOUNTS_COMMAND_DEFS,
  ...CODEX_ACCOUNTS_COMMAND_DEFS,
  ...OMP_ACCOUNTS_COMMAND_DEFS,
  ...VIEWERS_COMMAND_DEFS,
]);

export const SCOPE_CATALOG = [
  windowScope,
  taskViewScope,
  fileTreeScope,
  modalScope,
  settingsScope,
  paneScope,
  editorScope,
  terminalInputScope,
  terminalSearchScope,
  taskListScope,
] as const;

const catalogCommands = new Set(COMMAND_CATALOG.defs);
for (const scope of SCOPE_CATALOG) {
  const unknownCommands = scope.commands.filter((command) => !catalogCommands.has(command));
  if (unknownCommands.length > 0) {
    throw new Error(
      `View scope ${scope.id} declares commands outside COMMAND_CATALOG: ${unknownCommands
        .map((command) => command.id)
        .join(', ')}`
    );
  }
}

export type ViewScopeId = (typeof SCOPE_CATALOG)[number]['id'];
