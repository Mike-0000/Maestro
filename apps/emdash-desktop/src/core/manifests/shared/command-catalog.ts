import { AGENT_ROSTER_COMMAND_DEFS } from '@core/features/agent-roster/contributions/commands';
import { CODEX_ACCOUNTS_COMMAND_DEFS } from '@core/features/claude-accounts/contributions/codex-commands';
import { CLAUDE_ACCOUNTS_COMMAND_DEFS } from '@core/features/claude-accounts/contributions/commands';
import { OMP_ACCOUNTS_COMMAND_DEFS } from '@core/features/claude-accounts/contributions/omp-commands';
import { DEV_PERF_COMMAND_DEFS } from '@core/features/dev-perf/contributions/commands';
import { EDITOR_FILE_TREE_COMMAND_DEFS } from '@core/features/editor/contributions/commands';
import { SETTINGS_COMMAND_DEFS } from '@core/features/settings/contributions/commands';
import {
  TASK_COMMAND_DEFS,
  TASK_LIST_COMMAND_DEFS,
} from '@core/features/tasks/contributions/commands';
import { VIEWERS_COMMAND_DEFS } from '@core/features/viewers/contributions/commands';
import { VOICE_COMMAND_DEFS } from '@core/features/voice/contributions/commands';
import { WORKBENCH_COMMAND_DEFS } from '@core/features/workbench/contributions/commands';
import { defineCommandCatalog } from '@core/primitives/commands/api';

export const COMMAND_CATALOG = defineCommandCatalog([
  ...DEV_PERF_COMMAND_DEFS,
  ...SETTINGS_COMMAND_DEFS,
  ...EDITOR_FILE_TREE_COMMAND_DEFS,
  ...WORKBENCH_COMMAND_DEFS,
  ...TASK_COMMAND_DEFS,
  ...TASK_LIST_COMMAND_DEFS,
  ...AGENT_ROSTER_COMMAND_DEFS,
  ...VOICE_COMMAND_DEFS,
  ...CLAUDE_ACCOUNTS_COMMAND_DEFS,
  ...CODEX_ACCOUNTS_COMMAND_DEFS,
  ...OMP_ACCOUNTS_COMMAND_DEFS,
  ...VIEWERS_COMMAND_DEFS,
] as const);

export type CommandId = (typeof COMMAND_CATALOG.defs)[number]['id'];
