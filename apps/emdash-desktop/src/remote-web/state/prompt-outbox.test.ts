import type { RemoteAgent, RemoteOverview } from '@emdash/core/services/remote-control/api';
import { ok } from '@emdash/shared';
import { deferred } from '@emdash/shared/testing';
import { WireError } from '@emdash/wire/rpc';
import { observable, runInAction, when } from 'mobx';
import { describe, expect, it, vi } from 'vitest';
import type { RemoteApi } from '../lib/wire-link';
import { PromptOutbox } from './prompt-outbox';

type Submit = RemoteApi['remote']['submitPrompt'];
type Start = RemoteApi['remote']['startAgent'];

function agent(conversationId: string): RemoteAgent {
  return {
    conversationId,
    taskId: conversationId,
    taskName: conversationId,
    kind: 'terminal',
    title: 'Agent',
    projectId: 'project',
    providerId: 'provider',
    sessionStartedAt: 123,
    lastActivityAt: null,
    running: true,
    archived: false,
    status: 'working',
    needsAttention: false,
  };
}

function device(online = false) {
  const data = new Map<string, unknown>();
  const deviceKey = observable.box<string | null>('device');
  const connected = observable.box(online);
  const overview = observable.box<RemoteOverview>({
    host: { id: 'host', name: 'Computer', appVersion: '1', bootId: crypto.randomUUID() },
    agents: [agent('a'), agent('b')],
    projects: [],
    providers: [],
    defaultProviderId: null,
  });
  const submitPrompt = vi.fn<Submit>().mockResolvedValue(ok(undefined));
  const startAgent = vi
    .fn<Start>()
    .mockResolvedValue(ok({ taskId: 'task', conversationId: 'new' }));
  const host = {
    api: { remote: { submitPrompt, startAgent } },
    get deviceKey() {
      return deviceKey.get();
    },
    get canSend() {
      return connected.get();
    },
    get overview() {
      return overview.get();
    },
    agentById(id: string) {
      return overview.get().agents.find((a) => a.conversationId === id);
    },
    async readLocal<T>(key: string) {
      return structuredClone(data.get(`${deviceKey.get()}:${key}`)) as T | undefined;
    },
    async saveLocal(key: string, value: unknown) {
      data.set(`${deviceKey.get()}:${key}`, structuredClone(value));
    },
    async removeLocal(key: string) {
      data.delete(`${deviceKey.get()}:${key}`);
    },
  };
  return {
    host,
    submitPrompt,
    startAgent,
    async open() {
      const box = new PromptOutbox(host);
      const stop = box.start();
      await when(() => box.ready);
      return { box, stop };
    },
    connect(value = true) {
      runInAction(() => connected.set(value));
    },
    switchDevice(value: string | null) {
      runInAction(() => deviceKey.set(value));
    },
    changeAgent(changes: Partial<RemoteAgent>, bootId = overview.get().host.bootId) {
      runInAction(() => {
        const current = overview.get();
        overview.set({
          ...current,
          host: { ...current.host, bootId },
          agents: [{ ...agent('a'), ...changes }, agent('b')],
        });
      });
    },
  };
}

describe('prompt delivery', () => {
  it('restores edited waiting messages on startup, without stealing either conversation’s draft', async () => {
    const d = device();
    const { box, stop } = await d.open();
    box.setText('a', 'First version');
    box.submit('a', true);
    box.setText('a', 'Next thought');
    box.setText('b', 'Different agent');
    box.edit('a', box.thread('a').queue[0]!);
    box.setText('a', 'Revised\nmessage');
    box.submit('a', true);
    expect(box.text('a')).toBe('Next thought');
    await box.suspend();
    stop();
    d.connect();
    const restored = await d.open();
    await when(() => restored.box.delivered.has('a'));
    expect(d.submitPrompt).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ conversationId: 'a', data: '\x1b[200~Revised\rmessage\x1b[201~' }),
      { requireConnected: true }
    );
    expect(restored.box.text('a')).toBe('Next thought');
    expect(restored.box.text('b')).toBe('Different agent');
    restored.stop();
  });

  it('commits cancellations before handing over and does not drain from an old owner', async () => {
    const d = device();
    const first = await d.open();
    first.box.setText('a', 'Leave this alone');
    first.box.submit('a', false);
    await first.box.suspend();
    first.stop();
    const second = await d.open();
    second.box.cancel('a', second.box.thread('a').queue[0]!);
    await second.box.suspend();
    second.stop();
    d.connect();
    const stop = first.box.start();
    await when(() => first.box.ready);
    expect(first.box.thread('a').queue).toEqual([]);
    expect(d.submitPrompt).not.toHaveBeenCalled();
    stop();
  });

  it('serializes a conversation while preserving edits made during an outstanding send', async () => {
    const d = device(true);
    const pending = deferred();
    const called = deferred();
    d.submitPrompt.mockImplementationOnce(async () => {
      called.resolve();
      await pending.promise;
      return ok(undefined);
    });
    const { box, stop } = await d.open();
    box.setText('a', 'First message');
    box.submit('a', false);
    await called.promise;
    box.setText('a', 'Second message');
    box.submit('a', false);
    box.setText('a', 'Still writing');
    expect(d.submitPrompt).toHaveBeenCalledTimes(1);
    pending.resolve();
    await when(() => box.thread('a').queue.length === 0);
    expect(d.submitPrompt.mock.calls.map(([input]) => input.data)).toEqual([
      'First message',
      'Second message',
    ]);
    expect(box.text('a')).toBe('Still writing');
    stop();
  });

  it('keeps controls, commands, approvals and destructive instructions as drafts offline', async () => {
    const d = device();
    const { box, stop } = await d.open();
    for (const text of [
      'y',
      '1',
      'yes please',
      'OK',
      'Allow once',
      'Do it',
      ' /reset',
      '!git status',
      'Please delete this',
      'One\n/command',
      'Tab\tkey',
      'Escape\x1b[A',
      'Ctrl\x03C',
    ]) {
      box.setText('a', text);
      box.submit('a', true);
      expect(box.text('a')).toBe(text);
      expect(box.thread('a').queue).toEqual([]);
    }
    d.connect();
    expect(d.submitPrompt).not.toHaveBeenCalled();
    stop();
  });

  it.each([
    { running: false },
    { sessionStartedAt: 124 },
    { inputBlocked: true },
    { needsAttention: true },
    { archived: true },
    { status: 'awaiting-input' as const },
  ])('requires fresh intent if the running target changed: %o', async (change) => {
    const d = device();
    const { box, stop } = await d.open();
    box.setText('a', 'Inspect the startup logs');
    box.submit('a', false);
    d.changeAgent(change);
    d.connect();
    d.changeAgent({});
    expect(box.thread('a').queue[0]?.status).toBe('failed');
    expect(d.submitPrompt).not.toHaveBeenCalled();
    stop();
  });

  it('requires an explicit retry of a lost receipt, with the identical operation and payload', async () => {
    const d = device(true);
    const notSent = new WireError('DISCONNECTED', 'Offline', { delivery: 'not-sent' });
    d.submitPrompt.mockRejectedValueOnce(new Error('Lost response')).mockRejectedValueOnce(notSent);
    const { box, stop } = await d.open();
    box.setText('a', 'Explain this function');
    box.submit('a', true);
    await when(() => box.thread('a').queue[0]?.status === 'uncertain');
    d.connect(false);
    d.connect();
    expect(d.submitPrompt).toHaveBeenCalledTimes(1);
    box.retry('a', box.thread('a').queue[0]!);
    await when(() => box.thread('a').queue[0]?.status === 'uncertain');
    box.retry('a', box.thread('a').queue[0]!);
    await when(() => box.delivered.has('a'));
    expect(d.submitPrompt.mock.calls[2]).toEqual(d.submitPrompt.mock.calls[0]);
    stop();
  });

  it('does not release a queued Enter after dismissing a possibly partial paste', async () => {
    const d = device();
    const { box, stop } = await d.open();
    for (const message of ['Look at the first change', 'Look at the second change']) {
      box.setText('a', message);
      box.submit('a', true);
    }
    d.submitPrompt.mockRejectedValueOnce(new Error('Lost after paste'));
    d.connect();
    await when(() => box.thread('a').queue[0]?.status === 'uncertain');
    box.cancel('a', box.thread('a').queue[0]!);
    expect(box.thread('a').queue[0]?.status).toBe('failed');
    expect(d.submitPrompt).toHaveBeenCalledTimes(1);
    stop();
  });

  it('checks for a newly opened approval while persisting a send', async () => {
    const d = device();
    const { box, stop } = await d.open();
    box.setText('a', 'Check the log');
    box.submit('a', true);
    d.connect();
    d.changeAgent({ inputBlocked: true });
    await when(() => box.thread('a').queue[0]?.status === 'failed');
    expect(d.submitPrompt).not.toHaveBeenCalled();
    stop();
  });

  it('never automatically submits from a queue if the delivery marker cannot be saved', async () => {
    const d = device();
    const { box, stop } = await d.open();
    box.setText('a', 'Read the report');
    box.submit('a', true);
    vi.spyOn(d.host, 'saveLocal').mockRejectedValue(new Error('Out of space'));
    d.connect();
    await when(() => box.thread('a').queue[0]?.status === 'failed');
    expect(d.submitPrompt).not.toHaveBeenCalled();
    expect(box.storageFailed).toBe(true);
    stop();
  });

  it('distinguishes an unsent operation from an ambiguous one', async () => {
    const d = device(true);
    d.submitPrompt.mockRejectedValueOnce(
      new WireError('DISCONNECTED', 'Offline', { delivery: 'not-sent' })
    );
    const { box, stop } = await d.open();
    box.setText('a', 'Show diagnostics');
    box.submit('a', false);
    await when(() => box.thread('a').queue[0]?.status === 'failed');
    box.retry('a', box.thread('a').queue[0]!);
    await when(() => box.delivered.has('a'));
    const [first, second] = d.submitPrompt.mock.calls;
    expect(second?.[0].operationId).not.toBe(first?.[0].operationId);
    stop();
  });

  it('does not replay across reload mid-flight or let a late reply erase another device’s draft', async () => {
    const d = device(true);
    const called = deferred();
    const pending = deferred();
    d.submitPrompt.mockImplementationOnce(async () => {
      called.resolve();
      await pending.promise;
      return ok(undefined);
    });
    const { box, stop } = await d.open();
    box.setText('a', 'Check the report');
    box.submit('a', true);
    await called.promise;
    d.switchDevice('other');
    await when(() => box.ready);
    box.setText('a', 'For the other host');
    pending.resolve();
    await pending.promise;
    expect(box.text('a')).toBe('For the other host');
    stop();
    d.switchDevice('device');
    const reopened = await d.open();
    const item = reopened.box.thread('a').queue[0]!;
    expect(item.status).toBe('uncertain');
    d.changeAgent({}, crypto.randomUUID());
    reopened.box.retry('a', item);
    expect(d.submitPrompt).toHaveBeenCalledTimes(1);
    reopened.stop();
  });
});

describe('starting an agent', () => {
  const draft = { projectId: 'project', providerId: 'provider', prompt: 'Read the diagnostics' };

  it('keeps the form offline but never auto-starts and reuses the operation after a lost reply', async () => {
    const d = device();
    const first = await d.open();
    first.box.updateNewAgent(draft);
    await first.box.startAgent(draft);
    await first.box.suspend();
    first.stop();
    d.connect();
    const second = await d.open();
    expect(second.box.newAgent).toEqual(draft);
    expect(d.startAgent).not.toHaveBeenCalled();
    d.startAgent.mockRejectedValueOnce(new Error('No response'));
    await second.box.startAgent(draft);
    await second.box.suspend();
    second.stop();
    const third = await d.open();
    expect(third.box.newAgent.attempt?.status).toBe('uncertain');
    expect(d.startAgent).toHaveBeenCalledTimes(1);
    expect(await third.box.startAgent(draft)).toBe('new');
    expect(d.startAgent.mock.calls[1]).toEqual(d.startAgent.mock.calls[0]);
    expect(third.box.newAgent.prompt).toBe('');
    third.stop();
  });

  it('never starts twice on a double tap or retries against a different host boot', async () => {
    const d = device(true);
    const { box, stop } = await d.open();
    d.startAgent.mockRejectedValueOnce(new Error('Lost reply'));
    await Promise.all([box.startAgent(draft), box.startAgent(draft)]);
    d.changeAgent({}, crypto.randomUUID());
    await box.startAgent(draft);
    expect(d.startAgent).toHaveBeenCalledTimes(1);
    expect(box.newAgent.prompt).toBe(draft.prompt);
    stop();
  });
});
