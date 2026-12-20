import type { AgentStatus, NotificationType } from '@core/primitives/agents/api/agent-events';

/**
 * Pure decisions behind voice agent commands: when typing into an agent would answer its
 * permission prompt, and how a list of names is read out.
 */
export type WindowAgent = {
  readonly conversationId: string;
  readonly type: 'pty' | 'acp';
  readonly status: AgentStatus;
  readonly notificationType: NotificationType | null;
  readonly sessionActive: boolean;
};

/**
 * True when text sent to this agent would land on a permission prompt. Terminal agents read
 * digits and Enter as menu choices there, so a stray message could approve the request.
 */
export function atPermissionPrompt(agent: WindowAgent): boolean {
  return (
    agent.type === 'pty' &&
    agent.status === 'awaiting-input' &&
    agent.notificationType === 'permission_prompt'
  );
}

/** "Atlas", "Atlas and Bravo", "Atlas, Bravo, and 2 more". */
export function listNames(names: readonly string[], max = 3): string {
  if (names.length <= 2) return names.join(' and ');
  if (names.length <= max) return `${names.slice(0, -1).join(', ')}, and ${names.at(-1) ?? ''}`;
  return `${names.slice(0, max - 1).join(', ')}, and ${names.length - (max - 1)} more`;
}
