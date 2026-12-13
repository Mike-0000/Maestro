import { defineCommandPaletteItem } from '@core/primitives/palette/api';
import { showOmpUsageCommand, switchOmpAccountCommand } from './omp-commands';

export const OMP_ACCOUNTS_COMMAND_PALETTE_ITEMS = [
  defineCommandPaletteItem({
    command: showOmpUsageCommand,
    aliases: ['omp', 'oh my pi', 'chatgpt', 'openai', 'limits', 'quota', 'subscription', 'weekly'],
  }),
  defineCommandPaletteItem({
    command: switchOmpAccountCommand,
    aliases: ['omp', 'oh my pi', 'chatgpt', 'openai', 'subscription', 'default account', 'login'],
  }),
] as const;
