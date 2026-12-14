import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  findOmpRootSession,
  findOmpSessionFile,
  ompHookInstalled,
  ompSessionFolderName,
  readOmpConversationTranscript,
  readOmpSessionTail,
  readOmpSubAgentPrompts,
  readOmpTranscript,
  resolveOmpAgentDir,
  rootOmpSessionFile,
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

describe('session transcripts', () => {
  const CWD = path.resolve('/work/garden');
  const ROOT_ID = '01a271ea-ab9e-7286-adff-613c2ad410d6';
  const folder = () => path.join(agentDir, 'sessions', ompSessionFolderName(CWD));
  const rootFile = () => path.join(folder(), `2026-12-14T00-18-54-494Z_${ROOT_ID}.jsonl`);
  const header = (value: Record<string, unknown>) =>
    JSON.stringify({
      type: 'session',
      version: 3,
      timestamp: '2026-12-14T00:18:54.494Z',
      cwd: CWD,
      ...value,
    });
  const title = JSON.stringify({ type: 'title', v: 1, title: 'x', pad: ' '.repeat(200) });
  const user = (id: string, text: string, at: number, attribution = 'user') =>
    JSON.stringify({
      type: 'message',
      id,
      timestamp: new Date(at + 300).toISOString(),
      message: { role: 'user', content: [{ type: 'text', text }], attribution, timestamp: at },
    });
  const reply = (id: string, text: string, at: number) =>
    JSON.stringify({
      type: 'message',
      id,
      timestamp: new Date(at).toISOString(),
      message: {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'hidden thoughts' },
          { type: 'text', text },
          { type: 'toolCall', name: 'bash', arguments: { command: 'ls' } },
        ],
      },
    });
  const T0 = Date.parse('2026-12-14T00:20:00.000Z');

  async function writeSession(file: string, lines: string[]): Promise<void> {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, `${lines.join('\n')}\n`);
  }

  async function writeRootAndSubAgents(): Promise<{ sub: string; subSub: string }> {
    await writeSession(rootFile(), [
      title,
      header({ id: ROOT_ID }),
      user('u1', 'Add bullet trains.', T0),
      reply('a1', 'On it.', T0 + 1000),
      user('u2', '[Maestro reply r-1 to your spawn_agent request] Approved.', T0 + 2000),
      user('u3', 'You cannot use codex agents for this, sadly.', T0 + 3000),
      user('u4', 'Sub-agent brief', T0 + 4000, 'agent'),
      reply('a2', 'Understood.', T0 + 5000),
    ]);
    const sub = path.join(folder(), `2026-12-14T00-18-54-494Z_${ROOT_ID}`, 'air.jsonl');
    await writeSession(sub, [
      header({ id: 'sub', parentSession: rootFile(), forkTrigger: 'task' }),
      user('s1', 'GO edits NOW', T0, 'agent'),
    ]);
    // A sub-agent of the sub-agent, whose named parent is gone: its folders lead to the root.
    const subSub = path.join(folder(), `2026-12-14T00-18-54-494Z_${ROOT_ID}`, 'air', 'trace.jsonl');
    await writeSession(subSub, [
      header({
        id: 'subsub',
        parentSession: path.join(agentDir, 'sessions', 'elsewhere', 'gone.jsonl'),
        forkTrigger: 'task',
      }),
    ]);
    return { sub, subSub };
  }

  it('names the folder as Oh My Pi does', () => {
    expect(ompSessionFolderName('F:\\GardenWorld')).toBe('--F--GardenWorld--');
    expect(ompSessionFolderName('C:\\tmp')).toBe('--C--tmp--');
    expect(ompSessionFolderName('\\\\10.2.1.3\\c\\Games')).toBe('---10.2.1.3-c-Games--');
  });

  it('follows a sub-agent file to its root session', async () => {
    const { sub, subSub } = await writeRootAndSubAgents();
    expect(await rootOmpSessionFile(agentDir, rootFile())).toBe(rootFile());
    expect(await rootOmpSessionFile(agentDir, sub)).toBe(rootFile());
    expect(await rootOmpSessionFile(agentDir, subSub)).toBe(rootFile());
    expect(await findOmpRootSession(agentDir, { sessionId: sub })).toBe(rootFile());
    expect(await findOmpRootSession(agentDir, { sessionId: ROOT_ID })).toBe(rootFile());
  });

  it('never follows a parent outside the sessions folder', async () => {
    const outside = path.join(agentDir, 'outside.jsonl');
    await writeSession(outside, [header({ id: 'out' })]);
    const sub = path.join(agentDir, 'sessions', '--x--', 'r', 'sub.jsonl');
    await writeSession(sub, [header({ id: 's', parentSession: outside, forkTrigger: 'task' })]);
    expect(await rootOmpSessionFile(agentDir, sub)).toBeNull();
    expect(await rootOmpSessionFile(agentDir, outside)).toBeNull();
    expect(await findOmpRootSession(agentDir, { sessionId: outside })).toBeNull();
  });

  it('finds the session by folder and start time when the record is no use', async () => {
    const { sub } = await writeRootAndSubAgents();
    const other = path.join(folder(), '2026-12-14T00-30-00-000Z_other.jsonl');
    await writeSession(other, [
      title,
      header({ id: 'other', timestamp: '2026-12-14T00:30:00.000Z' }),
    ]);
    await utimes(rootFile(), new Date(T0), new Date(T0));
    await utimes(other, new Date(T0 + 60_000), new Date(T0 + 60_000));
    const locator = { sessionId: 'conversation-placeholder', cwd: CWD };

    // The newest root session in the folder; sub-agent files never count.
    expect(await findOmpRootSession(agentDir, locator)).toBe(other);
    // Another chat's session is not this one's.
    expect(await findOmpRootSession(agentDir, { ...locator, exclude: [other] })).toBe(rootFile());
    // A sub-agent record of another chat excludes its root.
    expect(await findOmpRootSession(agentDir, { cwd: CWD, exclude: [sub] })).toBe(other);
    // Started before the conversation: not its session.
    expect(
      await findOmpRootSession(agentDir, { cwd: CWD, startedAt: '2026-12-14T01:00:00.000Z' })
    ).toBeNull();
  });

  it('reads user messages by who sent them and assistant text only', async () => {
    await writeRootAndSubAgents();
    const read = await readOmpTranscript(rootFile(), { limit: 50 });
    expect(read.truncated).toBe(false);
    expect(read.messages).toEqual([
      {
        role: 'user',
        from: 'user',
        text: 'Add bullet trains.',
        at: new Date(T0).toISOString(),
        id: 'u1',
      },
      { role: 'assistant', text: 'On it.', at: new Date(T0 + 1000).toISOString(), id: 'a1' },
      expect.objectContaining({ role: 'user', from: 'maestro', id: 'u2' }),
      expect.objectContaining({
        role: 'user',
        from: 'user',
        text: 'You cannot use codex agents for this, sadly.',
      }),
      expect.objectContaining({ role: 'user', from: 'agent', id: 'u4' }),
      expect.objectContaining({ role: 'assistant', text: 'Understood.' }),
    ]);
    expect(JSON.stringify(read)).not.toContain('hidden thoughts');
    expect(JSON.stringify(read)).not.toContain('"bash"');

    const since = await readOmpTranscript(rootFile(), { limit: 50, since: T0 + 2500 });
    expect(since.messages.map((message) => message.id)).toEqual(['u3', 'u4', 'a2']);
    const last = await readOmpTranscript(rootFile(), { limit: 2 });
    expect(last.messages.map((message) => message.id)).toEqual(['u4', 'a2']);
    expect(last.truncated).toBe(true);
  });

  it('reads from the end in growing windows, past large entries, up to its byte cap', async () => {
    const big = JSON.stringify({
      type: 'message',
      id: 'tool',
      message: { role: 'toolResult', content: [{ type: 'text', text: 'x'.repeat(600_000) }] },
    });
    await writeSession(rootFile(), [
      title,
      header({ id: ROOT_ID }),
      user('early', 'early prompt', T0),
      big,
      user('late', 'late prompt', T0 + 1000),
    ]);
    const grown = await readOmpTranscript(rootFile(), { limit: 10 });
    expect(grown.messages.map((message) => message.id)).toEqual(['early', 'late']);
    expect(grown.truncated).toBe(false);

    const capped = await readOmpTranscript(rootFile(), { limit: 10, maxBytes: 100_000 });
    expect(capped.messages.map((message) => message.id)).toEqual(['late']);
    expect(capped.truncated).toBe(true);

    // What is after `since` is found without reading further back.
    const recent = await readOmpTranscript(rootFile(), {
      limit: 10,
      since: T0 + 500,
      maxBytes: 100_000,
    });
    expect(recent.messages.map((message) => message.id)).toEqual(['late']);
  });

  it('adds what was typed into its sub-agents, and nothing else of theirs', async () => {
    const { sub, subSub } = await writeRootAndSubAgents();
    await writeSession(sub, [
      header({ id: 'sub', parentSession: rootFile(), forkTrigger: 'task' }),
      user('s1', 'GO edits NOW', T0, 'agent'),
      user('s2', 'Are you having trouble?', T0 + 3500),
      reply('s3', 'Yes, one blocker.', T0 + 3600),
      user('s4', '[Maestro reply r-2 to your ask_conductor request] ok', T0 + 3700),
    ]);
    await writeSession(subSub, [
      header({ id: 'subsub', parentSession: sub, forkTrigger: 'task' }),
      user('ss1', 'force close the windows', T0 + 3800),
    ]);
    // Not a sub-agent folder: never read.
    await writeSession(path.join(path.dirname(sub), 'blobs', 'x.jsonl'), [
      user('b1', 'blob', T0 + 3900),
    ]);
    const all = await readOmpConversationTranscript(agentDir, { sessionId: ROOT_ID });
    expect(all.messages.map((message) => message.id)).toEqual([
      'u1',
      'a1',
      'u2',
      'u3',
      's2',
      'ss1',
      'u4',
      'a2',
    ]);
    expect(all.messages.find((message) => message.id === 's2')).toMatchObject({
      from: 'user',
      subAgent: 'air',
    });
    expect(all.messages.find((message) => message.id === 'ss1')).toMatchObject({
      subAgent: 'air/trace',
    });

    // With `since`, only files written after it are read, and only what is after it.
    await utimes(subSub, new Date(T0), new Date(T0));
    const since = await readOmpConversationTranscript(agentDir, {
      sessionId: ROOT_ID,
      since: new Date(T0 + 3550).toISOString(),
    });
    expect(since.messages.map((message) => message.id)).toEqual(['u4', 'a2']);
  });

  it('stops reading sub-agents once their byte budget is spent, newest first', async () => {
    await writeRootAndSubAgents();
    const subFolder = path.join(folder(), `2026-12-14T00-18-54-494Z_${ROOT_ID}`);
    const filler = JSON.stringify({
      type: 'message',
      id: 'tool',
      message: { role: 'toolResult', content: [{ type: 'text', text: 'x'.repeat(50_000) }] },
    });
    for (const [index, name] of ['old', 'new'].entries()) {
      const file = path.join(subFolder, `${name}.jsonl`);
      await writeSession(file, [
        header({ id: name, parentSession: rootFile(), forkTrigger: 'task' }),
        user(`${name}-1`, `typed into ${name}`, T0 + 1000 * index),
        filler,
      ]);
      await utimes(file, new Date(T0 + 1000 * index), new Date(T0 + 1000 * index));
    }
    const all = await readOmpSubAgentPrompts(rootFile(), { limit: 50 });
    expect(all.map((message) => message.id)).toEqual(['new-1', 'old-1']);
    // Room for one file's read: the newest is read, the rest are not.
    const budgeted = await readOmpSubAgentPrompts(rootFile(), { limit: 50, totalBytes: 60_000 });
    expect(budgeted.map((message) => message.id)).toEqual(['new-1']);

    let bytes = 0;
    await readOmpTranscript(path.join(subFolder, 'new.jsonl'), {
      limit: 50,
      onRead: (read) => (bytes += read),
    });
    expect(bytes).toBeGreaterThan(50_000);
  });

  it('reads a conversation from its recorded sub-agent file', async () => {
    const { sub } = await writeRootAndSubAgents();
    const transcript = await readOmpConversationTranscript(agentDir, {
      sessionId: sub,
      since: new Date(T0 + 2500).toISOString(),
    });
    expect(transcript.sessionFile).toBe(rootFile());
    expect(transcript.messages.map((message) => message.id)).toEqual(['u3', 'u4', 'a2']);

    expect(await readOmpConversationTranscript(agentDir, { sessionId: 'nothing-here' })).toEqual({
      sessionFile: null,
      messages: [],
      truncated: false,
      problem: 'its Oh My Pi session file was not found',
    });
  });
});
