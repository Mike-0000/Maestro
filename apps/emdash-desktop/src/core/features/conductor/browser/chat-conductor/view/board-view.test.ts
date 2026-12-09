import { describe, expect, it } from 'vitest';
import { emptyBoard, putBoardCard, setBoardProgress } from '../../../api/chat-conductor/board';
import type { ChatConductorEntry } from '../../../api/chat-conductor/thread';
import { buildBoardView, laneOf, latestExchange, quietLine, type BoardRow } from './board-view';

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
    const view = buildBoardView(board, [row('c1', 'done'), row('c2')]);
    expect(view.needsYou.map((card) => card.key)).toEqual(['d']);
    expect(view.updates.map((card) => card.key)).toEqual(['u']);
    expect(view.clear).toBe(false);
    expect(view.rows[0]).toMatchObject({ stage: 'pushed', stageStep: 3, what: 'Login' });
    expect(view.rows[1]).toMatchObject({ stage: null, stageStep: 0, what: null });
  });

  it("shows an agent at work as in progress over a later stage, without that stage's words", () => {
    const board = setBoardProgress(emptyBoard(), 'c1', 'finished', 'Login', T);
    expect(buildBoardView(board, [row('c1', 'working')]).rows[0]).toMatchObject({
      stage: 'in_progress',
      stageStep: 1,
      what: null,
      lane: 'in_progress',
    });
    expect(buildBoardView(board, [row('c1', 'done')]).rows[0]).toMatchObject({
      stage: 'finished',
      what: 'Login',
    });
  });

  it('is clear when only updates are up', () => {
    const board = putBoardCard(
      emptyBoard(),
      { key: 'u', kind: 'update', title: 'U', chatId: null },
      T
    ).board;
    expect(buildBoardView(board, []).clear).toBe(true);
  });

  it('puts every chat at one stop of the delivery line, in the line’s order', () => {
    let board = setBoardProgress(emptyBoard(), 'c1', 'finished', 'Login', T);
    board = setBoardProgress(board, 'c4', 'in_progress', undefined, T);
    const view = buildBoardView(board, [
      row('c1', 'done'),
      row('c2', 'working'),
      row('c3', 'idle'),
      row('c4', 'working'),
    ]);
    expect(view.lanes.map((lane) => lane.id)).toEqual([
      'standby',
      'in_progress',
      'finished',
      'pushed',
      'live',
    ]);
    expect(view.lanes.map((lane) => lane.rows.map((item) => item.chatId))).toEqual([
      ['c3'],
      ['c2', 'c4'],
      ['c1'],
      [],
      [],
    ]);
    expect(view.rows.map((item) => item.lane)).toEqual([
      'finished',
      'in_progress',
      'standby',
      'in_progress',
    ]);
    // A stave's note stands on the bar of its stop; standing by is before the first bar.
    expect(view.rows.map((item) => item.laneStep)).toEqual([2, 1, 0, 1]);
  });

  it('inks the line as far as any work has got, and moves it where an agent is working', () => {
    let board = setBoardProgress(emptyBoard(), 'c1', 'pushed', undefined, T);
    board = setBoardProgress(board, 'c2', 'in_progress', undefined, T);
    const view = buildBoardView(board, [row('c1', 'done'), row('c2', 'working')]);
    // Standing by is before the line starts: it is never ground covered.
    expect(view.lanes.map((lane) => lane.reached)).toEqual([false, true, true, true, false]);
    expect(view.lanes.map((lane) => lane.flowing)).toEqual([false, true, false, false, false]);
    expect(buildBoardView(emptyBoard(), [row('c1', 'idle')]).lanes.some((l) => l.reached)).toBe(
      false
    );
  });
});

describe('laneOf', () => {
  it('follows the stage the conductor gave, whatever the agent is doing', () => {
    expect(laneOf('live', 'working')).toBe('live');
    expect(laneOf('finished', 'idle')).toBe('finished');
  });

  it('without a stage, puts a busy agent in progress and any other on standby', () => {
    expect(laneOf(null, 'working')).toBe('in_progress');
    expect(laneOf(null, 'needs-you')).toBe('in_progress');
    expect(laneOf(null, 'idle')).toBe('standby');
    expect(laneOf(null, 'done')).toBe('standby');
    expect(laneOf(null, 'unread')).toBe('standby');
    expect(laneOf(null, 'error')).toBe('standby');
  });
});

describe('quietLine', () => {
  const marks = (...glyphs: BoardRow['live']['glyph'][]) =>
    glyphs.map((glyph) => ({ live: { label: '', glyph } }));

  it('counts the agents at work', () => {
    expect(quietLine(marks('working', 'idle', 'done'))).toBe('1 of 3 agents is working.');
    expect(quietLine(marks('working', 'working', 'unread'))).toBe('2 of 3 agents are working.');
    expect(quietLine(marks('working', 'working'))).toBe('All 2 agents are working.');
    expect(quietLine(marks('working'))).toBe('The agent is working.');
  });

  it('says so when none is, and nothing when that would hide a stopped agent', () => {
    expect(quietLine(marks('idle', 'done', 'unread'))).toBe('No agent is working.');
    expect(quietLine(marks('idle', 'needs-you'))).toBeNull();
    expect(quietLine(marks('error'))).toBeNull();
    expect(quietLine([])).toBeNull();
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
