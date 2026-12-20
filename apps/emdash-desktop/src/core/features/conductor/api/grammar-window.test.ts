import { describe, expect, it } from 'vitest';
import { parseCommand, type GrammarCommand } from './grammar';
import type { RosterAgent } from './resolver';

const roster: RosterAgent[] = [
  { id: 'a', name: 'Atlas', providerLabel: 'Claude', taskName: 'auth-refactor' },
  { id: 'b', name: 'Bravo', providerLabel: 'Codex', taskName: 'api-tests' },
  { id: 'c', name: 'Cedar', providerLabel: 'Gemini', taskName: 'docs' },
];

function parse(utterance: string, focused: string | null = null): GrammarCommand | null {
  return parseCommand(utterance, roster, focused);
}

function agentOf(command: GrammarCommand | null): string | null | undefined {
  if (!command) return undefined;
  if ('agent' in command) return command.agent?.id ?? null;
  return undefined;
}

describe('agent commands', () => {
  it.each(['close Atlas', 'close', 'close all', 'reopen', 'hide bravo', 'bring Cedar back'])(
    '%s is no fast command: windows are not closed or reopened',
    (utterance) => {
      // Left to the model, which has no window tools either.
      expect(parse(utterance, 'a')).toBeNull();
    }
  );

  it('finds agents by name for focus', () => {
    const command = parse('go to Cedar');
    expect(command?.kind).toBe('focus');
    expect(agentOf(command)).toBe('c');
  });

  it.each([
    ['kill Atlas', 'kill', 'a'],
    ['shut down Bravo', 'kill', 'b'],
    ['shut Bravo down', 'kill', 'b'],
    ["terminate Atlas's session", 'kill', 'a'],
    ['archive Bravo', 'archive', 'b'],
    ['allow Atlas', 'permission', 'a'],
    ["approve Bravo's request", 'permission', 'b'],
    ['deny Atlas', 'permission', 'a'],
  ])('%s -> %s', (utterance, kind, id) => {
    const command = parse(utterance);
    expect(command?.kind).toBe(kind);
    expect(agentOf(command)).toBe(id);
  });

  it('distinguishes allow from deny', () => {
    expect(parse('allow Atlas')).toMatchObject({ decision: 'allow' });
    expect(parse('deny Atlas')).toMatchObject({ decision: 'deny' });
  });

  it('keeps bare yes/no/stop as confirm and reject', () => {
    expect(parse('allow')?.kind).toBe('confirm');
    expect(parse('deny')?.kind).toBe('reject');
    expect(parse('stop')?.kind).toBe('reject');
    expect(parse('hold on')?.kind).toBe('reject');
    expect(parse('scratch that')?.kind).toBe('reject');
    expect(parse('stop Atlas')?.kind).toBe('interrupt');
  });

  it('asks which agent when a deictic target has nothing focused', () => {
    expect(parse('kill this one')?.kind).toBe('clarify');
    expect(parse('kill this one', 'b')).toMatchObject({ kind: 'kill' });
  });

  it('explains archive versus kill for delete', () => {
    const command = parse('delete Atlas');
    expect(command?.kind).toBe('clarify');
    expect(command && 'question' in command && command.question).toMatch(
      /archive Atlas.*kill Atlas/
    );
  });

  it.each(['help', 'what can I say', 'commands', 'what can you do'])('%s -> help', (utterance) => {
    expect(parse(utterance)).toEqual({ kind: 'help' });
  });

  it('still routes messages that merely mention closing to the agent', () => {
    const command = parse('tell Atlas to close the modal');
    expect(command).toMatchObject({ kind: 'send', text: 'close the modal' });
    expect(agentOf(command)).toBe('a');
  });
});
