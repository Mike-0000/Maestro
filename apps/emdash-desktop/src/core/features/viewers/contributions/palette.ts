import { defineCommandPaletteItem } from '@core/primitives/palette/api';
import { claimConductorCommand, releaseConductorCommand } from './commands';

export const VIEWERS_COMMAND_PALETTE_ITEMS = [
  defineCommandPaletteItem({
    command: claimConductorCommand,
    aliases: ['brain', 'talk line', 'take over conductor', 'use conductor here'],
  }),
  defineCommandPaletteItem({
    command: releaseConductorCommand,
    aliases: ['brain', 'release conductor', 'hand back conductor'],
  }),
] as const;
