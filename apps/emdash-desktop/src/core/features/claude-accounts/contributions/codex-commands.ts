import { z } from 'zod';
import { defineCommand } from '@core/primitives/commands/api';

export const showCodexUsageCommand = defineCommand({
  id: 'codexAccounts.showUsage',
  title: 'Show ChatGPT Usage',
  description: 'See how much of each ChatGPT account is used',
  category: 'Codex',
  icon: 'gauge',
});

export const switchCodexAccountCommand = defineCommand({
  id: 'codexAccounts.switchDefault',
  title: 'Switch ChatGPT Account',
  description: 'Use the next ChatGPT account for new Codex agents',
  category: 'Codex',
  icon: 'arrow-left-right',
  // Without input the default moves to the next signed-in account.
  input: z.object({ accountId: z.string().optional() }).optional(),
});

export const CODEX_ACCOUNTS_COMMAND_DEFS = [
  showCodexUsageCommand,
  switchCodexAccountCommand,
] as const;
