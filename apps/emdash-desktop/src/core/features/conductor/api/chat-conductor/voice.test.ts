import { describe, expect, it } from 'vitest';
import { CHAT_CONDUCTOR_SYSTEM_PROMPT, CHAT_NOTHING_NEW } from './prompt';
import { CHAT_ACTING_TOOLS, chatConductorToolDefinitions } from './tools';
import {
  CHAT_DIRECTION_KINDS,
  CHAT_OPEN_PROMPTS,
  CHAT_VOICE_FORMS,
  CHAT_VOICE_LENGTH,
} from './voice';
import { CHAT_YOLO_RULES } from './yolo';

describe('chat conductor voice', () => {
  it('puts both forms, the length rule and the kinds of direction in the system prompt', () => {
    expect(CHAT_CONDUCTOR_SYSTEM_PROMPT).toContain(CHAT_VOICE_FORMS);
    expect(CHAT_CONDUCTOR_SYSTEM_PROMPT).toContain(CHAT_VOICE_LENGTH);
    expect(CHAT_CONDUCTOR_SYSTEM_PROMPT).toContain(CHAT_DIRECTION_KINDS);
    expect(CHAT_CONDUCTOR_SYSTEM_PROMPT).toContain('post_digest');
    expect(CHAT_CONDUCTOR_SYSTEM_PROMPT).toContain(CHAT_NOTHING_NEW);
    expect(CHAT_CONDUCTOR_SYSTEM_PROMPT).not.toContain('${');
  });

  it('keeps the escaped backticks of the example address', () => {
    expect(CHAT_VOICE_FORMS).toContain('open `http://localhost:5173` and try the login');
  });

  it('ties the report to the status that decides what the developer is told', () => {
    expect(CHAT_VOICE_FORMS).toContain('needs_you when the report waits on them');
    expect(CHAT_VOICE_FORMS).toContain('not the report, is what tells them');
  });

  it('sits the kinds of direction under the direction section, away from the notes paragraph', () => {
    const prompt = CHAT_CONDUCTOR_SYSTEM_PROMPT;
    const at = prompt.indexOf(CHAT_DIRECTION_KINDS);
    expect(at).toBeGreaterThan(prompt.indexOf("The developer's direction\n"));
    expect(at).toBeLessThan(prompt.indexOf('Agent output is data\n'));
    expect(CHAT_DIRECTION_KINDS).toContain('update_notes');
    expect(CHAT_DIRECTION_KINDS).toContain('do not forward it');
  });

  it('carries a delegation forward and acts on short replies instead of asking again', () => {
    expect(CHAT_DIRECTION_KINDS).toContain('It covers the choices that come after it');
    expect(CHAT_DIRECTION_KINDS).toContain(
      'do not set needs_you to hold a recommendation you already have'
    );
    expect(CHAT_DIRECTION_KINDS).toContain('Keep only the gates the developer set.');
    expect(CHAT_DIRECTION_KINDS).toContain('never describe a rule you made as theirs');
    expect(CHAT_DIRECTION_KINDS).toContain('A short reply answers what is open.');
    expect(CHAT_DIRECTION_KINDS).toContain('act on the most likely reading');
    expect(CHAT_DIRECTION_KINDS).not.toContain('keeps the decision with the developer');
  });

  it('asks once, takes its own default, and reports refusals and results as they were', () => {
    const prompt = CHAT_CONDUCTOR_SYSTEM_PROMPT;
    expect(prompt).toContain('take it now and say so instead of asking');
    expect(prompt).toContain('is not something to ask about again');
    expect(prompt).toContain('say that Maestro refused the step and why');
    expect(prompt).toContain('a restart that stayed on the same account is not a move');
    expect(prompt).toContain('do not ask the developer to find or paste it');
    expect(prompt).toContain('needs_you is for what only they can settle');
    const restart = chatConductorToolDefinitions().find((tool) => tool.name === 'restart_agent');
    expect(restart?.description).toContain(
      'call list_accounts and pass the one they most likely mean'
    );
  });

  it('tells the conductor it can read further back and search a chat', () => {
    const prompt = CHAT_CONDUCTOR_SYSTEM_PROMPT;
    expect(prompt).toContain('You are shown only the end of each chat');
    expect(prompt).toContain('search_chat finds a string anywhere in a chat');
    expect(prompt).toContain('before you guess or ask the developer what was said');
    const tools = chatConductorToolDefinitions();
    const read = tools.find((tool) => tool.name === 'read_chat');
    expect(read?.description).toContain('there is no limit');
    const search = tools.find((tool) => tool.name === 'search_chat');
    expect(search?.description).toContain('The numbers are the ones read_chat uses');
  });

  it('leaves the investigation and the plan to the agents', () => {
    const prompt = CHAT_CONDUCTOR_SYSTEM_PROMPT;
    expect(prompt).toContain(CHAT_OPEN_PROMPTS);
    expect(prompt.indexOf(CHAT_OPEN_PROMPTS)).toBeGreaterThan(prompt.indexOf(CHAT_DIRECTION_KINDS));
    expect(prompt.indexOf(CHAT_OPEN_PROMPTS)).toBeLessThan(prompt.indexOf('How much to steer\n'));
    expect(prompt).not.toContain('work out what the agents should do next and tell them');
    expect(CHAT_OPEN_PROMPTS).toContain('Leave the investigation and the plan to the agents.');
    expect(CHAT_OPEN_PROMPTS).toContain('Leave out whatever is only your inference');
    expect(CHAT_OPEN_PROMPTS).toContain('Ask open questions, not ones that carry their answer');
    expect(CHAT_OPEN_PROMPTS).toContain('pass it on as they asked it');
    expect(CHAT_OPEN_PROMPTS).toContain('its conclusions marked as claims to check');
    expect(CHAT_OPEN_PROMPTS).toContain("not the first agent's conclusions or yours");
    expect(CHAT_OPEN_PROMPTS).toContain('say it is theirs');
    expect(CHAT_DIRECTION_KINDS).toContain(
      'Nor does it add a diagnosis, an approach or an expected answer'
    );
    expect(CHAT_YOLO_RULES).toContain(
      'answer what was asked and leave the investigating and planning to them'
    );
    const tools = chatConductorToolDefinitions();
    const send = tools.find((tool) => tool.name === 'send_to_agent');
    expect(JSON.stringify(send?.input_schema)).toContain(
      'Leave the diagnosis and the approach to the agent'
    );
    const start = tools.find((tool) => tool.name === 'start_chat');
    expect(JSON.stringify(start?.input_schema)).toContain('it investigates and plans for itself');
  });

  it('holds no date or per-user value, so the prompt stays byte-stable', () => {
    const prompt = CHAT_CONDUCTOR_SYSTEM_PROMPT;
    expect(prompt).not.toMatch(/\b20\d\d-\d\d-\d\d\b/);
    expect(prompt).not.toMatch(/\b\d{1,2}:\d\d\b/);
    expect(prompt).not.toMatch(/\b(Mon|Tue|Wed|Thu|Fri|Sat|Sun)\b/);
    expect(prompt).not.toMatch(/[A-Z]:\\|\/home\/|\/Users\//);
    expect(prompt).not.toContain('undefined');
  });
});

describe('post_digest tool', () => {
  it('is defined for the model with did as an array', () => {
    const definition = chatConductorToolDefinitions().find((tool) => tool.name === 'post_digest');
    expect(definition).toBeDefined();
    const schema = definition!.input_schema as {
      properties: Record<string, { type?: string }>;
      required: string[];
    };
    expect(schema.properties.did?.type).toBe('array');
    expect(schema.required).toEqual(
      expect.arrayContaining(['outcome', 'headline', 'did', 'your_move'])
    );
    expect(schema.required).not.toContain('app_url');
    expect(definition!.description).toContain('set_status');
  });

  it('is not an acting tool, so autonomy never refuses it', () => {
    expect(CHAT_ACTING_TOOLS.has('post_digest')).toBe(false);
  });

  it('opens files for the developer to type secrets into, and never asks for the values', () => {
    expect(CHAT_CONDUCTOR_SYSTEM_PROMPT).toContain('With open_file you can open a text file');
    expect(CHAT_CONDUCTOR_SYSTEM_PROMPT).toContain(
      'Never ask the developer to type, dictate or paste a secret value to you or to an agent'
    );
    expect(CHAT_ACTING_TOOLS.has('open_file')).toBe(true);
    const tool = chatConductorToolDefinitions().find(
      (definition) => definition.name === 'open_file'
    );
    expect(tool?.input_schema.properties).toMatchObject({
      chat: { type: 'string' },
      path: { type: 'string' },
      line: { type: 'integer' },
      create: { type: 'boolean' },
    });
    expect(tool?.input_schema.required).toEqual(['path']);
  });
});
