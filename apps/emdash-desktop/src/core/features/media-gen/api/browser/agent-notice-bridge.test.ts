import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentNotice } from '../contract';

const mocks = vi.hoisted(() => ({
  messenger: undefined as
    | ((conversationId: string, text: string, target?: object) => Promise<void>)
    | undefined,
  reportAgentNotice: vi.fn(),
}));

vi.mock('@core/features/conductor/api/browser/agent-message-seam', () => ({
  agentMessenger: () => mocks.messenger,
}));
vi.mock('@core/primitives/logging/browser/logger', () => ({ log: { warn: vi.fn() } }));
vi.mock('./client', () => ({ getMediaGenClient: vi.fn() }));

const { deliverAgentNotice } = await import('./agent-notice-bridge');

const notice: AgentNotice = {
  id: 'n-1',
  at: '2026-12-18T00:00:00.000Z',
  conversationId: 'c1',
  projectId: 'p1',
  taskId: 't1',
  kind: 'feedback',
  text: '[Maestro media review r1] 2 liked',
};

const client = { reportAgentNotice: mocks.reportAgentNotice };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.messenger = undefined;
  mocks.reportAgentNotice.mockResolvedValue({ recorded: true });
});

describe('deliverAgentNotice', () => {
  it('leaves the notice alone on a page without a messenger', async () => {
    await deliverAgentNotice(client, notice);

    expect(mocks.reportAgentNotice).not.toHaveBeenCalled();
  });

  it('types the notice into its agent and reports it delivered', async () => {
    const messenger = vi.fn().mockResolvedValue(undefined);
    mocks.messenger = messenger;
    await deliverAgentNotice(client, notice);

    expect(messenger).toHaveBeenCalledWith('c1', '[Maestro media review r1] 2 liked', {
      taskId: 't1',
      projectId: 'p1',
    });
    expect(mocks.reportAgentNotice).toHaveBeenCalledWith({ id: 'n-1', delivered: true });
  });

  it('reports a rejected delivery with its reason', async () => {
    mocks.messenger = vi.fn().mockRejectedValue(new Error('The agent was closed.'));
    await deliverAgentNotice(client, notice);

    expect(mocks.reportAgentNotice).toHaveBeenCalledWith({
      id: 'n-1',
      delivered: false,
      detail: 'The agent was closed.',
    });
  });

  it('survives a report that fails', async () => {
    mocks.messenger = vi.fn().mockResolvedValue(undefined);
    mocks.reportAgentNotice.mockRejectedValue(new Error('gone'));

    await expect(deliverAgentNotice(client, notice)).resolves.toBeUndefined();
  });
});
