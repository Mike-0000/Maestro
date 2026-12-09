import { describe, expect, it } from 'vitest';
import { emptyBoard, putBoardCard, setBoardProgress } from '../../../api/chat-conductor/board';
import type { ChatConductorEntry } from '../../../api/chat-conductor/thread';
import { buildBoardView, latestExchange, type BoardRow } from './board-view';

const T = '2026-12-08T10:00:00.000Z';
const row = (chatId: string, glyph: BoardRow['live']['glyph'] = 'working'): BoardRow => ({
  chatId,
  name: chatId,
  providerLabel: 'Claude',
  live: { label: 'Working', glyph },
  summary: null,
});

describe('buildBoardView', () => {
  it('splits cards into what needs the developer and updates, and joins progress to rows', () => {
    let board = putBoardCard(
      emptyBoard(),
      { key: 'u', kind: 'update', title: 'U', chatId: null },
      T
    ).board;
    board = putBoardCard(board, { key: 'd', kind: 'decision', title: 'D', chatId: 'c1' }, T).board;
    board = setBoardProgress(board, 'c1', 'pushed', 'Login', T);
    const view = buildBoardView(board, [row('c1'), row('c2')]);
    expect(view.needsYou.map((card) => card.key)).toEqual(['d']);
    expect(view.updates.map((card) => card.key)).toEqual(['u']);
    expect(view.clear).toBe(false);
    expect(view.rows[0]).toMatchObject({ stage: 'pushed', stageStep: 3, what: 'Login' });
    expect(view.rows[1]).toMatchObject({ stage: null, stageStep: 0, what: null });
  });

  it('is clear when only updates are up', () => {
    const board = putBoardCard(
      emptyBoard(),
      { key: 'u', kind: 'update', title: 'U', chatId: null },
      T
    ).board;
    expect(buildBoardView(board, []).clear).toBe(true);
  });
});

describe('latestExchange', () => {
  const entry = (kind: string, at: string, text = kind): ChatConductorEntry =>
    ({ kind, id: `${kind}-${at}`, at, text }) as ChatConductorEntry;
  const now = Date.parse('2026-12-08T10:10:00.000Z');

  it('gives the last developer message and the replies after it', () => {
    const entries = [
      entry('developer', '2026-12-08T09:00:00.000Z', 'old'),
      entry('conductor', '2026-12-08T09:01:00.000Z'),
      entry('developer', '2026-12-08T10:05:00.000Z', 'new'),
      entry('event', '2026-12-08T10:06:00.000Z'),
      entry('conductor', '2026-12-08T10:07:00.000Z', 'answer'),
    ];
    const exchange = latestExchange(entries, now);
    expect(exchange?.developer.text).toBe('new');
    expect(exchange?.replies.map((reply) => reply.text)).toEqual(['answer']);
  });

  it('is null when the developer has not written lately', () => {
    expect(latestExchange([entry('developer', '2026-12-08T09:00:00.000Z')], now)).toBeNull();
    expect(latestExchange([entry('conductor', T)], now)).toBeNull();
  });
});
