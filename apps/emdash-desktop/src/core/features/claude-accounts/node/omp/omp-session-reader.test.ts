import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  findOmpSessionFile,
  ompHookInstalled,
  readOmpSessionTail,
  resolveOmpAgentDir,
} from './omp-session-reader';

const SESSION = '01a1242a-45d7-77be-9c7e-986494f17f7d';
const PIN_A = 'a'.repeat(64);
const PIN_B = 'b'.repeat(64);
const SECRET = 'the secret prompt text';

const entry = (value: Record<string, unknown>) =>
  JSON.stringify({ id: 'e', parentId: null, timestamp: '2026-12-12T10:00:00.000Z', ...value });
const assistant = (message: Record<string, unknown>) =>
  entry({
    type: 'message',
    message: {
      role: 'assistant',
      content: [{ type: 'text', text: SECRET }],
      provider: 'openai-codex',
      model: 'gpt-test',
      credentialId: 5,
      timestamp: 1797148467069,
      ...message,
    },
  });

let agentDir: string;
beforeEach(async () => {
  agentDir = await mkdtemp(path.join(tmpdir(), 'omp-sessions-'));
});
afterEach(async () => {
  await rm(agentDir, { recursive: true, force: true });
});

describe('resolveOmpAgentDir', () => {
  const home = path.resolve('/home/someone');
  it('mirrors the plugin', () => {
    expect(resolveOmpAgentDir({}, home)).toBe(path.join(home, '.omp', 'agent'));
    expect(resolveOmpAgentDir({ PI_CONFIG_DIR: '.custom' }, home)).toBe(
      path.join(home, '.custom', 'agent')
    );
    expect(
      resolveOmpAgentDir(
        { PI_CODING_AGENT_DIR: path.resolve('/x/agent'), PI_CONFIG_DIR: 'y' },
        home
      )
    ).toBe(path.resolve('/x/agent'));
  });
});

describe('findOmpSessionFile', () => {
  it('uses a path as it is and searches an id one folder deep, newest first', async () => {
    const older = path.join(
      agentDir,
      'sessions',
      '--a--',
      `2026-01-01T00-00-00-000Z_${SESSION}.jsonl`
    );
    const newer = path.join(
      agentDir,
      'sessions',
      '--b--',
      `2026-02-01T00-00-00-000Z_${SESSION}.jsonl`
    );
    await mkdir(path.dirname(older), { recursive: true });
    await mkdir(path.dirname(newer), { recursive: true });
    await writeFile(older, '');
    await writeFile(newer, '');
    await utimes(older, new Date(1000), new Date(1000));
    await utimes(newer, new Date(2000), new Date(2000));

    expect(await findOmpSessionFile(agentDir, SESSION)).toBe(newer);
    expect(await findOmpSessionFile(agentDir, older)).toBe(older);
    expect(await findOmpSessionFile(agentDir, path.join(agentDir, 'missing.jsonl'))).toBeNull();
    expect(await findOmpSessionFile(agentDir, 'ffffffff-0000')).toBeNull();
    expect(await findOmpSessionFile(agentDir, '../../etc')).toBeNull();
  });
});

describe('readOmpSessionTail', () => {
  it('finds the newest pin, the last assistant message and a usage limit, without content', async () => {
    const file = path.join(agentDir, 's.jsonl');
    await writeFile(
      file,
      [
        entry({ type: 'session', version: 3, id: SESSION, cwd: '/x' }),
        entry({ type: 'credential_pin', provider: 'openai-codex', hash: PIN_A }),
        entry({ type: 'credential_pin', provider: 'anthropic', hash: PIN_B }),
        entry({ type: 'message', message: { role: 'user', content: SECRET } }),
        assistant({ stopReason: 'toolUse' }),
        entry({ type: 'credential_pin', provider: 'openai-codex', hash: PIN_B }),
        assistant({
          stopReason: 'error',
          errorMessage:
            'Codex error event: The usage limit has been reached (code=usage_limit_reached)',
        }),
        'not json',
        '',
      ].join('\n')
    );
    const tail = await readOmpSessionTail(file);
    expect(tail.credentialPin).toBe(PIN_B);
    expect(tail.model).toBe('gpt-test');
    expect(tail.usageLimitReached).toBe(true);
    expect(tail.lastAssistant).toMatchObject({
      provider: 'openai-codex',
      credentialId: 5,
      stopReason: 'error',
    });
    expect(tail.events.map((event) => event.type)).toEqual([
      'session',
      'credential_pin',
      'credential_pin',
      'message:user',
      'message:assistant',
      'credential_pin',
      'message:assistant',
    ]);
    expect(JSON.stringify(tail)).not.toContain(SECRET);
  });

  it('skips a first line cut by the window and ignores errors other than the limit', async () => {
    const file = path.join(agentDir, 's.jsonl');
    const first = entry({ type: 'credential_pin', provider: 'openai-codex', hash: PIN_A });
    const last = assistant({ stopReason: 'error', errorMessage: 'network down' });
    await writeFile(file, `${first}\n${last}\n`);
    const tail = await readOmpSessionTail(file, Buffer.byteLength(last) + 10);
    expect(tail.credentialPin).toBeNull();
    expect(tail.events.map((event) => event.type)).toEqual(['message:assistant']);
    expect(tail.usageLimitReached).toBe(false);
  });
});

describe('ompHookInstalled', () => {
  it('looks for the hook extension', async () => {
    expect(await ompHookInstalled(agentDir)).toBe(false);
    await mkdir(path.join(agentDir, 'extensions'), { recursive: true });
    await writeFile(path.join(agentDir, 'extensions', 'emdash-hook.ts'), '');
    expect(await ompHookInstalled(agentDir)).toBe(true);
  });
});
