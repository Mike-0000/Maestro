import { defineCommand } from '@core/primitives/commands/api';
import { keybinding } from '@core/primitives/keybindings/api';

export const nextWaitingAgentCommand = defineCommand({
  id: 'agents.nextAttention',
  title: 'Jump to Next Agent Needing You',
  description: 'Open the agent that has waited longest for input, permission, or review',
  category: 'Agents',
  icon: 'bell-ring',
  // The settings key predates this command, so a rebinding made for the old one carries over.
  keybinding: keybinding.settings('canvasNextAttention', 'Mod+Shift+J'),
});

export const AGENT_ROSTER_COMMAND_DEFS = [nextWaitingAgentCommand] as const;
