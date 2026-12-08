import { defineCommand } from '@core/primitives/commands/api';

export const claimConductorCommand = defineCommand({
  id: 'viewers.claimConductor',
  title: 'Run the conductor on this device',
  description: 'Make this window the one that runs the conductor and its talk line',
  category: 'Conductor',
  icon: 'mic',
});

export const releaseConductorCommand = defineCommand({
  id: 'viewers.releaseConductor',
  title: 'Give the conductor back',
  description: 'Let the conductor run where it normally does',
  category: 'Conductor',
  icon: 'undo-2',
});

export const VIEWERS_COMMAND_DEFS = [claimConductorCommand, releaseConductorCommand] as const;
