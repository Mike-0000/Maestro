import { describe, expect, it } from 'vitest';
import type { PtySize } from '../api/schemas';
import { PtySizeBoard, type PtyClaimContext } from './pty-size-board';

function context(active: string | null, registered: string[]): PtyClaimContext {
  return { activeViewer: active, isRegistered: (viewerId) => registered.includes(viewerId) };
}

const claim = (viewerId: string, cols: number, rows: number) => ({
  viewerId,
  sessionId: 's1',
  cols,
  rows,
});

describe('PtySizeBoard', () => {
  it('lets the first sizer of an empty entry drive', () => {
    const board = new PtySizeBoard();
    expect(board.claim(claim('tablet', 80, 24), context('desktop', ['desktop', 'tablet']))).toEqual(
      { driver: 'tablet', cols: 80, rows: 24 }
    );
  });

  it('refuses a non-active viewer while the driver is registered, and answers the entry', () => {
    const board = new PtySizeBoard();
    const ctx = context('desktop', ['desktop', 'tablet']);
    board.claim(claim('desktop', 200, 50), ctx);
    expect(board.claim(claim('tablet', 80, 24), ctx)).toEqual({
      driver: 'desktop',
      cols: 200,
      rows: 50,
    });
  });

  it('accepts the active viewer over another driver', () => {
    const board = new PtySizeBoard();
    board.claim(claim('desktop', 200, 50), context('desktop', ['desktop', 'tablet']));
    expect(board.claim(claim('tablet', 80, 24), context('tablet', ['desktop', 'tablet']))).toEqual({
      driver: 'tablet',
      cols: 80,
      rows: 24,
    });
  });

  it('lets the driver resize, and anyone take over from a driver that is gone', () => {
    const board = new PtySizeBoard();
    board.claim(claim('desktop', 200, 50), context('desktop', ['desktop', 'tablet']));
    expect(board.claim(claim('desktop', 190, 48), context(null, ['desktop', 'tablet']))).toEqual({
      driver: 'desktop',
      cols: 190,
      rows: 48,
    });
    expect(board.claim(claim('tablet', 80, 24), context(null, ['tablet']))).toEqual({
      driver: 'tablet',
      cols: 80,
      rows: 24,
    });
  });

  it('reports changes, not repeats', () => {
    const board = new PtySizeBoard();
    const seen: Array<[string, PtySize | null]> = [];
    board.onChange((sessionId, size) => seen.push([sessionId, size]));
    const ctx = context('desktop', ['desktop']);
    board.claim(claim('desktop', 100, 30), ctx);
    board.claim(claim('desktop', 100, 30), ctx);
    board.forget('s1');
    board.forget('s1');
    expect(seen).toEqual([
      ['s1', { driver: 'desktop', cols: 100, rows: 30 }],
      ['s1', null],
    ]);
  });

  it('evicts the least recently claimed entry past its cap', () => {
    const board = new PtySizeBoard(2);
    const ctx = context(null, ['v']);
    board.claim({ viewerId: 'v', sessionId: 'a', cols: 1, rows: 1 }, ctx);
    board.claim({ viewerId: 'v', sessionId: 'b', cols: 1, rows: 1 }, ctx);
    board.claim({ viewerId: 'v', sessionId: 'a', cols: 2, rows: 2 }, ctx);
    board.claim({ viewerId: 'v', sessionId: 'c', cols: 1, rows: 1 }, ctx);
    expect(board.size).toBe(2);
    expect(board.get('b')).toBeNull();
    expect(board.get('a')).toEqual({ driver: 'v', cols: 2, rows: 2 });
  });
});
