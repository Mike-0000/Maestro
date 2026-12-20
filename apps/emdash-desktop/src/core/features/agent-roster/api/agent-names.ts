/**
 * Spoken names for agents: short, speakable names the developer addresses agents by, how names
 * are handed out, kept from newcomers after an agent leaves, and told apart.
 *
 * Everything here is pure so the naming rules can be tested on their own.
 */

import {
  AGENT_WINDOW_NAMES,
  agentWindowName,
  parseAgentWindowNameSlot,
} from '@core/features/conversations/api/agent-window-names';

const NUMBER_WORDS = [
  'zero',
  'one',
  'two',
  'three',
  'four',
  'five',
  'six',
  'seven',
  'eight',
  'nine',
  'ten',
  'eleven',
  'twelve',
];

export function numberWord(n: number): string {
  return NUMBER_WORDS[n] ?? String(n);
}

/**
 * Assigns a short, speakable name from the fixed agent window roster ("Atlas", "Bravo", ...) that
 * none of `taken` (the names of the agents that exist now) holds. A word no agent uses comes
 * first, so two agents differ only by a number ("Atlas", "Atlas 2") once all 26 words are in
 * use, never before: those are the names speech-to-text mixes up. `preferred` (usually the
 * conversation title) wins when it is such a name, so the roster and the task view agree.
 *
 * `avoid` lists names to hand out only when nothing else is free, in the order they may be
 * reused: the names of agents that left recently, oldest first, so a request or a spoken command
 * meant for an agent that just closed never reaches a newcomer under its name. A word only
 * avoided names use comes before a number.
 */
export function assignSpokenName(
  preferred: string | undefined,
  taken: Iterable<string>,
  avoid: readonly string[] = []
): string {
  const used = new Set<number>();
  for (const name of taken) {
    const slot = parseAgentWindowNameSlot(name);
    if (slot !== null) used.add(slot);
  }
  const words = AGENT_WINDOW_NAMES.length;
  const usedWords = new Set([...used].map((slot) => slot % words));
  const avoidSlots = avoid.flatMap((name) => {
    const slot = parseAgentWindowNameSlot(name);
    return slot === null ? [] : [slot];
  });
  const avoidWords = new Set(avoidSlots.map((slot) => slot % words));
  const preferredSlot = preferred ? parseAgentWindowNameSlot(preferred) : null;
  const preferredFree = preferredSlot !== null && !used.has(preferredSlot);
  if (
    preferredFree &&
    !usedWords.has(preferredSlot % words) &&
    !avoidWords.has(preferredSlot % words)
  ) {
    return agentWindowName(preferredSlot);
  }
  for (let word = 0; word < words; word++) {
    if (!usedWords.has(word) && !avoidWords.has(word)) return agentWindowName(word);
  }
  for (const slot of avoidSlots) {
    if (!usedWords.has(slot % words)) return agentWindowName(slot % words);
  }
  if (preferredFree) return agentWindowName(preferredSlot);
  const avoided = new Set(avoidSlots);
  let slot = 0;
  while (used.has(slot) || avoided.has(slot)) slot++;
  return agentWindowName(slot);
}

/** How long the name of an agent that left is kept from newcomers. */
export const RETIRED_NAME_TTL_MS = 12 * 60 * 60_000;

/** Names of agents that left, keyed by the name: when, and which conversation held it. */
export type RetiredSpokenNames = Record<string, { at: number; conversationId: string }>;

/**
 * Records that `retiring` agents gave up their names at `now`, and drops records older than
 * `RETIRED_NAME_TTL_MS`. One record per name, in any case or spacing: the latest.
 */
export function retireSpokenNames(
  retired: RetiredSpokenNames | undefined,
  retiring: readonly { conversationId: string; name: string }[],
  now: number
): RetiredSpokenNames {
  const next: RetiredSpokenNames = {};
  const leaving = new Set(retiring.map(({ name }) => spokenNameKey(name)));
  for (const [name, record] of Object.entries(retired ?? {})) {
    if (now - record.at >= RETIRED_NAME_TTL_MS || record.at > now + RETIRED_NAME_TTL_MS) continue;
    if (leaving.has(spokenNameKey(name))) continue;
    next[name] = record;
  }
  for (const { conversationId, name } of retiring) {
    if (spokenNameKey(name)) next[name] = { at: now, conversationId };
  }
  return next;
}

/**
 * Names given up less than `RETIRED_NAME_TTL_MS` ago, oldest first, for `assignSpokenName`'s
 * `avoid`. `except` is an agent back from the archive: its own former name is not avoided.
 */
export function recentlyRetiredNames(
  retired: RetiredSpokenNames | undefined,
  now: number,
  except?: string
): string[] {
  return Object.entries(retired ?? {})
    .filter(
      ([, record]) =>
        record.conversationId !== except &&
        now - record.at < RETIRED_NAME_TTL_MS &&
        record.at <= now + RETIRED_NAME_TTL_MS
    )
    .sort(([, a], [, b]) => a.at - b.at)
    .map(([name]) => name);
}

/**
 * A spoken name reduced to what tells two names apart: letters and digits of any script, in any
 * case or spacing.
 */
export function spokenNameKey(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

export type SpokenNameHolder = {
  id: string;
  name: string;
  /** When the agent's task was created; null while it is being created. */
  createdAt: string | null;
  /** Already on the roster under this name before now, as opposed to just arriving with it. */
  settled: boolean;
};

/**
 * The agents that must give up a spoken name because another agent holds the same one. An agent
 * already on the roster keeps it over one arriving with it (an agent back from the archive whose
 * name was handed on meanwhile); between two of a kind the newer task keeps it, and one still
 * being created counts as newest.
 */
export function duplicateSpokenNames(holders: readonly SpokenNameHolder[]): string[] {
  const keepers = new Map<string, SpokenNameHolder>();
  const rank = (holder: SpokenNameHolder) => `${holder.settled ? 1 : 0}${holder.createdAt ?? '￿'}`;
  for (const holder of holders) {
    const key = spokenNameKey(holder.name);
    const keeper = keepers.get(key);
    if (!keeper || rank(holder) > rank(keeper)) keepers.set(key, holder);
  }
  return holders
    .filter((holder) => keepers.get(spokenNameKey(holder.name))?.id !== holder.id)
    .map((holder) => holder.id);
}

/**
 * True for names generated before roster names ("Claude 2" for a Claude agent). These
 * are replaced with roster names; names the user typed are kept.
 */
export function isLegacySpokenName(name: string, providerLabel: string): boolean {
  // "Kilo 2" is both a roster name and Kilo Code's legacy name; the roster reading wins.
  if (parseAgentWindowNameSlot(name) !== null) return false;
  const prefix = `${providerLabel.trim().toLowerCase()} `;
  const lower = name.trim().toLowerCase();
  return lower.startsWith(prefix) && /^[1-9]\d*$/.test(lower.slice(prefix.length));
}
