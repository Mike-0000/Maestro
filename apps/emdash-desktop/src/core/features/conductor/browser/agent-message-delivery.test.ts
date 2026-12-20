import { describe, expect, it, vi } from 'vitest';
import type {
  AgentEntry,
  AgentRosterStore,
} from '@core/features/agent-roster/api/browser/stores/agent-roster-store';
import { createAgentMessenger } from './agent-message-delivery';
import { DeliveryHeldError } from './delivery-lane';

vi.mock('./agent-io', () => ({
  sendToAgent: vi.fn(async () => {}),
}));

vi.mock('@core/primitives/logging/browser/logger', () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

type Entry = Pick<
  AgentEntry,
  | 'conversationId'
  | 'type'
  | 'sessionActive'
  | 'status'
  | 'notificationType'
  | 'taskName'
  | 'taskId'
  | 'projectId'
>;

function agent(overrides: Partial<Entry> = {}): Entry {
  return {
    conversationId: 'c1',
    type: 'pty',
    sessionActive: true,
    status: 'idle',
    notificationType: undefined,
    taskName: 'Logo',
    taskId: 't1',
    projectId: 'p1',
    ...overrides,
  } as Entry;
}

function fakeRoster(entries: Entry[]): AgentRosterStore {
  return {
    entries,
    entry: (id: string) => entries.find((entry) => entry.conversationId === id),
  } as unknown as AgentRosterStore;
}

describe('createAgentMessenger', () => {
  it('types the message into a running agent', async () => {
    const send = vi.fn(async () => {});
    const messenger = createAgentMessenger(fakeRoster([agent()]), { send });
    await messenger('c1', '[Maestro media review r-1] Liked 2.');
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: 'c1' }),
      '[Maestro media review r-1] Liked 2.'
    );
  });

  it('delivers to a chat (ACP) agent without a terminal session', async () => {
    const send = vi.fn(async () => {});
    const messenger = createAgentMessenger(
      fakeRoster([agent({ type: 'acp', sessionActive: false })]),
      { send }
    );
    await messenger('c1', 'hello');
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('refuses an agent that is no longer in Maestro', async () => {
    const send = vi.fn(async () => {});
    const messenger = createAgentMessenger(fakeRoster([]), { send });
    await expect(messenger('c1', 'hello')).rejects.toThrow('The agent is no longer in Maestro.');
    expect(send).not.toHaveBeenCalled();
  });

  it('never starts a terminal agent that is not running', async () => {
    const send = vi.fn(async () => {});
    const messenger = createAgentMessenger(fakeRoster([agent({ sessionActive: false })]), {
      send,
    });
    await expect(messenger('c1', 'hello')).rejects.toThrow('The agent is not running.');
    expect(send).not.toHaveBeenCalled();
  });

  it('waits while the agent is at a permission prompt, then sends', async () => {
    const entry = agent({ status: 'awaiting-input', notificationType: 'permission_prompt' });
    const entries = [entry];
    const send = vi.fn(async () => {});
    let clock = 0;
    const sleep = vi.fn(async (ms: number) => {
      clock += ms;
      // The developer answers the prompt during the second wait.
      if (sleep.mock.calls.length === 2) entries[0] = agent({ status: 'working' });
    });
    const messenger = createAgentMessenger(fakeRoster(entries), {
      send,
      sleep,
      now: () => clock,
    });
    await messenger('c1', 'hello');
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledWith(2_000);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('gives up when the agent stays at a prompt past the wait', async () => {
    const send = vi.fn(async () => {});
    let clock = 0;
    const messenger = createAgentMessenger(
      fakeRoster([agent({ status: 'awaiting-input', notificationType: 'elicitation_dialog' })]),
      {
        send,
        sleep: async (ms) => {
          clock += ms;
        },
        now: () => clock,
        waitMs: 10_000,
      }
    );
    await expect(messenger('c1', 'hello')).rejects.toThrow(
      'The agent stayed at a prompt that needs the developer.'
    );
    expect(send).not.toHaveBeenCalled();
    expect(clock).toBe(10_000);
  });

  it('turns a held delivery into its reason sentence', async () => {
    const send = vi.fn(async () => {
      throw new DeliveryHeldError('typing', 'Logo');
    });
    const messenger = createAgentMessenger(fakeRoster([agent()]), { send });
    await expect(messenger('c1', 'hello')).rejects.toThrow(
      'You kept typing in Logo, so the message was not delivered.'
    );
  });

  it('gives a sentence for a failure without a message', async () => {
    const send = vi.fn(async () => {
      throw new Error('');
    });
    const messenger = createAgentMessenger(fakeRoster([agent()]), { send });
    await expect(messenger('c1', 'hello')).rejects.toThrow(
      'The message could not be typed into the agent.'
    );
  });
  it('counts text left in the input box as delivered, so it is not sent twice', async () => {
    const send = vi.fn(async () => {
      // DeliveryLeftUnsentError and CodexNotStartedError carry `pasted: true`.
      throw Object.assign(
        new Error("Left in Logo's input because you were typing there; press Enter when ready."),
        { name: 'DeliveryLeftUnsentError', pasted: true }
      );
    });
    const messenger = createAgentMessenger(fakeRoster([agent()]), { send });
    await expect(messenger('c1', 'hello')).resolves.toBeUndefined();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('delivers when the conversation belongs to the named task and project', async () => {
    const send = vi.fn(async () => {});
    const messenger = createAgentMessenger(fakeRoster([agent()]), { send });
    await messenger('c1', 'hello', { taskId: 't1', projectId: 'p1' });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('refuses a conversation of another task or project', async () => {
    const send = vi.fn(async () => {});
    const messenger = createAgentMessenger(fakeRoster([agent()]), { send });
    await expect(messenger('c1', 'hello', { taskId: 't2' })).rejects.toThrow(
      'That conversation does not belong to this task.'
    );
    await expect(messenger('c1', 'hello', { taskId: 't1', projectId: 'p2' })).rejects.toThrow(
      'That conversation does not belong to this task.'
    );
    expect(send).not.toHaveBeenCalled();
  });
});
