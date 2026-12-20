import { describe, expect, it } from 'vitest';
import { CONDUCTOR_REPLY_RULES, CONDUCTOR_RULES, CONDUCTOR_SYSTEM_PROMPT } from './system-prompt';
import { conductorToolDefinitions } from './tools';

describe('CONDUCTOR_SYSTEM_PROMPT', () => {
  it('stays byte-stable: no timestamps, dates or per-user values', () => {
    expect(CONDUCTOR_SYSTEM_PROMPT).toBe(`${CONDUCTOR_RULES}\n\n${CONDUCTOR_REPLY_RULES}`);
    expect(CONDUCTOR_SYSTEM_PROMPT).not.toMatch(/\b\d{4}-\d{2}-\d{2}\b/);
    expect(CONDUCTOR_SYSTEM_PROMPT).not.toMatch(/\b\d{1,2}:\d{2}\b/);
    expect(CONDUCTOR_SYSTEM_PROMPT).not.toMatch(/\$\{/);
  });

  it('speaks of task views, never of a canvas, desks, regions or tiles', () => {
    expect(CONDUCTOR_SYSTEM_PROMPT).not.toMatch(/canvas|\bdesks?\b|\bregions?\b|\btiles?\b/i);
    expect(CONDUCTOR_RULES).toContain("Each agent is a chat in its task's view");
  });

  it('lets the report-back promise follow the Announcements line, mode by mode', () => {
    expect(CONDUCTOR_RULES).toContain(
      'The one exception is reporting back on an agent you started, and only as far as the Announcements line in the context says'
    );
    expect(CONDUCTOR_REPLY_RULES).toContain(
      'When the Announcements line says all finished agents are announced, you may end with "I\'ll tell you when it\'s done or needs you."'
    );
    expect(CONDUCTOR_REPLY_RULES).toContain(
      'when it says only agents that need the developer, you may end with "I\'ll tell you if it needs you."'
    );
    expect(CONDUCTOR_REPLY_RULES).toContain('when it says off, promise nothing');
  });

  it('acts on a yes to its own offer, recommends in choices, and gives the outcome first', () => {
    expect(CONDUCTOR_RULES).toContain(
      'When your last words offered to show something ("Want to see it?") and the developer answers yes'
    );
    expect(CONDUCTOR_RULES).toContain(
      'A short answer ("go", "yes", "yeah", "do it", "approve it") answers what is open'
    );
    expect(CONDUCTOR_RULES).toContain('Ask what they mean only when nothing is open');
    expect(CONDUCTOR_REPLY_RULES).toContain('ask so that a yes takes your pick');
    expect(CONDUCTOR_REPLY_RULES).toContain('Give the outcome first.');
    expect(CONDUCTOR_REPLY_RULES).toContain(
      'After a successful spawn, reply in one or two short sentences'
    );
  });

  it('moves agents between accounts, keeps the asked-for action, and never speaks its reasoning', () => {
    expect(CONDUCTOR_RULES).toContain('is move_agent_account');
    expect(CONDUCTOR_RULES).toContain('Never offer to start a fresh agent in place of a move.');
    expect(CONDUCTOR_RULES).toContain(
      'Do not turn an action they asked for into a report on it either'
    );
    expect(CONDUCTOR_REPLY_RULES).toContain('never your reasoning about what they said');
  });

  it('leaves investigation to the agent: no guesses, leads or leading questions in a brief', () => {
    expect(CONDUCTOR_RULES).toContain(
      'The agent does the investigating and the planning, so a brief or message carries none of your own'
    );
    expect(CONDUCTOR_RULES).toContain(
      'Ask open questions ("find out why the login page is blank")'
    );
    expect(CONDUCTOR_RULES).toContain('A lookup is for you');
    expect(CONDUCTOR_RULES).not.toContain('as places to start');
    const investigate = conductorToolDefinitions().find((tool) => tool.name === 'investigate');
    expect(investigate?.description).toContain("they are not material for an agent's brief");
  });

  it('never asks for secrets: agents open the file for the developer with open_file', () => {
    expect(CONDUCTOR_RULES).toContain(
      'Never ask the developer to say, dictate or paste a secret (API key, password, token).'
    );
    expect(CONDUCTOR_RULES).toContain('with its own open_file tool');
  });
});
