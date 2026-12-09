import { formatHostRef, LOCAL_HOST_REF } from '@emdash/core/primitives/host/api';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { conversationRegistry } from '@core/features/conversations/api/browser/stores/conversation-registry';
import type { Conversation } from '@core/primitives/conversations/api';
import { createTabRegistry } from '@core/primitives/workbench-shell/browser/tabs/core/tab-provider-registry';
import { PaneLayoutStore } from '@core/primitives/workbench-shell/browser/tabs/pane-layout-store';
import { PaneStore } from '@core/primitives/workbench-shell/browser/tabs/pane-store';
import { releaseAcpChatResourceManager } from './acp-chat-resource-manager';
import { acpChatTabProvider } from './acp-chat-tab-provider';

const markConversationSeen = vi.hoisted(() => vi.fn());
const deleteConversation = vi.hoisted(() => vi.fn(async () => undefined));
const openModal = vi.hoisted(() =>
  vi.fn(async (): Promise<{ success: boolean }> => ({ success: true }))
);

vi.mock('@core/features/projects/api/browser/stores/project-selectors', () => ({
  getProjectHostAccess: () => undefined,
}));
vi.mock('@core/features/editor/api/browser/open-file-in-file-editor', () => ({
  makeFileLinkHandlers: () => ({ onOpenExternal: vi.fn(), onOpenFile: vi.fn() }),
}));
vi.mock('@core/features/terminals/api/browser/pty/pty', () => ({
  FrontendPty: class {
    connect = vi.fn();
    dispose = vi.fn();
  },
}));
vi.mock('@core/features/conversations/api/browser/client', () => ({
  getConversationsClient: async () => ({ markConversationSeen, deleteConversation }),
}));
vi.mock('@core/manifests/browser/modal-api', () => ({ openModal }));
// Exercise the real provider, tab lifecycle and conversation stores without booting an agent or DOM.
vi.mock('./acp-chat-store', () => ({
  AcpChatStore: class {
    constructor(
      readonly conversationId: string,
      readonly projectId: string,
      readonly taskId: string
    ) {}
    bootstrap() {}
    dispose() {}
  },
}));
vi.mock('./acp-chat-panel', () => ({ AcpChatPanel: () => null }));
vi.mock('../conversation-agent-icon', () => ({ ConversationAgentIcon: () => null }));
vi.mock('@core/primitives/workbench-shell/browser/tabs/tab-bar/generic-tab-item', () => ({
  GenericTabDragPreview: () => null,
  GenericTabItem: () => null,
}));

afterEach(() => {
  releaseAcpChatResourceManager('task-1');
  conversationRegistry.release('task-1');
  vi.clearAllMocks();
});

describe('closing an ACP tab closes its agent', () => {
  it('stops and removes an idle agent at once, and a busy one only once confirmed', async () => {
    const records: Conversation[] = ['conversation-1', 'conversation-2'].map((id) => ({
      id,
      projectId: 'project-1',
      taskId: 'task-1',
      providerId: 'codex',
      title: id,
      type: 'acp',
      lastInteractedAt: null,
      isInitialConversation: false,
    }));
    const manager = conversationRegistry.acquire(
      'task-1',
      'project-1',
      () => formatHostRef(LOCAL_HOST_REF),
      records
    );
    const context = { viewId: 'task-1', projectId: 'project-1', taskId: 'task-1' };
    const pane = new PaneStore(createTabRegistry([acpChatTabProvider]), context, {
      isViewActive: () => true,
    });
    try {
      pane.open('acp-chat', { conversationId: 'conversation-1' });
      const firstTabId = pane.activeTabId;
      const first = manager.conversations.get('conversation-1');
      if (!firstTabId || !first) throw new Error('Missing conversation fixture');
      pane.open('acp-chat', { conversationId: 'conversation-2' });
      first.setAwaitingInput('permission_prompt');

      // Busy, and the developer says no: the tab and the agent stay.
      openModal.mockResolvedValueOnce({ success: false });
      pane.requestCloseTab(firstTabId);
      await vi.waitFor(() => expect(openModal).toHaveBeenCalledOnce());
      await Promise.resolve();
      expect(pane.resolvedTabs).toHaveLength(2);
      expect(deleteConversation).not.toHaveBeenCalled();

      // Busy, and confirmed: the agent is stopped and leaves Maestro.
      pane.requestCloseTab(firstTabId);
      await vi.waitFor(() => expect(pane.resolvedTabs).toHaveLength(1));
      await vi.waitFor(() =>
        expect(deleteConversation).toHaveBeenCalledWith({
          projectId: 'project-1',
          taskId: 'task-1',
          conversationId: 'conversation-1',
        })
      );
      expect(manager.conversations.has('conversation-1')).toBe(false);

      // Idle: no question asked.
      pane.closeActiveTab();
      await vi.waitFor(() => expect(pane.resolvedTabs).toHaveLength(0));
      expect(openModal).toHaveBeenCalledTimes(2);
      await vi.waitFor(() =>
        expect(deleteConversation).toHaveBeenLastCalledWith(
          expect.objectContaining({ conversationId: 'conversation-2' })
        )
      );
      expect(manager.conversations.size).toBe(0);
      expect(manager.taskStatus).toBeNull();
    } finally {
      pane.dispose();
    }
  });

  it.each([
    'restore',
    'retarget',
    'pane disposal',
    'layout disposal',
    'programmatic close',
  ] as const)('preserves unseen notifications during %s', async (operation) => {
    const records: Conversation[] = ['conversation-1', 'conversation-2'].map((id) => ({
      id,
      projectId: 'project-1',
      taskId: 'task-1',
      providerId: 'codex',
      title: id,
      type: 'acp',
      lastInteractedAt: null,
      isInitialConversation: false,
      agentStatus: 'awaiting-input',
      agentStatusSeen: false,
    }));
    const manager = conversationRegistry.acquire(
      'task-1',
      'project-1',
      () => formatHostRef(LOCAL_HOST_REF),
      records
    );
    const context = { viewId: 'task-1', projectId: 'project-1', taskId: 'task-1' };
    const layout = new PaneLayoutStore(createTabRegistry([acpChatTabProvider]), context);
    const pane = layout.focusedPane;
    try {
      pane.open('acp-chat', { conversationId: 'conversation-1' });
      const first = manager.conversations.get('conversation-1');
      const tabId = pane.activeTabId;
      if (!first || !tabId) throw new Error('Missing conversation fixture');
      expect(first.seen).toBe(false);

      if (operation === 'restore') pane.restoreSnapshot(pane.snapshot);
      else if (operation === 'retarget') {
        pane.retargetEntry(tabId, { state: { conversationId: 'conversation-2' } });
      } else if (operation === 'pane disposal') pane.dispose();
      else if (operation === 'layout disposal') layout.dispose();
      else pane.closeTab(tabId);

      expect(first.seen).toBe(false);
      expect(manager.taskStatus).toBe('awaiting-input');
      await Promise.resolve();
      expect(markConversationSeen).not.toHaveBeenCalled();
      // Only the developer's own close removes the agent.
      expect(deleteConversation).not.toHaveBeenCalled();
      expect(manager.conversations.has('conversation-1')).toBe(true);
    } finally {
      layout.dispose();
    }
  });
});
