import { defineCommandPaletteItem } from '@core/primitives/palette/api';
import { showCodexUsageCommand, switchCodexAccountCommand } from './codex-commands';

export const CODEX_ACCOUNTS_COMMAND_PALETTE_ITEMS = [
  defineCommandPaletteItem({
    command: showCodexUsageCommand,
    aliases: ['codex', 'openai', 'limits', 'quota', 'subscription', 'weekly'],
  }),
  defineCommandPaletteItem({
    command: switchCodexAccountCommand,
    aliases: ['codex', 'openai', 'subscription', 'default account', 'login'],
  }),
] as const;
