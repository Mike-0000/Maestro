import { AGENT_ROSTER_COMMAND_PALETTE_ITEMS } from '@core/features/agent-roster/contributions/palette';
import { CODEX_ACCOUNTS_COMMAND_PALETTE_ITEMS } from '@core/features/claude-accounts/contributions/codex-palette';
import { OMP_ACCOUNTS_COMMAND_PALETTE_ITEMS } from '@core/features/claude-accounts/contributions/omp-palette';
import { CLAUDE_ACCOUNTS_COMMAND_PALETTE_ITEMS } from '@core/features/claude-accounts/contributions/palette';
import { DEV_PERF_COMMAND_PALETTE_ITEMS } from '@core/features/dev-perf/contributions/palette';
import { TASK_COMMAND_PALETTE_ITEMS } from '@core/features/tasks/contributions/palette';
import { VIEWERS_COMMAND_PALETTE_ITEMS } from '@core/features/viewers/contributions/palette';
import { VOICE_COMMAND_PALETTE_ITEMS } from '@core/features/voice/contributions/palette';
import { WORKBENCH_COMMAND_PALETTE_ITEMS } from '@core/features/workbench/contributions/palette';
import { defineCommandPaletteCatalog } from '@core/primitives/palette/api';
import { COMMAND_CATALOG } from './command-catalog';

export const COMMAND_PALETTE_CATALOG = defineCommandPaletteCatalog(COMMAND_CATALOG, [
  ...WORKBENCH_COMMAND_PALETTE_ITEMS,
  ...TASK_COMMAND_PALETTE_ITEMS,
  ...AGENT_ROSTER_COMMAND_PALETTE_ITEMS,
  ...VOICE_COMMAND_PALETTE_ITEMS,
  ...CLAUDE_ACCOUNTS_COMMAND_PALETTE_ITEMS,
  ...CODEX_ACCOUNTS_COMMAND_PALETTE_ITEMS,
  ...OMP_ACCOUNTS_COMMAND_PALETTE_ITEMS,
  ...VIEWERS_COMMAND_PALETTE_ITEMS,
  ...DEV_PERF_COMMAND_PALETTE_ITEMS,
] as const);

export type CommandPaletteCommandId =
  (typeof COMMAND_PALETTE_CATALOG.items)[number]['command']['id'];
