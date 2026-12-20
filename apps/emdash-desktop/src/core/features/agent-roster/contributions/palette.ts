import { defineCommandPaletteItem } from '@core/primitives/palette/api';
import { nextWaitingAgentCommand } from './commands';

export const AGENT_ROSTER_COMMAND_PALETTE_ITEMS = [
  defineCommandPaletteItem({
    command: nextWaitingAgentCommand,
    aliases: ['attention', 'waiting', 'permission', 'next agent'],
  }),
] as const;
