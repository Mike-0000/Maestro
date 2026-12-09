import '@emdash/ui/style.css';
import { makeAutoObservable } from 'mobx';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  answerBoardCard,
  dismissBoardCard,
  emptyBoard,
  putBoardCard,
  setBoardProgress,
  type ConductorBoard,
} from '../../api/chat-conductor/board';
import type { ConductorImage } from '../../api/chat-conductor/images';
import type { ChatConductorEntry, ChatConductorStatus } from '../../api/chat-conductor/thread';
import { ConductorBoardPanel, type ConductorBoardPanelProps } from './board-panel';
import type { ChatConductorSession } from './session';
import type { BoardRow } from './view/board-view';

vi.mock('@core/primitives/navigation/browser/navigation-selectors', () => ({
  getNavigation: () => ({ navigate: () => {} }),
}));
vi.mock('@core/features/settings/contributions/views', () => ({
  settingsViewDef: (params: unknown) => ({ view: 'settings', params }),
}));
vi.mock('@core/primitives/external-links/browser', () => ({
  useMarkdownLinkOpener: () => () => {},
}));
vi.mock('../hud/hud-clearance', () => ({ useHudClearance: () => 0 }));

beforeAll(() => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

const NOW = Date.now();
const ago = (seconds: number) => new Date(NOW - seconds * 1_000).toISOString();

class FakeSession {
  entries: ChatConductorEntry[] = [];
  status: ChatConductorStatus | null = null;
  board: ConductorBoard = emptyBoard();
  busy = false;
  activity: string | null = null;
  loaded = true;
  draft = '';
  images: ConductorImage[] = [];
  sent: string[] = [];
  answers: [string, string][] = [];
  constructor(init: Partial<FakeSession>) {
    Object.assign(this, init);
    makeAutoObservable(this);
  }
  send(text: string) {
    this.sent.push(text);
  }
  setDraft(text: string) {
    this.draft = text;
  }
  addImages() {}
  removeImage() {}
  clearImages() {}
  dismissCard(key: string) {
    this.board = dismissBoardCard(this.board, key, new Date().toISOString());
  }
  answerCard(key: string, answer: string) {
    this.answers.push([key, answer]);
    this.board = answerBoardCard(this.board, key, answer);
  }
}

const rows: BoardRow[] = [
  {
    chatId: 'c1',
    name: 'Zeus',
    providerLabel: 'Claude',
    live: { label: 'Working', glyph: 'working' },
    summary: null,
  },
  {
    chatId: 'c2',
    name: 'Atlas',
    providerLabel: 'Codex',
    live: { label: 'Done', glyph: 'done' },
    summary: 'Fixed the login redirect',
  },
];

function busyBoard(): ConductorBoard {
  let board = putBoardCard(
    emptyBoard(),
    {
      key: 'push',
      kind: 'decision',
      title: 'Push the login fix to the update feed?',
      body: 'Atlas finished and its tests pass. Pushing publishes it to every install.',
      chatId: 'c2',
      options: ['Push it', 'Hold'],
    },
    ago(120)
  ).board;
  board = putBoardCard(
    board,
    {
      key: 'ci',
      kind: 'attention',
      title: 'Zeus hit a failing migration test',
      chatId: 'c1',
    },
    ago(60)
  ).board;
  board = putBoardCard(
    board,
    { key: 'note', kind: 'update', title: 'Board view: ready to try', chatId: null },
    ago(30)
  ).board;
  board = setBoardProgress(board, 'c1', 'in_progress', 'Board view for the conductor', ago(30));
  board = setBoardProgress(board, 'c2', 'finished', 'Login redirect fix', ago(30));
  return board;
}

let root: Root | null = null;
let host: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

function mount(
  session: FakeSession,
  props: Partial<Omit<ConductorBoardPanelProps, 'session'>> = {}
): { calls: string[]; host: HTMLDivElement } {
  const calls: string[] = [];
  host = document.createElement('div');
  host.className = 'emdark surface-paper bg-surface';
  host.style.width = '900px';
  host.style.height = '700px';
  document.body.appendChild(host);
  root = createRoot(host);
  act(() =>
    root!.render(
      <ConductorBoardPanel
        session={session as unknown as ChatConductorSession}
        ready
        enabled
        autoFocus={false}
        rows={rows}
        onOpenChat={(id) => calls.push(`open ${id}`)}
        onShowThread={() => calls.push('thread')}
        {...props}
      />
    )
  );
  return { calls, host };
}

const button = (container: HTMLElement, name: string) =>
  [...container.querySelectorAll('button')].find(
    (candidate) => candidate.textContent?.trim() === name
  );

describe('ConductorBoardPanel', () => {
  it('is one quiet line and the work rows when nothing needs the developer', () => {
    const { host } = mount(new FakeSession({}));
    expect(host.textContent).toContain('Nothing needs you.');
    expect(host.querySelector('[aria-label="Needs you"]')).toBeNull();
    const work = host.querySelector('[aria-label="Work"]')!;
    expect(work.textContent).toContain('Zeus');
    expect(work.textContent).toContain('Atlas');
    // A finished chat with no word from the conductor shows what it reported.
    expect(work.textContent).toContain('Fixed the login redirect');
  });

  it('shows what needs the developer first, then updates, then the rows with their stage', () => {
    const session = new FakeSession({ board: busyBoard() });
    const { host } = mount(session);
    const needs = host.querySelector('[aria-label="Needs you"]')!;
    const articles = [...needs.querySelectorAll('article')].map((item) =>
      item.getAttribute('aria-label')
    );
    expect(articles).toEqual([
      'Decision: Push the login fix to the update feed?',
      'Attention: Zeus hit a failing migration test',
    ]);
    expect(host.querySelector('[aria-label="Updates"]')?.textContent).toContain(
      'Board view: ready to try'
    );
    const work = host.querySelector('[aria-label="Work"]')!.textContent ?? '';
    expect(work).toContain('Board view for the conductor');
    expect(work).toContain('In progress');
    expect(work).toContain('Finished');
    expect(host.textContent).not.toContain('Nothing needs you.');
  });

  it('answers a decision with one click and marks it until the conductor takes it down', () => {
    const session = new FakeSession({ board: busyBoard() });
    const { host } = mount(session);
    act(() => button(host, 'Push it')!.click());
    expect(session.answers).toEqual([['push', 'Push it']]);
    expect(host.textContent).toContain('You answered “Push it”');
    expect(button(host, 'Push it')).toBeUndefined();
  });

  it('dismisses a card and opens a chat from its row', () => {
    const session = new FakeSession({ board: busyBoard() });
    const { host, calls } = mount(session);
    const update = host.querySelector('[aria-label="Update: Board view: ready to try"]')!;
    act(() => (update.querySelector('button[aria-label="Dismiss"]') as HTMLButtonElement).click());
    expect(session.board.cards.map((card) => card.key)).not.toContain('note');
    expect(host.querySelector('[aria-label="Updates"]')).toBeNull();

    act(() => (host.querySelector('button[title="Open Atlas"]') as HTMLButtonElement).click());
    expect(calls).toContain('open c2');
  });

  it("shows the developer's last message and the conductor's answer under the board", () => {
    const session = new FakeSession({
      entries: [
        { kind: 'developer', id: 'd1', at: ago(60), text: 'Is the fix pushed?' },
        { kind: 'conductor', id: 'c1', at: ago(50), text: 'Not yet: it waits on your **go**.' },
      ],
    });
    const { host, calls } = mount(session);
    const exchange = host.querySelector('[aria-label="Your last message"]')!;
    expect(exchange.textContent).toContain('Is the fix pushed?');
    expect(exchange.textContent).toContain('it waits on your go.');
    act(() => button(host, 'Open chat')!.click());
    expect(calls).toEqual(['thread']);
  });

  it('says why nothing new reaches the board when the conductor cannot run', () => {
    const { host } = mount(new FakeSession({}), { ready: false });
    expect(host.textContent).toContain('The conductor has no API key');
  });
});
