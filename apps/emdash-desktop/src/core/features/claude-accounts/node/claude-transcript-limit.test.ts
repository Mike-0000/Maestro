import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  lastUsageLimitNote,
  TRANSCRIPT_TAIL_BYTES,
  WRAPPED_UP_LIMIT_LINE,
  wrappedUpLimitLine,
} from './claude-transcript-limit';

const SESSION = '5dfa517c-2a67-42bb-8862-ce69f1bc3d89';

const note = (usageLimitNote: string) =>
  JSON.stringify({
    type: 'user',
    message: { role: 'user', content: '[Usage limit reached; a short grace allowance remains]' },
    isMeta: true,
    turnCompanion: true,
    usageLimitNote,
  });
const reply = (text: string) =>
  JSON.stringify({
    type: 'assistant',
    message: { role: 'assistant', content: [{ type: 'text', text }] },
  });

let claudeDir: string;

async function writeTranscript(folder: string, lines: string[]): Promise<string> {
  const dir = path.join(claudeDir, 'projects', folder);
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, `${SESSION}.jsonl`);
  await writeFile(file, `${lines.join('\n')}\n`);
  return file;
}

beforeEach(async () => {
  claudeDir = await mkdtemp(path.join(tmpdir(), 'claude-transcript-'));
});

afterEach(async () => {
  await rm(claudeDir, { recursive: true, force: true });
});

describe('wrappedUpLimitLine', () => {
  it('reports a turn the agent wrapped up on the grace allowance', async () => {
    await writeTranscript('F--Other', [reply('hi')]).then((file) => rm(file));
    await writeTranscript('F--Garden', [reply('working'), note('wrap_up'), reply('I paused.')]);

    expect(await wrappedUpLimitLine(SESSION, claudeDir)).toBe(WRAPPED_UP_LIMIT_LINE);
  });

  it('reports nothing once the limit was released, or when there was none', async () => {
    await writeTranscript('F--Garden', [note('wrap_up'), note('release'), reply('done')]);
    expect(await wrappedUpLimitLine(SESSION, claudeDir)).toBeNull();

    await writeTranscript('F--Garden', [reply('done')]);
    expect(await wrappedUpLimitLine(SESSION, claudeDir)).toBeNull();
  });

  it('finds the row behind large tool results, within the part it reads', async () => {
    const large = reply('x'.repeat(TRANSCRIPT_TAIL_BYTES / 4));
    await writeTranscript('F--Garden', [large, large, large, large, note('wrap_up'), large, large]);

    expect(await wrappedUpLimitLine(SESSION, claudeDir)).toBe(WRAPPED_UP_LIMIT_LINE);
  });

  it('reads the most recently written copy of a session', async () => {
    const old = await writeTranscript('A--Old', [note('wrap_up')]);
    await utimes(old, new Date(1_000), new Date(1_000));
    await writeTranscript('B--New', [note('release')]);

    expect(await wrappedUpLimitLine(SESSION, claudeDir)).toBeNull();
  });

  it('returns null without a transcript or for something that is not a session id', async () => {
    expect(await wrappedUpLimitLine(SESSION, claudeDir)).toBeNull();
    expect(await wrappedUpLimitLine('../../secrets', claudeDir)).toBeNull();
  });
});

describe('lastUsageLimitNote', () => {
  it('ignores the field name quoted inside a message and a cut-off first line', () => {
    expect(lastUsageLimitNote(reply(note('wrap_up')))).toBeNull();
    expect(lastUsageLimitNote(`ta":1,"usageLimitNote":"wrap_up"}\n${reply('ok')}`)).toBeNull();
  });
});
