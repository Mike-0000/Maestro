import type { AgentProviderId } from '@emdash/plugins/agents/types';
import {
  AGENT_WINDOW_NAMES,
  agentWindowName,
  parseAgentWindowNameSlot,
} from '@core/features/conversations/api/agent-window-names';

type ConversationTitleInput = {
  title: string;
};

function capitalizeProviderId(providerId: AgentProviderId): string {
  return `${providerId.charAt(0).toUpperCase()}${providerId.slice(1)}`;
}

// Titles created before named windows used "<provider> (<n>)"; keep rendering them as before.
function parseLegacyTitleIndex(title: string, providerId: AgentProviderId): number | null {
  const match = title.match(new RegExp(`^${providerId} \\(([1-9]\\d*)\\)$`, 'i'));
  if (!match) return null;

  const rawIndex = match[1];
  const index = Number(rawIndex);
  if (!Number.isInteger(index) || index < 1) return null;
  if (String(index) !== rawIndex) return null;
  return index;
}

export function formatConversationTitleForDisplay(
  providerId: AgentProviderId,
  title: string
): string {
  const index = parseLegacyTitleIndex(title, providerId);
  if (index === null) return title;
  return `${capitalizeProviderId(providerId)} (${index})`;
}

/**
 * Picks the name for a new agent window: the first roster slot not already used by another
 * conversation in the same task, across all providers.
 *
 * `avoid` lists names to take only when every other roster word is used in the task, in the
 * order they may be reused (see `defaultTitleAvoidance`): a name an agent gave up minutes ago
 * would let requests and spoken commands meant for it reach the new window.
 */
export function nextDefaultConversationTitle(
  conversations: ConversationTitleInput[],
  avoid: readonly string[] = []
): string {
  const used = new Set<number>();

  for (const conversation of conversations) {
    const slot = parseAgentWindowNameSlot(conversation.title);
    if (slot !== null) used.add(slot);
  }
  const avoidSlots = avoid.flatMap((name) => {
    const slot = parseAgentWindowNameSlot(name);
    return slot === null ? [] : [slot];
  });
  const avoided = new Set(avoidSlots);
  const words = AGENT_WINDOW_NAMES.length;

  for (let slot = 0; slot < words; slot++) {
    if (!used.has(slot) && !avoided.has(slot)) return agentWindowName(slot);
  }
  for (const slot of avoidSlots) {
    if (slot < words && !used.has(slot)) return agentWindowName(slot);
  }

  let next = 0;
  while (used.has(next) || avoided.has(next)) next += 1;

  return agentWindowName(next);
}

let avoidanceSource: (() => readonly string[]) | null = null;

/**
 * Lets the agent roster, which knows every agent's spoken name, say which names new default
 * titles should avoid. Returns the function that removes the source again.
 */
export function setDefaultTitleAvoidance(source: () => readonly string[]): () => void {
  avoidanceSource = source;
  return () => {
    if (avoidanceSource === source) avoidanceSource = null;
  };
}

/** The `avoid` argument for `nextDefaultConversationTitle`: empty until the agent roster is up. */
export function defaultTitleAvoidance(): readonly string[] {
  try {
    return avoidanceSource?.() ?? [];
  } catch {
    return [];
  }
}
