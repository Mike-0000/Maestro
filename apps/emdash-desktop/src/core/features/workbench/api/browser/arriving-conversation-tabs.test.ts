import { observable, runInAction } from 'mobx';
import { afterEach, describe, expect, it } from 'vitest';
import {
  openArrivingConversationTabs,
  type ArrivingConversationLayout,
} from './arriving-conversation-tabs';

type Tab = { tabId: string; kind: string; key: string };

function fakeLayout(initial: Tab[] = [], active?: string) {
  const tabs = [...initial];
  const pane = {
    activeTabId: active as string | undefined,
    setActiveTab(tabId: string) {
      pane.activeTabId = tabId;
    },
  };
  const layout: ArrivingConversationLayout = {
    focusedPane: pane,
    isOpen: (kind, key) => tabs.some((tab) => tab.kind === kind && tab.key === key),
    open: (kind, { conversationId }) => {
      const tabId = `tab-${conversationId}`;
      tabs.push({ tabId, kind, key: conversationId });
      pane.activeTabId = tabId;
    },
  };
  return { layout, tabs, pane };
}

const stops: (() => void)[] = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

function start(
  layout: ArrivingConversationLayout,
  createdHere: ReadonlySet<string> = new Set(),
  initial: [string, string?][] = [['c1']]
) {
  const conversations = observable.map<string, { data: { type?: string } }>(
    initial.map(([id, type]) => [id, { data: { type } }])
  );
  stops.push(
    openArrivingConversationTabs({
      conversations: () => conversations,
      wasCreatedHere: (id) => createdHere.has(id),
      layout,
    })
  );
  const add = (id: string, type?: string) =>
    runInAction(() => conversations.set(id, { data: { type } }));
  return { conversations, add };
}

describe('openArrivingConversationTabs', () => {
  it('opens a tab behind the front one for a conversation another renderer added', () => {
    const { layout, tabs, pane } = fakeLayout(
      [{ tabId: 'front', kind: 'conversation', key: 'c1' }],
      'front'
    );
    const { add } = start(layout);
    add('c2');
    expect(tabs.map((tab) => [tab.kind, tab.key])).toEqual([
      ['conversation', 'c1'],
      ['conversation', 'c2'],
    ]);
    expect(pane.activeTabId).toBe('front');
  });

  it('opens an ACP conversation as an acp-chat tab', () => {
    const { layout, tabs } = fakeLayout();
    const { add } = start(layout);
    add('c2', 'acp');
    expect(tabs).toEqual([{ tabId: 'tab-c2', kind: 'acp-chat', key: 'c2' }]);
  });

  it('leaves conversations this renderer created, present at start, or already in a tab', () => {
    const { layout, tabs } = fakeLayout([{ tabId: 't3', kind: 'conversation', key: 'c3' }]);
    const { add, conversations } = start(layout, new Set(['c2']));
    add('c2');
    add('c3');
    expect(tabs.map((tab) => tab.key)).toEqual(['c3']);
    expect(conversations.size).toBe(3);
  });

  it('opens a conversation again only when it arrives again after leaving', () => {
    const { layout, tabs } = fakeLayout();
    const { add, conversations } = start(layout);
    add('c2');
    tabs.splice(0);
    runInAction(() => conversations.delete('c2'));
    add('c2');
    expect(tabs.map((tab) => tab.key)).toEqual(['c2']);
  });
});
