import { describe, expect, it, vi } from 'vitest';
import type { AgentRosterStore } from '@core/features/agent-roster/api/browser/stores/agent-roster-store';
import { getRemoteAccessClient } from '@core/features/remote-access/api/browser/client';
import { BrainRole } from '@core/features/viewers/api/browser/brain-role';
import { onBrainCommand } from '@core/features/viewers/api/browser/relay';
import { EMPTY_VIEWERS_STATE } from '@core/features/viewers/api/schemas';
import type { ConductorStore } from './conductor-store';
import {
  conductorSnapshot,
  runRemoteConductorCommand,
  startRemoteVoiceBridge,
} from './remote-voice-bridge';
import { startWhenBrain } from './view/brain-work';

vi.mock('./roster', () => ({
  buildRoster: () => [
    { id: 'c1', name: 'Atlas', providerLabel: 'Claude', taskName: 'Fix build' },
    { id: 'c2', name: 'Bravo', providerLabel: 'Codex', taskName: 'Docs' },
  ],
}));
vi.mock('@core/features/viewers/api/browser/relay', () => ({
  onBrainCommand: vi.fn(() => () => {}),
}));
vi.mock('@core/features/remote-access/api/browser/client', () => ({
  getRemoteAccessClient: vi.fn(),
}));
vi.mock('@core/primitives/logging/browser/logger', () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

function conductor(overrides: Partial<ConductorStore> = {}): ConductorStore {
  return {
    phase: 'idle',
    activity: '',
    lastUtterance: '',
    reply: '',
    replyAt: 0,
    error: null,
    pending: null,
    plans: { plan: null },
    vocabulary: () => ['Atlas', 'Bravo'],
    ...overrides,
  } as unknown as ConductorStore;
}

const roster = {} as AgentRosterStore;
const brain = { viewerId: 'me', epoch: 2, channel: crypto.randomUUID() };

describe('conductorSnapshot', () => {
  it('mirrors the heads-up display and names every agent', () => {
    const snapshot = conductorSnapshot(
      conductor({
        phase: 'acting',
        activity: 'Sending to Atlas',
        lastUtterance: 'tell Atlas to run the tests',
        reply: 'Sent.',
        replyAt: 1234,
        error: { message: 'Budget reached', kind: 'other' },
        pending: {
          id: 7,
          label: 'Send to Atlas',
          kind: 'confirm',
          startedAt: 5,
          durationMs: 30_000,
          armedAt: 5,
        },
      }),
      roster,
      brain
    );

    expect(snapshot).toEqual({
      ...brain,
      phase: 'acting',
      activity: 'Sending to Atlas',
      lastUtterance: 'tell Atlas to run the tests',
      reply: 'Sent.',
      replyAt: 1234,
      error: 'Budget reached',
      pending: {
        targetId: expect.any(String),
        id: 7,
        label: 'Send to Atlas',
        kind: 'confirm',
        startedAt: 5,
        durationMs: 30_000,
      },
      plan: null,
      agentNames: ['Atlas', 'Bravo'],
      vocabulary: ['Atlas', 'Bravo'],
    });
  });

  it('summarises a proposed plan without shipping whole prompts', () => {
    const snapshot = conductorSnapshot(
      conductor({
        plans: {
          plan: {
            goal: 'Ship the settings page',
            status: 'proposed',
            subtasks: [{ title: 'UI', prompt: 'x'.repeat(500) }],
          },
        },
      } as never),
      roster,
      brain
    );

    expect(snapshot.plan).toEqual({
      targetId: expect.any(String),
      goal: 'Ship the settings page',
      status: 'proposed',
      subtasks: [{ name: 'UI', detail: 'x'.repeat(200) }],
    });
  });

  it('caps the vocabulary sent for speech-to-text', () => {
    const words = Array.from({ length: 300 }, (_, index) => `word${index}`);
    expect(
      conductorSnapshot(conductor({ vocabulary: () => words }), roster, brain).vocabulary
    ).toHaveLength(200);
  });
});

describe('runRemoteConductorCommand', () => {
  it('accepts typed input only while it cannot become a queued confirmation', () => {
    const handleUtterance = vi.fn(async () => {});
    const store = conductor({ handleUtterance });
    const command = { type: 'utterance', epoch: 2, text: 'focus Atlas' } as const;
    expect(runRemoteConductorCommand(store, command)).toBe(true);
    expect(runRemoteConductorCommand(conductor({ busy: true, handleUtterance }), command)).toBe(
      false
    );
    expect(handleUtterance.mock.calls).toEqual([['focus Atlas', 'typed']]);
  });

  it('rejects expired and replaced confirmations, including a repeated label and counter', () => {
    const now = Date.now();
    const pending = {
      id: 1,
      kind: 'confirm' as const,
      label: 'Send?',
      startedAt: now,
      durationMs: 30_000,
      armedAt: now,
    };
    const confirmPending = vi.fn();
    const store = conductor({ pending, confirmPending });
    const targetId = conductorSnapshot(store, roster, brain).pending!.targetId!;
    const answer = { type: 'respond', epoch: 2, decision: 'yes', targetId } as const;
    expect(runRemoteConductorCommand(store, { type: 'utterance', epoch: 2, text: 'yes' })).toBe(
      false
    );
    store.pending = { ...pending };
    expect(runRemoteConductorCommand(store, answer)).toBe(false);
    store.pending = { ...pending, startedAt: now - 31_000 };
    const expired = conductorSnapshot(store, roster, brain).pending!.targetId!;
    expect(runRemoteConductorCommand(store, { ...answer, targetId: expired })).toBe(false);
    expect(confirmPending).not.toHaveBeenCalled();
    store.pending = { ...pending };
    const current = conductorSnapshot(store, roster, brain).pending!.targetId!;
    expect(runRemoteConductorCommand(store, { ...answer, targetId: current })).toBe(true);
    expect(confirmPending).toHaveBeenCalledOnce();
  });

  it('does not approve a new plan with the same summary, or a plan already running', () => {
    const approve = vi.fn(async () => {});
    const proposal = { goal: 'Build', status: 'proposed', subtasks: [] };
    const plans = { plan: proposal, approve };
    const store = conductor({ plans } as never);
    const targetId = conductorSnapshot(store, roster, brain).plan!.targetId!;
    const answer = { type: 'respond', decision: 'yes', targetId, epoch: 2 } as const;
    plans.plan = { ...proposal };
    expect(runRemoteConductorCommand(store, answer)).toBe(false);
    const current = conductorSnapshot(store, roster, brain).plan!.targetId!;
    expect(runRemoteConductorCommand(store, { ...answer, targetId: current })).toBe(true);
    plans.plan.status = 'running';
    expect(runRemoteConductorCommand(store, { ...answer, targetId: current })).toBe(false);
    expect(approve).toHaveBeenCalledOnce();
  });
});

describe('with several viewers', () => {
  it('is not started on a view, and starts once when the page becomes the brain', async () => {
    const client = {
      publishConductorState: vi.fn(async () => {}),
    };
    vi.mocked(getRemoteAccessClient).mockResolvedValue(
      client as unknown as Awaited<ReturnType<typeof getRemoteAccessClient>>
    );
    const role = new BrainRole({ viewerId: 'me', released: async () => {}, reload: vi.fn() });
    const unregister = startWhenBrain(
      (work) => role.whenBrain(work),
      [() => startRemoteVoiceBridge(conductor(), roster, role)]
    );
    role.applyState({ ...EMPTY_VIEWERS_STATE, epoch: 1, holder: 'other' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(getRemoteAccessClient).not.toHaveBeenCalled();

    role.applyState({ ...EMPTY_VIEWERS_STATE, epoch: 2, holder: 'me' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(onBrainCommand).toHaveBeenCalledOnce();
    const [channel, receive] = vi.mocked(onBrainCommand).mock.calls[0]!;
    expect(client.publishConductorState).toHaveBeenCalledWith(
      expect.objectContaining({ viewerId: 'me', epoch: 2, channel })
    );
    expect(receive({ type: 'utterance', epoch: 1, text: 'old' }, { from: 'remote' })).toBe(false);
    unregister();
  });
});
