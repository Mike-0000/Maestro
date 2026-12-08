import { reaction } from 'mobx';

type ConversationTabKind = 'conversation' | 'acp-chat';

/** The part of a task's pane layout that gives an arriving conversation its tab. */
export interface ArrivingConversationLayout {
  readonly focusedPane: {
    readonly activeTabId: string | undefined;
    setActiveTab(tabId: string): void;
  };
  isOpen(kind: string, key: string): boolean;
  open(
    kind: ConversationTabKind,
    args: { conversationId: string },
    config: { preview: false }
  ): void;
}

export interface ArrivingConversationsOptions {
  /** The task's conversations, observable: id to its transport type. */
  conversations: () => ReadonlyMap<string, { data: { type?: string } }>;
  /** Conversations this renderer created itself; the code that created them opens their tab. */
  wasCreatedHere: (conversationId: string) => boolean;
  layout: ArrivingConversationLayout;
}

/**
 * Gives a conversation that joins the task after its pane layout was restored a tab, behind the
 * tab in front. Pane layouts are per device, so a chat the brain's conductor (or another viewer)
 * adds only gets a tab in the renderer that made it; every other renderer adds its own here.
 * Conversations already present when this starts, ones this renderer created, and ones already in
 * a tab are left alone. Returns how to stop.
 */
export function openArrivingConversationTabs(options: ArrivingConversationsOptions): () => void {
  let known = new Set(options.conversations().keys());
  return reaction(
    () => [...options.conversations().keys()],
    (ids) => {
      const arrived = ids.filter((id) => !known.has(id));
      known = new Set(ids);
      for (const id of arrived) {
        if (options.wasCreatedHere(id)) continue;
        const conversation = options.conversations().get(id);
        if (!conversation) continue;
        const kind: ConversationTabKind =
          conversation.data.type === 'acp' ? 'acp-chat' : 'conversation';
        if (options.layout.isOpen(kind, id)) continue;
        const pane = options.layout.focusedPane;
        const front = pane.activeTabId;
        options.layout.open(kind, { conversationId: id }, { preview: false });
        if (front && pane.activeTabId !== front) pane.setActiveTab(front);
      }
    }
  );
}
