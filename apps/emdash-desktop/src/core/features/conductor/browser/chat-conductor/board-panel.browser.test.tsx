import '@emdash/ui/style.css';
import { makeAutoObservable } from 'mobx';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import {
  answerBoardCard,
  dismissBoardCard,
  dismissBoardNote,
  emptyBoard,
  putBoardCard,
  putBoardNote,
  readBoardNote,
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

beforeAll(async () => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  // The frame has to hold the 900px board, or a pointer sent to a card's middle misses the page.
  await page.viewport(1000, 800);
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
  read: string[] = [];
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
  dismissNote(key: string) {
    this.board = dismissBoardNote(this.board, key, new Date().toISOString());
  }
  markNoteRead(key: string) {
    this.read.push(key);
    this.board = readBoardNote(this.board, key, new Date().toISOString());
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
    helpers: 2,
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

const SETUP_GUIDE = [
  '## After the merge',
  '',
  '1. Add the redirect URL to the OAuth app.',
  '2. Run the migration:',
  '',
  '```sh',
  `pnpm run db:migrate --env production --really-long-flag ${'x'.repeat(240)}`,
  '```',
  '',
  'Then restart the server.',
].join('\n');

/** A board with no cards and two notes: a guide from the conductor and an answer from Atlas. */
function notesBoard(): ConductorBoard {
  let board = putBoardNote(
    emptyBoard(),
    {
      key: 'setup',
      kind: 'guide',
      title: 'What to set up after the login fix',
      markdown: SETUP_GUIDE,
      chatId: 'c2',
      author: 'conductor',
    },
    ago(300)
  ).board;
  board = putBoardNote(
    board,
    {
      key: 'why',
      kind: 'answer',
      title: 'Why the redirect looped',
      markdown: 'The cookie was set on the **wrong path**, so every visit started over.',
      chatId: 'c2',
      author: 'agent',
    },
    ago(60)
  ).board;
  return board;
}

const noteSheet = (container: HTMLElement, key: string) =>
  container.querySelector<HTMLElement>(`[data-board-note="${key}"]`);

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
  // Wide enough for the score to be ruled: a stave for every chat across the four bars.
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

/** A chat's stave in the score (or its tile, in a narrow pane): the button that opens it. */
const stave = (container: HTMLElement, chatId: string) =>
  container.querySelector<HTMLButtonElement>(`[aria-label="Work"] [data-board-lane="${chatId}"]`);

/** The head of one of the score's four bars, by its name. */
const bar = (container: HTMLElement, name: string) =>
  container.querySelector(`[aria-label="Stages"] [aria-label="${name}"]`);

describe('ConductorBoardPanel', () => {
  it('is one line and the score when nothing needs the developer', () => {
    const { host } = mount(new FakeSession({}));
    const status = host.querySelector('[role="status"]')!;
    expect(status.textContent).toContain('Nothing needs you.');
    // The calm board still says whether anything is moving.
    expect(status.textContent).toContain('1 of 2 agents is working.');
    expect(host.querySelector('[aria-label="Needs you"]')).toBeNull();
    expect(host.querySelector('[aria-label="Updates"]')).toBeNull();
    const work = host.querySelector('[aria-label="Work"]')!;
    expect(work.textContent).toContain('2 helpers');
    // Without a stage from the conductor, an agent at work is in progress and any other stands by.
    expect(stave(host, 'c1')?.textContent).toContain('Zeus');
    expect(stave(host, 'c1')?.dataset.lane).toBe('in_progress');
    expect(stave(host, 'c1')?.textContent).toContain('In progress');
    expect(stave(host, 'c2')?.textContent).toContain('Atlas');
    expect(stave(host, 'c2')?.dataset.lane).toBe('standby');
    expect(stave(host, 'c2')?.textContent).toContain('Standing by');
    // A finished chat with no word from the conductor shows what it reported, with no note to it.
    expect(stave(host, 'c2')?.textContent).toContain('Fixed the login redirect');
    expect(stave(host, 'c2')?.querySelector('[data-board-tile="c2"]')?.textContent).not.toContain(
      'Fixed the login redirect'
    );
    // The bars are ruled over every stave, and one is marked only while work stands on it.
    expect(bar(host, 'In progress')?.hasAttribute('data-occupied')).toBe(true);
    expect(bar(host, 'Finished')?.hasAttribute('data-occupied')).toBe(false);
    expect(bar(host, 'Live')).not.toBeNull();
  });

  it('rules no score while no work stands on a bar: the agents rest on one line', () => {
    const atRest: BoardRow[] = [
      { ...rows[0], live: { label: 'Idle', glyph: 'idle' }, helpers: 0 },
      rows[1],
    ];
    const session = new FakeSession({});
    const { host, calls } = mount(session, { rows: atRest });
    expect(host.querySelector('[role="status"]')?.textContent).toContain('No agent is working.');
    // Nothing to rule the four bars for, and every chat is still there, named and one click away.
    expect(host.querySelector('[aria-label="Stages"]')).toBeNull();
    expect(stave(host, 'c1')?.textContent).toContain('Zeus');
    expect(stave(host, 'c1')?.textContent).toContain('Idle');
    expect(stave(host, 'c2')?.dataset.lane).toBe('standby');
    expect(stave(host, 'c2')?.textContent).toContain('Standing by');
    expect(stave(host, 'c2')?.textContent).toContain('Fixed the login redirect');
    expect(stave(host, 'c2')?.title).toBe('Open Atlas');
    act(() => stave(host, 'c2')!.click());
    expect(calls).toEqual(['open c2']);
    // The conductor places a piece of work: the score is ruled, with that work on its bar.
    act(() => {
      session.board = setBoardProgress(
        session.board,
        'c2',
        'finished',
        'Login redirect fix',
        ago(5)
      );
    });
    expect(bar(host, 'Finished')?.hasAttribute('data-occupied')).toBe(true);
    expect(stave(host, 'c2')?.dataset.lane).toBe('finished');
    expect(stave(host, 'c1')?.dataset.lane).toBe('standby');
  });

  it('does not call the board clear while the conductor waits on an answer in the thread', () => {
    const { host, calls } = mount(
      new FakeSession({ status: { state: 'needs_you', headline: 'Which branch do I push?' } })
    );
    const status = host.querySelector('[role="status"]')!;
    expect(status.textContent).not.toContain('Nothing needs you.');
    expect(status.textContent).toContain('The conductor is waiting on you.');
    expect(status.textContent).toContain('Which branch do I push?');
    act(() => button(host, 'Open chat')!.click());
    expect(calls).toEqual(['thread']);
  });

  it('shows what needs the developer, its notes, and each chat on the bar its work reached', () => {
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
    // The first card is the hero, in ink while it waits; the rest are paper.
    expect(
      [...needs.querySelectorAll('article')].map((item) => item.getAttribute('data-tone'))
    ).toEqual(['ink', 'paper']);
    const work = host.querySelector('[aria-label="Work"]')!;
    expect(bar(host, 'Pushed')).not.toBeNull();
    expect(bar(host, 'Live')).not.toBeNull();
    expect(stave(host, 'c1')?.dataset.lane).toBe('in_progress');
    expect(work.querySelector('[data-board-tile="c1"]')?.textContent).toBe(
      'Board view for the conductor'
    );
    expect(stave(host, 'c2')?.dataset.lane).toBe('finished');
    expect(work.querySelector('[data-board-tile="c2"]')?.textContent).toBe('Login redirect fix');
    expect(bar(host, 'Finished')?.hasAttribute('data-occupied')).toBe(true);
    expect(bar(host, 'Pushed')?.hasAttribute('data-occupied')).toBe(false);
    expect(host.textContent).not.toContain('Nothing needs you.');
  });

  it('answers a decision with one click and marks it until the conductor takes it down', () => {
    const session = new FakeSession({ board: busyBoard() });
    const { host } = mount(session);
    act(() => button(host, 'Push it')!.click());
    expect(session.answers).toEqual([['push', 'Push it']]);
    expect(host.textContent).toContain('You answered “Push it”');
    expect(host.textContent).toContain('The conductor is on it');
    expect(button(host, 'Push it')).toBeUndefined();
    // Answered, the hero is no longer the thing that waits: it turns from ink to paper.
    expect(host.querySelector('[aria-label^="Decision:"]')?.getAttribute('data-tone')).toBe(
      'paper'
    );
  });

  it('takes an answer in the developer’s own words', async () => {
    const session = new FakeSession({ board: busyBoard() });
    const { host } = mount(session);
    const decision = host.querySelector('[aria-label^="Decision:"]')!;
    await userEvent.click(decision.querySelector('input[aria-label="Your answer"]')!);
    await userEvent.keyboard('After the migration is green');
    await userEvent.keyboard('{Enter}');
    expect(session.answers).toEqual([['push', 'After the migration is green']]);
    await vi.waitFor(() =>
      expect(host.textContent).toContain('You answered “After the migration is green”')
    );
  });

  it('dismisses a card and opens a chat from its stave and from a card about it', async () => {
    const session = new FakeSession({ board: busyBoard() });
    const { host, calls } = mount(session);
    const update = host.querySelector('[aria-label="Update: Board view: ready to try"]')!;
    act(() => (update.querySelector('button[aria-label="Dismiss"]') as HTMLButtonElement).click());
    expect(session.board.cards.map((card) => card.key)).not.toContain('note');
    // The note leaves with a short fade, then its zone goes with it.
    await vi.waitFor(() => expect(host.querySelector('[aria-label="Updates"]')).toBeNull());

    expect(stave(host, 'c2')?.title).toBe('Open Atlas');
    act(() => stave(host, 'c2')!.click());
    expect(calls).toEqual(['open c2']);
    const attention = host.querySelector('[aria-label^="Attention:"]')!;
    act(() => button(attention as HTMLElement, 'Zeus')!.click());
    expect(calls).toEqual(['open c2', 'open c1']);

    const decision = host.querySelector('[aria-label^="Decision:"]')!;
    act(() =>
      (decision.querySelector('button[aria-label="Dismiss"]') as HTMLButtonElement).click()
    );
    expect(session.board.cards.map((card) => card.key)).toEqual(['ci']);
  });

  it('lights a chat with the card about it, and lets go when that card is taken down', async () => {
    const session = new FakeSession({ board: busyBoard() });
    const { host } = mount(session);
    const lane = stave(host, 'c1')!;
    const note = host.querySelector('[data-board-tile="c1"]')!;
    const attention = host.querySelector('[aria-label^="Attention:"]')!;
    expect(lane.hasAttribute('data-hot')).toBe(false);
    await userEvent.hover(attention);
    await vi.waitFor(() => expect(lane.hasAttribute('data-hot')).toBe(true));
    expect(note.hasAttribute('data-hot')).toBe(true);
    expect(attention.hasAttribute('data-hot')).toBe(true);
    // The card goes from under the pointer, which never leaves it: the stave must not stay lit.
    act(() => session.dismissCard('ci'));
    await vi.waitFor(() => expect(lane.hasAttribute('data-hot')).toBe(false));
    expect(note.hasAttribute('data-hot')).toBe(false);
  });

  it('keeps the focus on the board when an answer or a dismissal takes away what held it', async () => {
    const session = new FakeSession({ board: busyBoard() });
    const { host } = mount(session);
    const dismissOn = (prefix: string) =>
      host.querySelector<HTMLButtonElement>(
        `[aria-label^="${prefix}"] button[aria-label="Dismiss"]`
      )!;
    // The key that was pressed is gone with the answer: the focus is on what was answered.
    await userEvent.click(button(host, 'Push it')!);
    await vi.waitFor(() => expect(document.activeElement?.textContent).toContain('You answered'));
    expect(host.contains(document.activeElement)).toBe(true);
    // A dismissed card hands the focus to the card after it, and the last one to the composer.
    await userEvent.click(dismissOn('Decision:'));
    await vi.waitFor(() =>
      expect(document.activeElement?.getAttribute('aria-label')).toBe(
        'Attention: Zeus hit a failing migration test'
      )
    );
    await userEvent.click(dismissOn('Attention:'));
    await vi.waitFor(() =>
      expect(document.activeElement?.getAttribute('aria-label')).toBe(
        'Update: Board view: ready to try'
      )
    );
    await userEvent.click(dismissOn('Update:'));
    await vi.waitFor(() => expect(document.activeElement?.tagName).toBe('TEXTAREA'));
    expect(session.board.cards).toEqual([]);
  });

  it('leaves the focus alone when a card is taken down from elsewhere', () => {
    const session = new FakeSession({ board: busyBoard() });
    const { host } = mount(session);
    const held = stave(host, 'c2')!;
    act(() => held.focus());
    // The button is pressed without the focus being on its card (as a script would).
    act(() =>
      host
        .querySelector<HTMLButtonElement>('[aria-label^="Update:"] button[aria-label="Dismiss"]')!
        .click()
    );
    expect(document.activeElement).toBe(held);
  });

  it('lights the chat a note is about while the keyboard is on the note', () => {
    const board = putBoardCard(
      emptyBoard(),
      { key: 'half', kind: 'update', title: 'Zeus is half way', chatId: 'c1' },
      ago(30)
    ).board;
    const { host } = mount(new FakeSession({ board }));
    const onNote = host.querySelector<HTMLButtonElement>(
      '[aria-label^="Update:"] button[aria-label="Dismiss"]'
    )!;
    expect(stave(host, 'c1')?.hasAttribute('data-hot')).toBe(false);
    act(() => onNote.focus());
    expect(stave(host, 'c1')?.hasAttribute('data-hot')).toBe(true);
    act(() => onNote.blur());
    expect(stave(host, 'c1')?.hasAttribute('data-hot')).toBe(false);
  });

  it('goes back to the clear board when the last card is dismissed', async () => {
    let board = putBoardCard(
      emptyBoard(),
      { key: 'ci', kind: 'attention', title: 'A test fails on main', chatId: null },
      ago(60)
    ).board;
    board = setBoardProgress(board, 'c2', 'live', 'Login redirect fix', ago(30));
    const session = new FakeSession({ board });
    const { host } = mount(session);
    expect(stave(host, 'c2')?.dataset.lane).toBe('live');
    expect(bar(host, 'Live')?.hasAttribute('data-occupied')).toBe(true);
    act(() => (host.querySelector('button[aria-label="Dismiss"]') as HTMLButtonElement).click());
    await vi.waitFor(() => expect(host.querySelector('[aria-label="Needs you"]')).toBeNull());
    expect(host.querySelector('[role="status"]')?.textContent).toContain('Nothing needs you.');
  });

  it("shows the developer's last message and the conductor's answer over the composer", () => {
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

  it('opens up a long answer so it can be read in full, and folds it again', async () => {
    const long = Array.from({ length: 30 }, (_, i) => `Paragraph ${i + 1} of the answer.`).join(
      '\n\n'
    );
    const session = new FakeSession({
      entries: [
        { kind: 'developer', id: 'd1', at: ago(60), text: 'Walk me through it.' },
        { kind: 'conductor', id: 'c1', at: ago(50), text: long },
      ],
    });
    const { host } = mount(session);
    const answer = host.querySelector<HTMLElement>('[data-testid="conductor-answer"]')!;
    await vi.waitFor(() => expect(button(host, 'Read the whole answer')).toBeTruthy());
    const folded = answer.clientHeight;
    act(() => button(host, 'Read the whole answer')!.click());
    await vi.waitFor(() => expect(answer.clientHeight).toBeGreaterThan(folded));
    expect(answer.textContent).toContain('Paragraph 30 of the answer.');
    act(() => button(host, 'Show less')!.click());
    expect(button(host, 'Read the whole answer')).toBeTruthy();
  });

  it('offers no opening up for a short answer', () => {
    const session = new FakeSession({
      entries: [
        { kind: 'developer', id: 'd1', at: ago(60), text: 'Pushed?' },
        { kind: 'conductor', id: 'c1', at: ago(50), text: 'Yes.' },
      ],
    });
    const { host } = mount(session);
    expect(button(host, 'Read the whole answer')).toBeFalsy();
  });

  it('says why nothing new reaches the board when the conductor cannot run', () => {
    const { host } = mount(new FakeSession({ board: busyBoard() }), { ready: false });
    expect(host.textContent).toContain('The conductor has no API key');
    expect(button(host, 'Open settings')).toBeDefined();
    // An answer would have nowhere to go: the choices are there to read, not to press.
    expect(button(host, 'Push it')?.disabled).toBe(true);
    expect(host.querySelector('input[aria-label="Your answer"]')).toBeNull();
  });

  it('makes every chat a tile with a stave of its own when the pane is narrow', () => {
    const session = new FakeSession({ board: busyBoard() });
    const calls: string[] = [];
    const pane = document.createElement('div');
    host = pane;
    pane.className = 'emdark surface-paper bg-surface';
    pane.style.width = '420px';
    pane.style.height = '700px';
    document.body.appendChild(pane);
    root = createRoot(pane);
    act(() =>
      root!.render(
        <ConductorBoardPanel
          session={session as unknown as ChatConductorSession}
          ready
          enabled
          autoFocus={false}
          rows={rows}
          onOpenChat={(id) => calls.push(`open ${id}`)}
          onShowThread={() => {}}
        />
      )
    );
    // No bars ruled across the board: every tile says its own stage.
    expect(pane.querySelector('[aria-label="Stages"]')).toBeNull();
    expect(stave(pane, 'c2')?.querySelector('[title="Stage: Finished"]')?.textContent).toBe(
      'Finished'
    );
    expect(stave(pane, 'c1')?.querySelector('[title="Stage: In progress"]')).not.toBeNull();
    expect(stave(pane, 'c1')?.title).toBe('Open Zeus');
    act(() => stave(pane, 'c1')!.click());
    expect(calls).toEqual(['open c1']);
  });

  it('shows no shelf of notes while the board has none', () => {
    const { host } = mount(new FakeSession({ board: busyBoard() }));
    expect(host.querySelector('[aria-label="Notes"]')).toBeNull();
    expect(host.querySelector('[data-board-note]')).toBeNull();
  });

  it('keeps notes on a shelf under a clear board, newest first, with what and whose they are', () => {
    const { host } = mount(new FakeSession({ board: notesBoard() }));
    // Notes are read at leisure: they never make the board say something needs the developer.
    expect(host.querySelector('[role="status"]')?.textContent).toContain('Nothing needs you.');
    const shelf = host.querySelector('[aria-label="Notes"]')!;
    expect(shelf.textContent).toContain('2 new');
    const sheets = [...shelf.querySelectorAll('article')].map((item) =>
      item.getAttribute('aria-label')
    );
    expect(sheets).toEqual([
      'Answer: Why the redirect looped',
      'Guide: What to set up after the login fix',
    ]);
    const answer = noteSheet(host, 'why')!;
    expect(answer.textContent).toContain('From Atlas');
    expect(answer.textContent).toContain('1m ago');
    expect(answer.hasAttribute('data-unread')).toBe(true);
    const guide = noteSheet(host, 'setup')!;
    expect(guide.textContent).toContain('Conductor · about Atlas');
    // Folded, the sheet shows only the start of the note, and nothing in it can be pressed.
    expect(guide.querySelector('[data-testid="board-note-body"]')).toBeNull();
    expect(guide.querySelector('[inert]')?.textContent).toContain('After the merge');
  });

  it('opens a note to its full text and marks it read, and folds it again on Escape', async () => {
    const session = new FakeSession({ board: notesBoard() });
    const { host } = mount(session);
    const opener = noteSheet(host, 'setup')!.querySelector<HTMLButtonElement>(
      'button[aria-expanded="false"]'
    )!;
    await userEvent.click(opener);
    const body = await vi.waitFor(() => {
      const found = noteSheet(host, 'setup')?.querySelector<HTMLElement>(
        '[data-testid="board-note-body"]'
      );
      expect(found).toBeTruthy();
      return found!;
    });
    expect(body.querySelector('h2')?.textContent).toBe('After the merge');
    expect(body.querySelectorAll('ol > li')).toHaveLength(2);
    const pre = body.querySelector('pre')!;
    expect(pre.textContent).toContain('pnpm run db:migrate --env production');
    // The long command scrolls inside its well instead of widening the sheet.
    const sheet = noteSheet(host, 'setup')!;
    expect(pre.scrollWidth).toBeGreaterThan(pre.clientWidth);
    expect(sheet.scrollWidth).toBeLessThanOrEqual(sheet.clientWidth + 1);
    expect(session.read).toEqual(['setup']);
    expect(sheet.hasAttribute('data-unread')).toBe(false);
    expect(host.querySelector('[aria-label="Notes"]')?.textContent).toContain('1 new');
    // Escape folds it and leaves the focus on the note's title.
    const toggle = sheet.querySelector<HTMLButtonElement>('button[aria-expanded="true"]')!;
    act(() => toggle.focus());
    await userEvent.keyboard('{Escape}');
    await vi.waitFor(() =>
      expect(noteSheet(host, 'setup')?.querySelector('[data-testid="board-note-body"]')).toBeNull()
    );
    expect(document.activeElement?.getAttribute('aria-expanded')).toBe('false');
    // Opening a note already read does not mark it again.
    await userEvent.click(button(noteSheet(host, 'setup')!, 'What to set up after the login fix')!);
    await vi.waitFor(() => expect(button(noteSheet(host, 'setup')!, 'Show less')).toBeDefined());
    expect(session.read).toEqual(['setup']);
  });

  it('takes a note off when the developer is done with it, handing on the focus', async () => {
    const session = new FakeSession({ board: notesBoard() });
    const { host } = mount(session);
    await userEvent.click(noteSheet(host, 'why')!.querySelector('button[aria-label="Done"]')!);
    expect(session.board.notes.map((note) => note.key)).toEqual(['setup']);
    await vi.waitFor(() => expect(noteSheet(host, 'why')).toBeNull());
    expect(document.activeElement).toBe(noteSheet(host, 'setup'));
    // The last note, opened, goes from its own Done: the shelf goes and the composer has the focus.
    await userEvent.click(button(noteSheet(host, 'setup')!, 'What to set up after the login fix')!);
    await vi.waitFor(() => expect(button(noteSheet(host, 'setup')!, 'Done')).toBeDefined());
    await userEvent.click(button(noteSheet(host, 'setup')!, 'Done')!);
    expect(session.board.notes).toEqual([]);
    await vi.waitFor(() => expect(host.querySelector('[aria-label="Notes"]')).toBeNull());
    expect(document.activeElement?.tagName).toBe('TEXTAREA');
    expect(host.querySelector('[role="status"]')?.textContent).toContain('Nothing needs you.');
  });
});
