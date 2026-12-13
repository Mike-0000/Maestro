import { z } from 'zod';
import { defineCommand } from '@core/primitives/commands/api';

export const showOmpUsageCommand = defineCommand({
  id: 'ompAccounts.showUsage',
  title: 'Show Oh My Pi Usage',
  description: "See how much of each of Oh My Pi's ChatGPT accounts is used",
  category: 'Oh My Pi',
  icon: 'gauge',
});

export const switchOmpAccountCommand = defineCommand({
  id: 'ompAccounts.switchDefault',
  title: 'Switch Oh My Pi Account',
  description: 'Prefer the next ChatGPT account for new Oh My Pi agents',
  category: 'Oh My Pi',
  icon: 'arrow-left-right',
  // Without input the default moves to the next signed-in account.
  input: z.object({ accountId: z.string().optional() }).optional(),
});

export const OMP_ACCOUNTS_COMMAND_DEFS = [showOmpUsageCommand, switchOmpAccountCommand] as const;
