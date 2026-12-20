import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MarkdownShowRequest } from '../contract';

const mocks = vi.hoisted(() => ({
  openMarkdownDoc: vi.fn(),
  toast: Object.assign(vi.fn(), { error: vi.fn() }),
}));

vi.mock('@emdash/ui/react/primitives', () => ({ toast: mocks.toast }));
vi.mock('@core/features/agent-roster/contributions/browser/app-stores', () => ({
  getAgentRosterStore: () => ({ spokenName: () => 'Nova' }),
}));
vi.mock('@core/primitives/logging/browser/logger', () => ({ log: { warn: vi.fn() } }));
vi.mock('./client', () => ({ getMarkdownViewerClient: vi.fn() }));
vi.mock('./open-markdown-doc', () => ({ openMarkdownDoc: mocks.openMarkdownDoc }));

const { handleShowRequest } = await import('./show-request-bridge');

const doc = {
  projectId: 'p1',
  workspaceId: 'ws1',
  taskId: 't1',
  path: '/repo/docs/plan.md',
  title: 'plan.md',
};

function request(present: boolean): MarkdownShowRequest {
  return { id: 'm-1', at: '2026-10-10T00:00:00.000Z', conversationId: 'c1', doc, present };
}

const beside = { surface: 'task', projectId: 'p1', taskId: 't1', navigate: false } as const;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.openMarkdownDoc.mockResolvedValue({ placement: beside, opened: true });
});

describe('handleShowRequest', () => {
  it('opens a presented file at once and tells the agent where', async () => {
    const ack = await handleShowRequest(request(true));

    expect(mocks.openMarkdownDoc).toHaveBeenCalledWith(doc, { reveal: false });
    expect(ack).toEqual({
      outcome: 'opened',
      message: 'Opened plan.md for the developer in a pane beside the agent.',
    });
    expect(mocks.toast).not.toHaveBeenCalled();
  });

  it("leaves a file presented while the developer watches another task in its own task's view, and tells them", async () => {
    mocks.openMarkdownDoc.mockResolvedValue({
      placement: {
        surface: 'task',
        projectId: 'p1',
        taskId: 't1',
        navigate: false,
        elsewhere: true,
      },
      opened: true,
    });
    const ack = await handleShowRequest(request(true));

    expect(ack.outcome).toBe('opened');
    expect(ack.message).toMatch(/in its own task view/);
    const [title, options] = mocks.toast.mock.calls[0] as [
      string,
      { action: { label: string; onClick: () => void } },
    ];
    expect(title).toBe('Nova presented a file');
    expect(options.action.label).toBe('Show');

    options.action.onClick();
    await vi.waitFor(() =>
      expect(mocks.openMarkdownDoc).toHaveBeenLastCalledWith(doc, { reveal: true })
    );
  });

  it('tells the agent the truth when the window did not come up', async () => {
    mocks.openMarkdownDoc.mockResolvedValue({ placement: beside, opened: false });
    expect((await handleShowRequest(request(true))).outcome).toBe('failed');

    mocks.openMarkdownDoc.mockRejectedValue(new Error('store gone'));
    expect(await handleShowRequest(request(true))).toEqual({
      outcome: 'failed',
      message: 'Maestro could not open plan.md.',
    });
  });

  it('only offers a file that was not presented, and opens it when the developer asks', async () => {
    const ack = await handleShowRequest(request(false));

    expect(ack.outcome).toBe('offered');
    expect(mocks.openMarkdownDoc).not.toHaveBeenCalled();
    expect(mocks.toast).toHaveBeenCalledTimes(1);
    const [title, options] = mocks.toast.mock.calls[0] as [
      string,
      { description: string; action: { label: string; onClick: () => void } },
    ];
    expect(title).toBe('Nova has a file for you');
    expect(options.description).toBe('plan.md');
    expect(options.action.label).toBe('Open');

    options.action.onClick();
    await vi.waitFor(() =>
      expect(mocks.openMarkdownDoc).toHaveBeenCalledWith(doc, { reveal: true })
    );
  });
});
