import {
  remoteVoiceContract,
  type RemoteVoiceState,
} from '@emdash/core/services/remote-control/api';
import { err, ok } from '@emdash/shared';
import { deferred } from '@emdash/shared/testing';
import { createEventStreamHost } from '@emdash/wire/live';
import type { ContractImpl } from '@emdash/wire/rpc';
import { cell, expose } from '@emdash/wire/state';
import { createTestWire } from '@emdash/wire/testing';
import { observable, runInAction, when } from 'mobx';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { VoiceStore } from './voice-store';

const IDLE: RemoteVoiceState = {
  available: true,
  transcriptionReady: true,
  phase: 'idle',
  activity: '',
  lastUtterance: '',
  reply: '',
  replyAt: 0,
  error: null,
  pending: null,
  plan: null,
  agentNames: [],
  speech: 'device',
};

const BOOT = '771005af-264e-435c-a6a4-eb3957ff93bf';

beforeEach(() => {
  vi.stubGlobal('window', new EventTarget());
  vi.stubGlobal('document', Object.assign(new EventTarget(), { visibilityState: 'visible' }));
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
});

async function setup(handlers: ContractImpl<typeof remoteVoiceContract> = {}) {
  const hud = cell(IDLE);
  const wire = createTestWire(remoteVoiceContract, {
    state: expose(remoteVoiceContract.state, { hud }),
    events: createEventStreamHost(remoteVoiceContract.events),
    ...handlers,
  });
  const saved = observable.map<string, unknown>(undefined, { deep: false });
  const connected = observable.box(true);
  const device = observable.box<string | null>('paired');
  const boot = observable.box(BOOT);
  const host = {
    get canSend() {
      return connected.get();
    },
    get deviceKey() {
      return device.get();
    },
    api: { remote: { voice: wire.client } },
    get overview() {
      return {
        host: { id: 'studio', name: 'Studio', appVersion: '1.0', bootId: boot.get() },
        projects: [],
        agents: [],
        providers: [],
        defaultProviderId: null,
      };
    },
    hostName: 'Studio',
    linkUpAt: 0,
    toast: vi.fn(),
    async readLocal<T>(key: string) {
      return structuredClone(saved.get(key)) as T | undefined;
    },
    async saveLocal(key: string, value: unknown) {
      runInAction(() => saved.set(key, structuredClone(value)));
    },
    async removeLocal(key: string) {
      runInAction(() => saved.delete(key));
    },
  };
  const voice = new VoiceStore(host);
  let stop = voice.start();
  onTestFinished(async () => {
    stop();
    await wire.dispose();
  });
  await when(() => voice.available && voice.drafts.notes.has(null));
  return {
    voice,
    connected,
    device,
    boot,
    hud,
    saved,
    async reload() {
      stop();
      stop = voice.start();
      await when(() => voice.available && voice.drafts.notes.has(null));
    },
  };
}

describe('voice on an interrupted connection', () => {
  it('keeps a new edit, even identical text, when an earlier command is acknowledged', async () => {
    const received = deferred();
    const acknowledge = deferred();
    const { voice, reload } = await setup({
      async say() {
        received.resolve();
        await acknowledge.promise;
        return ok<void>();
      },
    });
    voice.setTyped('Next agent');
    const sending = voice.sendTyped();
    await received.promise;
    expect(voice.received).toBe(false);
    voice.setTyped('Next agent');
    acknowledge.resolve();
    await sending;
    expect(voice.received).toBe(true);
    await reload();
    expect(voice.drafts.typed).toBe('Next agent');
    expect(voice.drafts.notes.get(null)).toBeNull();
  });

  it('retains a missing receipt across reload, never auto-replays and reuses the same operation', async () => {
    const commands: unknown[] = [];
    const received = deferred();
    const acknowledge = deferred();
    const { voice, connected, boot, reload } = await setup({
      async say(command) {
        commands.push(command);
        received.resolve();
        await acknowledge.promise;
        return ok<void>();
      },
    });
    voice.setTyped('Show the board');
    const sending = voice.sendTyped();
    await received.promise;
    runInAction(() => connected.set(false));
    acknowledge.resolve();
    await sending;
    runInAction(() => connected.set(true));
    await reload();
    const note = voice.drafts.notes.get(null);
    if (!note) throw new Error('Missing command');
    expect(note.delivery).toBe('uncertain');
    expect(commands).toEqual([
      { text: 'Show the board', bootId: BOOT, operationId: expect.any(String) },
    ]);
    runInAction(() => boot.set(crypto.randomUUID()));
    await voice.sendReviewed(note);
    expect(commands).toHaveLength(1);
    runInAction(() => boot.set(BOOT));
    await voice.sendReviewed(note);
    expect(commands).toEqual([commands[0], commands[0]]);
    expect(voice.drafts.notes.get(null)).toBeNull();
  });

  it('starts a new attempt only on definite refusal, never after an expired receipt', async () => {
    const ids: (string | undefined)[] = [];
    const { voice } = await setup({
      say({ operationId }) {
        ids.push(operationId);
        return ids.length === 1
          ? err({ type: 'failed' as const, message: 'Conductor busy' })
          : err({ type: 'uncertain' as const, message: 'Receipt expired' });
      },
    });
    voice.setTyped('Check agent status');
    await voice.sendTyped();
    const rejected = voice.drafts.notes.get(null);
    if (!rejected) throw new Error('Missing refused command');
    await voice.sendReviewed(rejected);
    expect(ids[1]).not.toBe(ids[0]);
    const uncertain = voice.drafts.notes.get(null);
    if (!uncertain) throw new Error('Missing uncertain command');
    voice.drafts.edit(null, 'Different command');
    await voice.sendReviewed(uncertain);
    expect(ids).toHaveLength(2);
    expect(voice.drafts.notes.get(null)?.text).toBe('Check agent status');
  });

  it('restores audio and typing separately; transcribing a saved answer cannot approve a plan', async () => {
    const respond = vi.fn(() => ok<void>());
    const say = vi.fn(() => ok<void>());
    const { voice, hud, reload, saved } = await setup({
      async transcribe(_input, file) {
        await file.bytes();
        return ok({ text: 'Yes.', latencyMs: 2 });
      },
      respond,
      say,
    });
    voice.setTyped('Keep typing');
    voice.drafts.append(null, Uint8Array.of(1, 2), 500, true);
    voice.drafts.append(null, Uint8Array.of(3, 4), 600, true);
    await when(() => saved.has('voice'));
    await reload();
    expect(voice.drafts.typed).toBe('Keep typing');
    const note = voice.drafts.notes.get(null);
    if (!note) throw new Error('Missing recording');
    const audio = await voice.drafts.wav(null, note);
    expect(audio?.slice(44)).toEqual(Uint8Array.of(1, 2, 3, 4));
    hud.set({ ...IDLE, plan: { targetId: 'new', status: 'proposed', goal: 'Test', subtasks: [] } });
    await when(() => voice.hasDecision);
    await voice.transcribe(null, note);
    const transcript = voice.drafts.notes.get(null);
    if (!transcript) throw new Error('Missing transcript');
    expect(transcript.text).toBe('Yes.');
    await voice.sendReviewed(transcript);
    expect(respond).not.toHaveBeenCalled();
    expect(say).not.toHaveBeenCalled();
    voice.drafts.discard(null);
    await reload();
    expect(voice.drafts.notes.get(null)).toBeNull();
    expect([...saved.keys()]).toEqual(['voice']);
  });

  it('rejects stale typed and tapped approvals and binds a fresh answer to its own target', async () => {
    const decisions: unknown[] = [];
    const { voice, hud, connected } = await setup({
      respond(input) {
        decisions.push(input);
        return ok<void>();
      },
    });
    const first = { id: 1, label: 'Run', kind: 'confirm' as const, startedAt: 1, durationMs: 0 };
    hud.set({ ...IDLE, pending: { ...first, targetId: 'one' } });
    await when(() => voice.canRespond('one'));
    voice.setTyped('yes');
    hud.set({ ...IDLE, pending: { ...first, targetId: 'two' } });
    await when(() => voice.canRespond('two'));
    await voice.sendTyped();
    await voice.respond('yes', 'one');
    await voice.respond('yes', undefined);
    runInAction(() => connected.set(false));
    await voice.respond('yes', 'two');
    runInAction(() => connected.set(true));
    await when(() => voice.canRespond('two'));
    expect(decisions).toEqual([]);
    voice.setTyped('');
    voice.setTyped('No!');
    await voice.sendTyped();
    expect(decisions).toEqual([{ decision: 'no', targetId: 'two' }]);
  });

  it('keeps dictation with its composer when a late transcription arrives after pagehide', async () => {
    const begun = deferred();
    const finish = deferred();
    const { voice, device, reload } = await setup({
      async transcribe(_input, file) {
        await file.bytes();
        begun.resolve();
        await finish.promise;
        return ok({ text: 'late response', latencyMs: 1 });
      },
    });
    await voice.drafts.load('agent-a');
    voice.drafts.append('agent-a', Uint8Array.of(0, 1), 500, false);
    const note = voice.drafts.notes.get('agent-a');
    if (!note) throw new Error('Missing dictation');
    const transcription = voice.transcribe('agent-a', note);
    await begun.promise;
    window.dispatchEvent(new Event('pagehide'));
    finish.resolve();
    await transcription;
    await reload();
    await voice.drafts.load('agent-a');
    await voice.drafts.load('agent-b');
    expect(voice.drafts.notes.get('agent-a')).toEqual(note);
    expect(voice.canDictate('agent-b')).toBe(true);
    expect(voice.drafts.notes.get(null)).toBeNull();
    runInAction(() => device.set(null));
    expect(voice.drafts.notes.size).toBe(0);
  });
});
