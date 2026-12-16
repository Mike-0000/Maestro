import { randomUUID } from 'node:crypto';
import { ok } from '@emdash/shared';
import { describe, expect, it, vi } from 'vitest';
import { createRemoteDelivery, type TerminalWrite } from './remote-delivery';

const bootId = randomUUID();
const conversationId = 'agent';
const sessionStartedAt = 10;

function prompt(data: string) {
  return { bootId, operationId: randomUUID(), conversationId, sessionStartedAt, data };
}

function host() {
  const writes: string[] = [];
  const write = vi.fn(async ({ data }: TerminalWrite) => {
    writes.push(data);
    return ok<void>();
  });
  const say = vi.fn(async () => ok<void>());
  const canWrite = vi.fn(() => true);
  const forDevice = createRemoteDelivery({ bootId, remote: { voice: { say } }, write, canWrite });
  const device = forDevice(() => true);
  return { writes, write, say, canWrite, forDevice, device };
}

describe('remote delivery', () => {
  it('serializes paste, Enter and keys across devices while joining duplicate calls', async () => {
    const { device, forDevice, writes } = host();
    const other = forDevice(() => true);
    const first = prompt('\x1b[200~one\rtwo\x1b[201~');
    const sending = device.submitPrompt!(first, {});
    const duplicate = device.submitPrompt!(first, {});
    const key = other.sendInput!({ conversationId, data: 'k' }, {});
    const second = device.submitPrompt!(prompt('next'), {});
    expect(writes).toEqual([first.data]);
    const outcomes = await Promise.all([sending, duplicate, key, second]);
    expect(outcomes.every((outcome) => outcome.success)).toBe(true);
    expect((await device.submitPrompt!(first, {})).success).toBe(true);
    expect(writes).toEqual([first.data, '\r', 'k', 'next', '\r']);
  });

  it('never sends Enter into a replacement process, or repeats an uncertain paste', async () => {
    const { device, writes, canWrite } = host();
    const input = prompt('message');
    const sending = device.submitPrompt!(input, {});
    canWrite.mockReturnValue(false);
    const outcome = await sending;
    expect(outcome).toMatchObject({ success: false, error: { type: 'uncertain' } });
    canWrite.mockReturnValue(true);
    expect(await device.submitPrompt!(input, {})).toEqual(outcome);
    expect(writes).toEqual(['message']);
  });

  it('fences every key already waiting behind an ambiguous write and releases the lane', async () => {
    const { device, write, writes } = host();
    write.mockRejectedValueOnce(new Error('lost acknowledgment'));
    const inputs = [
      device.submitPrompt!(prompt('partly sent'), {}),
      device.sendInput!({ conversationId, data: 'extra' }, {}),
      device.sendInput!({ conversationId, data: '\r' }, {}),
      device.submitPrompt!(prompt('second message'), {}),
    ];
    for (const input of inputs) expect((await input).success).toBe(false);
    expect(write).toHaveBeenCalledTimes(1);
    expect((await device.sendInput!({ conversationId, data: '\x03' }, {})).success).toBe(true);
    expect(writes).toEqual(['\x03']);
  });

  it('does not submit after revocation, even when the paste already succeeded', async () => {
    const { forDevice, writes } = host();
    let authorized = true;
    const device = forDevice(() => authorized);
    const sending = device.submitPrompt!(prompt('check me'), {});
    authorized = false;
    expect(await sending).toMatchObject({ success: false, error: { type: 'uncertain' } });
    expect(writes).toEqual(['check me']);
  });

  it('refuses controls, unbracketed returns and injected paste terminators', async () => {
    const { device, writes } = host();
    for (const data of [
      'one\rtwo',
      '\x03',
      'a\n',
      '\x1b[200~a\x1b[201~b\x1b[201~',
      '\x1b[200~a\x9b201~b\x1b[201~',
    ]) {
      expect((await device.submitPrompt!(prompt(data), {})).success).toBe(false);
    }
    expect(writes).toEqual([]);
  });

  it('keeps voice retries safe after receipt eviction and a lost acknowledgment', async () => {
    const { device, say } = host();
    const input = { bootId, operationId: randomUUID(), text: 'Start Atlas' };
    const send = device.voice!.say!;
    say.mockRejectedValueOnce(new Error('lost answer'));
    const first = await send(input, {});
    expect(first).toMatchObject({ success: false, error: { type: 'uncertain' } });
    expect(await send(input, {})).toEqual(first);
    expect(say).toHaveBeenCalledOnce();
    for (let index = 0; index < 512; index++) {
      await send({ ...input, operationId: randomUUID() }, {});
    }
    expect(await send(input, {})).toMatchObject({ success: false, error: { type: 'uncertain' } });
    expect(say).toHaveBeenCalledTimes(513);
  });
});
