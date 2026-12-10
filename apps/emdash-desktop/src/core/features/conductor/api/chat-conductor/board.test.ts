import { describe, expect, it } from 'vitest';
import {
  answerBoardCard,
  BOARD_LIMITS,
  boardContextLines,
  boardSchema,
  dismissBoardCard,
  dismissBoardNote,
  dropBoardChat,
  emptyBoard,
  mapBoardText,
  normalizeCardKey,
  putBoardCard,
  putBoardNote,
  readBoardNote,
  removeBoardCards,
  removeBoardNotes,
  restartBoardChat,
  setBoardProgress,
  sortedBoardCards,
  sortedBoardNotes,
  type ConductorBoard,
} from './board';
import { conductorTaskThreadSchema, emptyTaskThread } from './thread';

const T1 = '2026-12-08T10:00:00.000Z';
const T2 = '2026-12-08T10:05:00.000Z';

function withCard(
  board: ConductorBoard,
  key: string,
  kind: 'decision' | 'attention' | 'update' = 'update',
  now = T1
): ConductorBoard {
  return putBoardCard(board, { key, kind, title: `Card ${key}`, chatId: null }, now).board;
}

describe('board', () => {
  it('puts a card first and replaces one with the same key in place', () => {
    let board = withCard(emptyBoard(), 'a');
    board = withCard(board, 'b');
    expect(board.cards.map((card) => card.key)).toEqual(['b', 'a']);

    const put = putBoardCard(
      board,
      { key: 'A', kind: 'decision', title: 'Push it?', chatId: 'c1', options: ['Yes', 'No'] },
      T2
    );
    expect(put.replaced).toBe(true);
    expect(put.board.cards.map((card) => card.key)).toEqual(['b', 'a']);
    expect(put.board.cards[1]).toMatchObject({
      kind: 'decision',
      title: 'Push it?',
      chatId: 'c1',
      options: ['Yes', 'No'],
      createdAt: T1,
      updatedAt: T2,
    });
  });

  it('keeps options only on decisions and cuts long text', () => {
    const put = putBoardCard(
      emptyBoard(),
      {
        key: 'x',
        kind: 'update',
        title: 't'.repeat(500),
        body: 'b'.repeat(2_000),
        chatId: null,
        options: ['ignored'],
      },
      T1
    );
    const card = put.board.cards[0]!;
    expect(card.options).toEqual([]);
    expect(card.title.length).toBeLessThanOrEqual(BOARD_LIMITS.titleChars);
    expect(card.body!.length).toBeLessThanOrEqual(BOARD_LIMITS.bodyChars);
  });

  it('evicts the oldest update first when the board is full', () => {
    let board = withCard(emptyBoard(), 'decide', 'decision', '2026-12-08T09:00:00.000Z');
    for (let index = 0; index < BOARD_LIMITS.cards - 1; index++) {
      board = withCard(board, `u${index}`, 'update', `2026-12-08T10:0${index}:00.000Z`);
    }
    const put = putBoardCard(board, { key: 'new', kind: 'update', title: 'New', chatId: null }, T2);
    expect(put.evicted?.key).toBe('u0');
    expect(put.board.cards).toHaveLength(BOARD_LIMITS.cards);
    expect(put.board.cards.some((card) => card.key === 'decide')).toBe(true);
  });

  it('removes cards by key, loosely matched, and names the missing ones', () => {
    const board = withCard(withCard(emptyBoard(), 'push-approval'), 'other');
    const result = removeBoardCards(board, ['Push approval', 'gone']);
    expect(result.board.cards.map((card) => card.key)).toEqual(['other']);
    expect(result.removed.map((card) => card.key)).toEqual(['push-approval']);
    expect(result.missing).toEqual(['gone']);
  });

  it('remembers dismissed cards until the conductor puts the key back', () => {
    let board = dismissBoardCard(withCard(emptyBoard(), 'a'), 'a', T2);
    expect(board.cards).toEqual([]);
    expect(board.dismissed).toEqual([{ key: 'a', title: 'Card a', at: T2 }]);
    board = withCard(board, 'a');
    expect(board.dismissed).toEqual([]);
  });

  it('marks an answer on a card', () => {
    const board = answerBoardCard(withCard(emptyBoard(), 'a', 'decision'), 'a', 'Ship it');
    expect(board.cards[0]!.answer).toBe('Ship it');
  });

  it('sets, keeps and clears a chat row stage', () => {
    let board = setBoardProgress(emptyBoard(), 'c1', 'in_progress', 'Board view', T1);
    board = setBoardProgress(board, 'c1', 'pushed', undefined, T2);
    expect(board.progress).toEqual([
      { chatId: 'c1', stage: 'pushed', what: 'Board view', updatedAt: T2 },
    ]);
    board = setBoardProgress(board, 'c1', null, undefined, T2);
    expect(board.progress).toEqual([]);
  });

  it("drops a deleted chat's cards and row, and leaves the board alone otherwise", () => {
    let board = putBoardCard(
      emptyBoard(),
      { key: 'a', kind: 'attention', title: 'Failed', chatId: 'c1' },
      T1
    ).board;
    board = withCard(board, 'b');
    board = setBoardProgress(board, 'c1', 'finished', undefined, T1);
    const dropped = dropBoardChat(board, 'c1');
    expect(dropped.cards.map((card) => card.key)).toEqual(['b']);
    expect(dropped.progress).toEqual([]);
    expect(dropBoardChat(dropped, 'c1')).toBe(dropped);
  });

  it('orders decisions, then attention, then updates, newest first', () => {
    let board = withCard(emptyBoard(), 'u', 'update', T2);
    board = withCard(board, 'a', 'attention', T1);
    board = withCard(board, 'd1', 'decision', T1);
    board = withCard(board, 'd2', 'decision', T2);
    expect(sortedBoardCards(board.cards).map((card) => card.key)).toEqual(['d2', 'd1', 'a', 'u']);
  });

  it('writes the board for the context, naming chats', () => {
    let board = putBoardCard(
      emptyBoard(),
      { key: 'push', kind: 'decision', title: 'Push?', chatId: 'c1', options: ['Yes'] },
      T1
    ).board;
    board = setBoardProgress(board, 'c1', 'finished', 'Login fix', T1);
    board = dismissBoardCard(withCard(board, 'old'), 'old', T2);
    const lines = boardContextLines(board, (id) => (id === 'c1' ? 'Zeus' : null)).join('\n');
    expect(lines).toContain('[push] decision: "Push?", about "Zeus", options "Yes"');
    expect(lines).toContain('"Zeus": finished, "Login fix"');
    expect(lines).toContain('[old] "Card old"');
    expect(boardContextLines(emptyBoard(), () => null)).toEqual([
      'Board cards: none (the board is clear)',
    ]);
  });

  it('maps every text field for redaction', () => {
    let board = putBoardCard(
      emptyBoard(),
      {
        key: 'k',
        kind: 'decision',
        title: 'secret',
        body: 'secret',
        chatId: null,
        options: ['secret'],
      },
      T1
    ).board;
    board = setBoardProgress(answerBoardCard(board, 'k', 'secret'), 'c', 'live', 'secret', T1);
    expect(
      JSON.stringify(mapBoardText(board, (text) => text.replace('secret', 'X')))
    ).not.toContain('secret');
  });

  it('reads threads saved before the board, and drops a card that does not parse', () => {
    const thread = emptyTaskThread('task-1', true);
    expect(conductorTaskThreadSchema.parse(thread).board).toBeUndefined();
    const parsed = boardSchema.parse({
      cards: [{ key: 'bad' }, withCard(emptyBoard(), 'ok').cards[0]],
      progress: [],
      dismissed: [],
    });
    expect(parsed.cards.map((card) => card.key)).toEqual(['ok']);
    // A board saved before notes existed has none.
    expect(parsed.notes).toEqual([]);
    expect(parsed.dismissedNotes).toEqual([]);
  });

  it('normalizes keys', () => {
    expect(normalizeCardKey('  Push Approval! ')).toBe('push-approval');
    expect(normalizeCardKey('!!!')).toBe('card');
  });
});

describe('board options', () => {
  it('drops duplicate options', () => {
    const put = putBoardCard(
      emptyBoard(),
      { key: 'k', kind: 'decision', title: 'T', chatId: null, options: ['Yes', 'Yes ', 'No'] },
      T1
    );
    expect(put.board.cards[0]!.options).toEqual(['Yes', 'No']);
  });
});

describe('restartBoardChat', () => {
  const T = '2026-12-08T10:00:00.000Z';
  const L = '2026-12-08T11:00:00.000Z';
  it("puts a chat past in progress back in progress, without the old work's words", () => {
    const board = setBoardProgress(emptyBoard(), 'c1', 'pushed', 'Login fix', T);
    expect(restartBoardChat(board, 'c1', L).progress).toEqual([
      { chatId: 'c1', stage: 'in_progress', updatedAt: L },
    ]);
  });
  it('leaves the board as it is for a chat in progress or without a stage', () => {
    const board = setBoardProgress(emptyBoard(), 'c1', 'in_progress', 'Login fix', T);
    expect(restartBoardChat(board, 'c1', L)).toBe(board);
    expect(restartBoardChat(board, 'c2', L)).toBe(board);
  });
});

function withNote(
  board: ConductorBoard,
  key: string,
  now = T1,
  markdown = `# ${key}\n\nSome text.`
): ConductorBoard {
  return putBoardNote(
    board,
    { key, kind: 'guide', title: `Note ${key}`, markdown, chatId: null, author: 'conductor' },
    now
  ).board;
}

describe('board notes', () => {
  it('puts a note first, replaces one by key, and keeps its markdown as written', () => {
    const markdown = '## Steps\n\n1. Run:\n\n```sh\npnpm install\n```\n\n| a | b |\n|---|---|';
    let board = withNote(emptyBoard(), 'a', T1, markdown);
    board = withNote(board, 'b');
    expect(board.notes.map((note) => note.key)).toEqual(['b', 'a']);
    expect(board.notes[1]?.markdown).toBe(markdown);

    const put = putBoardNote(
      board,
      {
        key: 'A',
        kind: 'answer',
        title: 'Changed',
        markdown: 'New',
        chatId: 'c1',
        author: 'agent',
      },
      T2
    );
    expect(put.replaced).toBe(true);
    expect(put.board.notes.map((note) => note.key)).toEqual(['b', 'a']);
    expect(put.board.notes[1]).toMatchObject({
      kind: 'answer',
      title: 'Changed',
      markdown: 'New',
      chatId: 'c1',
      author: 'agent',
      createdAt: T1,
      updatedAt: T2,
    });
  });

  it('strips control characters and cuts a note that is too long, saying so', () => {
    const board = withNote(emptyBoard(), 'a', T1, '\n\nline\u001b[31m red\r\nnext\u0007  \n');
    expect(board.notes[0]?.markdown).toBe('line[31m red\nnext');
    const long = withNote(emptyBoard(), 'b', T1, 'x'.repeat(BOARD_LIMITS.noteChars + 500));
    const cut = long.notes[0]?.markdown ?? '';
    expect(cut.length).toBeLessThanOrEqual(BOARD_LIMITS.noteChars);
    expect(cut).toContain('too long for the board');
  });

  it('marks a note read, and makes it new again only when what it says changes', () => {
    let board = withNote(emptyBoard(), 'a');
    expect(board.notes[0]?.readAt).toBeUndefined();
    board = readBoardNote(board, 'a', T2);
    expect(board.notes[0]?.readAt).toBe(T2);
    expect(readBoardNote(board, 'a', T2)).toBe(board);
    expect(readBoardNote(board, 'missing', T2)).toBe(board);

    // Put again with the same words (a new title): still read.
    board = putBoardNote(
      board,
      {
        key: 'a',
        kind: 'guide',
        title: 'Renamed',
        markdown: '# a\n\nSome text.',
        chatId: null,
        author: 'conductor',
      },
      T2
    ).board;
    expect(board.notes[0]?.readAt).toBe(T2);
    board = withNote(board, 'a', T2, 'Different words');
    expect(board.notes[0]?.readAt).toBeUndefined();
  });

  it('over the limit drops the oldest note the developer read, else the oldest', () => {
    let board = emptyBoard();
    for (let index = 0; index < BOARD_LIMITS.notes; index++) {
      board = withNote(
        board,
        `n${index}`,
        `2026-12-08T10:${String(index).padStart(2, '0')}:00.000Z`
      );
    }
    board = readBoardNote(board, 'n3', T2);
    const first = putBoardNote(
      board,
      { key: 'new', kind: 'info', title: 'New', markdown: 'x', chatId: null, author: 'conductor' },
      '2026-12-08T11:00:00.000Z'
    );
    expect(first.evicted?.key).toBe('n3');
    expect(first.board.notes).toHaveLength(BOARD_LIMITS.notes);
    const second = putBoardNote(
      first.board,
      {
        key: 'newer',
        kind: 'info',
        title: 'Newer',
        markdown: 'x',
        chatId: null,
        author: 'conductor',
      },
      '2026-12-08T11:01:00.000Z'
    );
    expect(second.evicted?.key).toBe('n0');
  });

  it('is taken down by the conductor or marked done by the developer, who is remembered', () => {
    let board = withNote(withNote(emptyBoard(), 'a'), 'b');
    const removed = removeBoardNotes(board, ['A', 'zzz']);
    expect(removed.removed.map((note) => note.key)).toEqual(['a']);
    expect(removed.missing).toEqual(['zzz']);
    expect(removed.board.dismissedNotes).toEqual([]);

    board = dismissBoardNote(removed.board, 'b', T2);
    expect(board.notes).toEqual([]);
    expect(board.dismissedNotes).toEqual([{ key: 'b', title: 'Note b', at: T2 }]);
    expect(dismissBoardNote(board, 'b', T2)).toBe(board);
    // Put back on purpose: no longer listed as done.
    expect(withNote(board, 'b').dismissedNotes).toEqual([]);
    // Notes and cards are apart: dismissing a note leaves the cards' list alone.
    expect(board.dismissed).toEqual([]);
  });

  it('outlives the chat it came from', () => {
    const board = putBoardNote(
      emptyBoard(),
      { key: 'g', kind: 'guide', title: 'Setup', markdown: 'x', chatId: 'c1', author: 'agent' },
      T1
    ).board;
    expect(dropBoardChat(board, 'c1')).toBe(board);
  });

  it('sorts newest first, counts as content, maps for redaction, and shows in the context', () => {
    let board = withNote(emptyBoard(), 'old', T1);
    board = putBoardNote(
      board,
      {
        key: 'fresh',
        kind: 'answer',
        title: 'How to rotate the secret key',
        markdown: 'Use secret-123',
        chatId: 'c1',
        author: 'agent',
      },
      T2
    ).board;
    board = readBoardNote(board, 'old', T2);
    board = dismissBoardNote(withNote(board, 'gone'), 'gone', T2);
    expect(sortedBoardNotes(board.notes).map((note) => note.key)).toEqual(['fresh', 'old']);
    expect(
      JSON.stringify(mapBoardText(board, (text) => text.replaceAll('secret', 'X')))
    ).not.toContain('secret');

    const lines = boardContextLines(board, (id) => (id === 'c1' ? 'Zeus' : null)).join('\n');
    expect(lines).toContain('Board notes (2):');
    expect(lines).toContain(
      '[fresh] answer: "How to rotate the secret key", the reply of "Zeus", 14 characters, not read yet'
    );
    expect(lines).toContain('[old] guide: "Note old"');
    expect(lines).toContain('the developer has read it');
    expect(lines).toContain('Notes the developer marked done');
    expect(lines).toContain('[gone] "Note gone"');
    // The note's words are not in the context: only what it is.
    expect(lines).not.toContain('secret-123');
  });
});
