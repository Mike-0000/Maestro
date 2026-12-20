import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentRosterStore } from '@core/features/agent-roster/api/browser/stores/agent-roster-store';

const mocks = vi.hoisted(() => ({
  checkFile: vi.fn(),
  openWorkspaceFile: vi.fn(),
  provisioned: { workspaceId: 'ws1' } as { workspaceId: string } | null,
}));

vi.mock('@core/features/editor/api/browser/client', () => ({
  getEditorClient: async () => ({ checkFile: mocks.checkFile }),
}));
vi.mock('@core/features/editor/api/browser/open-workspace-file', () => ({
  openWorkspaceFile: mocks.openWorkspaceFile,
}));
vi.mock('@core/features/tasks/api/browser/task-state/task-selectors', () => ({
  getTaskStore: () => ({}),
  asProvisioned: () => mocks.provisioned,
}));

const { createTaskFilePort } = await import('./file-port');

const ENTRY = { conversationId: 'conv-1', taskId: 't1', projectId: 'p1' };
const roster = {
  entries: [ENTRY],
  entry: (id: string) => (id === ENTRY.conversationId ? ENTRY : undefined),
} as unknown as AgentRosterStore;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.provisioned = { workspaceId: 'ws1' };
  mocks.checkFile.mockResolvedValue({
    success: true,
    data: { path: '/repo/.env.local', name: '.env.local', created: true },
  });
  mocks.openWorkspaceFile.mockResolvedValue({
    placement: {
      surface: 'task',
      projectId: 'p1',
      taskId: 't1',
      navigate: false,
      elsewhere: false,
    },
    opened: true,
  });
});

describe('createTaskFilePort', () => {
  it("checks the path against the task's workspace, then opens it beside the chat", async () => {
    const port = createTaskFilePort(roster, 't1');
    const said = await port.open({
      conversationId: 'conv-1',
      path: '.env.local',
      line: 4,
      create: true,
    });

    expect(mocks.checkFile).toHaveBeenCalledWith({
      projectId: 'p1',
      workspaceId: 'ws1',
      path: '.env.local',
      create: true,
    });
    expect(mocks.openWorkspaceFile).toHaveBeenCalledWith(
      {
        projectId: 'p1',
        workspaceId: 'ws1',
        taskId: 't1',
        path: '/repo/.env.local',
        title: '.env.local',
      },
      { line: 4 }
    );
    expect(said).toContain(
      "Opened .env.local for the developer in an editor pane in the agent's task view"
    );
    expect(said).toContain('line 4');
    expect(said).toContain('created empty');
    expect(said).toContain('never ask them to tell you or paste the values');
  });

  it("throws the main process's reason when the path is refused", async () => {
    mocks.checkFile.mockResolvedValue({
      success: false,
      error: { code: 'outside-roots', message: 'That file is outside the workspace.' },
    });
    const port = createTaskFilePort(roster, 't1');
    await expect(port.open({ conversationId: 'conv-1', path: '/etc/passwd' })).rejects.toThrow(
      'That file is outside the workspace.'
    );
    expect(mocks.openWorkspaceFile).not.toHaveBeenCalled();
  });

  it('throws when no editor came up, and when the task has no workspace yet', async () => {
    mocks.openWorkspaceFile.mockResolvedValue({
      placement: {
        surface: 'task',
        projectId: 'p1',
        taskId: 't1',
        navigate: false,
        elsewhere: false,
      },
      opened: false,
    });
    const port = createTaskFilePort(roster, 't1');
    await expect(port.open({ conversationId: 'conv-1', path: '.env' })).rejects.toThrow(
      'could not bring an editor for .env.local on screen'
    );

    mocks.provisioned = null;
    await expect(port.open({ conversationId: 'conv-1', path: '.env' })).rejects.toThrow(
      'not ready yet'
    );
  });
});
