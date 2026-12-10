import { adjectives, nouns, verbs } from 'human-id';

let words: { adjectives: Set<string>; nouns: Set<string>; verbs: Set<string> } | null = null;

function lists() {
  words ??= {
    adjectives: new Set(adjectives.map((word) => word.toLowerCase())),
    nouns: new Set(nouns.map((word) => word.toLowerCase())),
    verbs: new Set(verbs.map((word) => word.toLowerCase())),
  };
  return words;
}

/**
 * Whether a task's name is the placeholder Maestro made up when nobody named the task: three
 * words from human-id's lists, adjective, noun and verb ("deep-ads-brush"), as `generateRandom`
 * writes them, with the "-2" a clash adds. A name someone wrote ("fix-login-bug") is not one.
 */
export function isGeneratedTaskName(name: string): boolean {
  const parts = name.trim().toLowerCase().split('-');
  if (parts.length === 4 && /^\d+$/.test(parts[3] ?? '')) parts.pop();
  if (parts.length !== 3) return false;
  const [adjective = '', noun = '', verb = ''] = parts;
  const { adjectives: a, nouns: n, verbs: v } = lists();
  return a.has(adjective) && n.has(noun) && v.has(verb);
}
