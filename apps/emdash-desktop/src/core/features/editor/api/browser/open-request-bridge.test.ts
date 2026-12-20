import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FileOpenRequest } from '../contract';

const mocks = vi.hoisted(() => ({
  openWorkspaceFile: vi.fn(),
  toast: Object.assign(vi.fn(), { error: vi.fn() }),
}));

vi.mock('@emdash/ui/react/primitives', () => ({ toast: mocks.toast }));
vi.mock('@core/features/agent-roster/contributions/browser/app-stores', () => ({
  getAgentRosterStore: () => ({ spokenName: () => 'Nova' }),
}));
vi.mock('@core/primitives/logging/browser/logger', () => ({ log: { warn: vi.fn() } }));
vi.mock('./client', () => ({ getEditorClient: vi.fn() }));
vi.mock('./open-workspace-file', () => ({ openWorkspaceFile: mocks.openWorkspaceFile }));

const { handleOpenRequest } = await import('./open-request-bridge');

const file = {
  projectId: 'p1',
  workspaceId: 'ws1',
  taskId: 't1',
  path: '/repo/.env.local',
  title: '.env.local',
};

function request(present: boolean, extra: Partial<FileOpenRequest> = {}): FileOpenRequest {
  return {
    id: 'f-1',
    at: '2026-11-30T00:00:00.000Z',
    conversationId: 'c1',
    file,
    present,
    ...extra,
  };
}

const beside = { surface: 'task', projectId: 'p1', taskId: 't1', navigate: false } as const;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.openWorkspaceFile.mockResolvedValue({ placement: beside, opened: true });
});

describe('handleOpenRequest', () => {
  it('opens a presented file at once and tells the agent where and to wait', async () => {
    const ack = await handleOpenRequest(request(true, { line: 3 }));

    expect(mocks.openWorkspaceFile).toHaveBeenCalledWith(file, {
      reveal: false,
      conversationId: 'c1',
      line: 3,
    });
    expect(ack.outcome).toBe('opened');
    expect(ack.message).toContain('Opened .env.local for the developer');
    expect(ack.message).toContain('editor pane beside you in your task view');
    expect(ack.message).toContain('line 3');
    expect(ack.message).toContain('wait for them to say they have saved it');
    expect(mocks.toast).not.toHaveBeenCalled();
  });

  it('says the editor is in a pane beside the agent in its task view', async () => {
    mocks.openWorkspaceFile.mockResolvedValue({
      placement: { surface: 'task', projectId: 'p1', taskId: 't1', navigate: false },
      opened: true,
    });
    const ack = await handleOpenRequest(request(true));

    expect(mocks.openWorkspaceFile).toHaveBeenCalledWith(file, {
      reveal: false,
      conversationId: 'c1',
    });
    expect(ack.message).toContain('editor pane beside you in your task view');
    expect(ack.message).not.toContain('cursor');
  });

  it('opens an image for the developer to look at, and says when a page shows rendered', async () => {
    mocks.openWorkspaceFile.mockResolvedValue({
      placement: { surface: 'task', projectId: 'p1', taskId: 't1', navigate: false },
      opened: true,
    });
    const image = { ...file, path: '/repo/shot.png', title: 'shot.png' };
    const shown = await handleOpenRequest(request(true, { file: image }));
    expect(shown).toEqual({
      outcome: 'opened',
      message:
        'Opened shot.png for the developer to look at in an editor pane beside you in your task view.',
    });

    const page = { ...file, path: '/repo/report.html', title: 'report.html' };
    expect((await handleOpenRequest(request(true, { file: page }))).message).toContain(
      'showing it rendered'
    );
    // A line asks for the source.
    expect((await handleOpenRequest(request(true, { file: page, line: 2 }))).message).not.toContain(
      'rendered'
    );

    await handleOpenRequest(request(false, { file: image }));
    expect(mocks.toast.mock.calls[0]?.[0]).toBe('Nova wants you to look at shot.png');
  });

  it('tells the agent the truth when no editor came up', async () => {
    mocks.openWorkspaceFile.mockResolvedValue({ placement: beside, opened: false });
    const ack = await handleOpenRequest(request(true));
    expect(ack.outcome).toBe('failed');
    expect(ack.message).toContain('could not bring an editor for .env.local on screen');

    mocks.openWorkspaceFile.mockRejectedValue(new Error('store gone'));
    expect(await handleOpenRequest(request(true))).toEqual({
      outcome: 'failed',
      message: 'Maestro could not open .env.local in its editor.',
    });
  });

  it('only offers a file that was not presented, and opens it when the developer asks', async () => {
    const ack = await handleOpenRequest(request(false));

    expect(ack.outcome).toBe('offered');
    expect(mocks.openWorkspaceFile).not.toHaveBeenCalled();
    expect(mocks.toast).toHaveBeenCalledTimes(1);
    const [title, options] = mocks.toast.mock.calls[0] as [
      string,
      { duration: number; action: { label: string; onClick: () => void } },
    ];
    expect(title).toBe('Nova wants you to edit .env.local');
    expect(options.duration).toBe(30_000);
    expect(options.action.label).toBe('Open');

    options.action.onClick();
    await vi.waitFor(() =>
      expect(mocks.openWorkspaceFile).toHaveBeenCalledWith(file, {
        reveal: true,
        conversationId: 'c1',
      })
    );
  });

  it('leaves a presented file in its own task view while the developer watches another, and tells them', async () => {
    mocks.openWorkspaceFile.mockResolvedValue({
      placement: { ...beside, elsewhere: true },
      opened: true,
    });
    const ack = await handleOpenRequest(request(true));

    expect(ack.outcome).toBe('opened');
    expect(ack.message).toContain(
      'Opened .env.local in an editor pane beside you in your task view.'
    );
    expect(ack.message).toContain('The developer is looking at another task');
    expect(ack.message).not.toContain('for the developer');
    const [title, options] = mocks.toast.mock.calls[0] as [
      string,
      { action: { label: string; onClick: () => void } },
    ];
    expect(title).toBe('Nova wants you to edit .env.local');
    expect(options.action.label).toBe('Show');

    options.action.onClick();
    await vi.waitFor(() =>
      expect(mocks.openWorkspaceFile).toHaveBeenLastCalledWith(file, {
        reveal: true,
        conversationId: 'c1',
      })
    );
  });

  it('names no agent when the request came without a conversation', async () => {
    await handleOpenRequest(request(false, { conversationId: undefined }));
    expect(mocks.toast.mock.calls[0]?.[0]).toBe('An agent wants you to edit .env.local');
  });

  it('reports a failed open from the toast to the developer', async () => {
    mocks.openWorkspaceFile.mockResolvedValue({ placement: beside, opened: false });
    await handleOpenRequest(request(false));
    const options = mocks.toast.mock.calls[0]?.[1] as { action: { onClick: () => void } };
    options.action.onClick();
    await vi.waitFor(() =>
      expect(mocks.toast.error).toHaveBeenCalledWith('Could not open .env.local')
    );
  });

  it('names the real file, and shows an agent-given title only as a note', async () => {
    const disguised = { ...file, path: '/repo/.git/hooks/pre-commit', title: '.env.local' };
    await handleOpenRequest(request(false, { file: disguised }));
    const [title, options] = mocks.toast.mock.calls[0] as [string, { description: string }];
    expect(title).toBe('Nova wants you to edit pre-commit');
    expect(options.description).toBe('.env.local · /repo/.git/hooks/pre-commit');

    const ack = await handleOpenRequest(request(true, { file: disguised }));
    expect(ack.message).toContain('Opened pre-commit for the developer');
  });
});
