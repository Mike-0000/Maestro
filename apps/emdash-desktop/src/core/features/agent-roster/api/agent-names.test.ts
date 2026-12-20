import { describe, expect, it } from 'vitest';
import { AGENT_WINDOW_NAMES } from '@core/features/conversations/api/agent-window-names';
import {
  assignSpokenName,
  duplicateSpokenNames,
  isLegacySpokenName,
  numberWord,
  recentlyRetiredNames,
  RETIRED_NAME_TTL_MS,
  retireSpokenNames,
  spokenNameKey,
} from './agent-names';
import { spokenProviderLabel } from './provider-names';

describe('spoken names', () => {
  it('assigns the first free roster name across the roster', () => {
    expect(assignSpokenName(undefined, [])).toBe('Atlas');
    expect(assignSpokenName(undefined, ['Atlas', 'Auth'])).toBe('Bravo');
    expect(assignSpokenName(undefined, ['Bravo'])).toBe('Atlas');
    expect(assignSpokenName(undefined, ['atlas', 'Claude 1'])).toBe('Bravo');
  });

  it('keeps the conversation title when it is a free roster name', () => {
    expect(assignSpokenName('Cedar', ['Atlas'])).toBe('Cedar');
    expect(assignSpokenName('cedar', [])).toBe('Cedar');
  });

  it('falls back to a free roster name when the title is taken or not a roster name', () => {
    // Every task's first window is titled "Atlas"; the roster still needs distinct names.
    expect(assignSpokenName('Atlas', ['Atlas'])).toBe('Bravo');
    expect(assignSpokenName('Claude (1)', [])).toBe('Atlas');
    expect(assignSpokenName('Fix login flow', ['Atlas'])).toBe('Bravo');
  });

  it('gives a word no agent uses before any numbered name', () => {
    // Atlas 3 and Kilo 3 are the only agents left: the next one is not "Atlas", and not "Lima 3".
    expect(assignSpokenName(undefined, ['Atlas 3', 'Kilo 3'])).toBe('Bravo');
    expect(assignSpokenName(undefined, ['Atlas 3', 'Bravo', 'Cedar 2'])).toBe('Delta');
    // The task view titled it "Atlas"; an Atlas 3 exists, so the roster picks another word.
    expect(assignSpokenName('Atlas', ['Atlas 3'])).toBe('Bravo');
    expect(assignSpokenName('Cedar', ['Atlas 3'])).toBe('Cedar');
  });

  it('numbers names only once every word is in use', () => {
    const all = AGENT_WINDOW_NAMES.map((name) => name);
    expect(assignSpokenName(undefined, all)).toBe('Atlas 2');
    expect(assignSpokenName('Vesper 2', all)).toBe('Vesper 2');
    expect(assignSpokenName(undefined, [...all, 'Atlas 2'])).toBe('Bravo 2');
    // "Atlas" is free again while Atlas 2 lives on: the lowest free name.
    expect(assignSpokenName(undefined, [...all.slice(1), 'Atlas 2'])).toBe('Atlas');
  });

  it('keeps recently retired names from newcomers while other words are free', () => {
    expect(assignSpokenName(undefined, [], ['Atlas'])).toBe('Bravo');
    // The task view titled a new chat after an agent that just closed: the roster avoids it.
    expect(assignSpokenName('Tango', ['Atlas'], ['Tango'])).toBe('Bravo');
    // A retired numbered name keeps its word clear too.
    expect(assignSpokenName(undefined, [], ['Atlas 2'])).toBe('Bravo');
  });

  it('reuses retired names, oldest first, once every other word is in use', () => {
    const others = AGENT_WINDOW_NAMES.filter((name) => name !== 'Tango' && name !== 'Umber');
    expect(assignSpokenName(undefined, others, ['Umber', 'Tango'])).toBe('Umber');
    expect(assignSpokenName(undefined, [...others, 'Umber'], ['Umber', 'Tango'])).toBe('Tango');
    // Every word in use: numbers skip a retired numbered name.
    expect(assignSpokenName(undefined, AGENT_WINDOW_NAMES, ['Atlas 2'])).toBe('Bravo 2');
  });

  it('tracks retired names for twelve hours', () => {
    const hour = 60 * 60_000;
    let retired = retireSpokenNames(undefined, [{ conversationId: 'c1', name: 'Tango' }], 0);
    retired = retireSpokenNames(retired, [{ conversationId: 'c2', name: 'Umber' }], hour);
    expect(recentlyRetiredNames(retired, 2 * hour)).toEqual(['Tango', 'Umber']);
    // An agent back from the archive may take its own name back.
    expect(recentlyRetiredNames(retired, 2 * hour, 'c1')).toEqual(['Umber']);
    // Tango expires first; pruning drops it on the next write.
    expect(recentlyRetiredNames(retired, RETIRED_NAME_TTL_MS)).toEqual(['Umber']);
    expect(Object.keys(retireSpokenNames(retired, [], RETIRED_NAME_TTL_MS))).toEqual(['Umber']);
    expect(assignSpokenName(undefined, [], recentlyRetiredNames(retired, 13 * hour))).toBe('Atlas');
    // Retiring a name again restarts its clock under the latest holder.
    retired = retireSpokenNames(retired, [{ conversationId: 'c3', name: 'tango' }], 3 * hour);
    expect(retired).toEqual({
      Umber: { at: hour, conversationId: 'c2' },
      tango: { at: 3 * hour, conversationId: 'c3' },
    });
  });

  it('compares names without case, spacing, or punctuation, in any script', () => {
    expect(spokenNameKey('  Atlas-2 ')).toBe(spokenNameKey('atlas 2'));
    expect(spokenNameKey('Back End')).not.toBe(spokenNameKey('Backend'));
    expect(spokenNameKey('Привет')).toBe('привет');
    expect(spokenNameKey('!!')).toBe('');
  });

  it('makes all but one holder of a shared name give it up', () => {
    const holders = [
      { id: 'old', name: 'Bravo', createdAt: '2026-10-01T10:00:00.000Z', settled: false },
      { id: 'new', name: 'bravo', createdAt: '2026-10-09T10:00:00.000Z', settled: false },
      { id: 'other', name: 'Cedar', createdAt: '2026-10-02T10:00:00.000Z', settled: false },
    ];
    // Two that arrive together: the newer task keeps the name.
    expect(duplicateSpokenNames(holders)).toEqual(['old']);
    // An agent still being created has no date yet and is the newest.
    expect(
      duplicateSpokenNames([
        ...holders,
        { id: 'starting', name: 'Bravo', createdAt: null, settled: false },
      ])
    ).toEqual(['old', 'new']);
    expect(duplicateSpokenNames(holders.slice(1))).toEqual([]);
  });

  it('lets the agent already on the roster keep a name another arrives with', () => {
    // Bravo was archived, its name went to a new agent, and now it is back.
    expect(
      duplicateSpokenNames([
        { id: 'back', name: 'Bravo', createdAt: '2026-10-09T10:00:00.000Z', settled: false },
        { id: 'here', name: 'Bravo', createdAt: '2026-10-01T10:00:00.000Z', settled: true },
      ])
    ).toEqual(['back']);
  });

  it('recognises names generated before roster names', () => {
    expect(isLegacySpokenName('Claude 1', 'Claude')).toBe(true);
    expect(isLegacySpokenName('codex 12', 'Codex')).toBe(true);
    expect(isLegacySpokenName('Claude 1', 'Codex')).toBe(false);
    expect(isLegacySpokenName('Claude', 'Claude')).toBe(false);
    expect(isLegacySpokenName('Reviewer', 'Claude')).toBe(false);
    expect(isLegacySpokenName('Kilo 2', 'Kilo')).toBe(false);
  });

  it('uses short provider labels', () => {
    expect(spokenProviderLabel('claude')).toBe('Claude');
    expect(spokenProviderLabel('opencode')).toBe('OpenCode');
    expect(spokenProviderLabel('some-new_agent')).toBe('Some new agent');
  });

  it('says small numbers as words', () => {
    expect(numberWord(3)).toBe('three');
    expect(numberWord(12)).toBe('twelve');
    expect(numberWord(13)).toBe('13');
  });
});
