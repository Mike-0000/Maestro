import { observable, runInAction } from 'mobx';
import { describe, expect, it } from 'vitest';
import type { MementoHandle } from '@core/primitives/mementos/browser';
import {
  canvasBoardMemento,
  canvasViewMemento,
  type CanvasBoardState,
  type CanvasViewState,
} from '../../../contributions/mementos';
import { composeCanvasBoardHandle } from './board-handle';

/** An in-memory memento handle that counts its writes. */
function fakeHandle<T>(initial: T, stored: boolean) {
  const box = observable.box(initial, { deep: false });
  const hasStored = observable.box(stored);
  const writes: T[] = [];
  const handle = {
    get value() {
      return box.get();
    },
    get hasStoredValue() {
      return hasStored.get();
    },
    isPending: false,
    ready: Promise.resolve(),
    update(next: T | ((current: T) => T)) {
      const value = typeof next === 'function' ? (next as (current: T) => T)(box.get()) : next;
      writes.push(value);
      runInAction(() => {
        box.set(value);
        hasStored.set(true);
      });
    },
  } as unknown as MementoHandle<T>;
  return { handle, writes };
}

const legacyBoard: CanvasBoardState = {
  ...canvasBoardMemento.default,
  viewport: { x: 5, y: 6, zoom: 1.5 },
  location: { kind: 'board', regionScope: 'region:a' },
  projectFilter: 'p1',
  tiles: { 'agent:1': { x: 0, y: 0, w: 100, h: 100 } },
};

const storedView: CanvasViewState = {
  version: '1',
  viewport: { x: 1, y: 2, zoom: 0.5 },
  location: { kind: 'board', regionScope: null },
  projectFilter: null,
};

function setup(view: CanvasViewState | null) {
  const board = fakeHandle(legacyBoard, true);
  const viewHandle = fakeHandle(view ?? canvasViewMemento.default, view !== null);
  const handle = composeCanvasBoardHandle(board.handle, viewHandle.handle);
  return { handle, board, view: viewHandle };
}

describe('composeCanvasBoardHandle', () => {
  it("shows the board with this device's view laid over it", () => {
    const { handle } = setup(storedView);

    expect(handle.value.tiles).toEqual(legacyBoard.tiles);
    expect(handle.value.viewport).toEqual(storedView.viewport);
    expect(handle.value.location).toEqual(storedView.location);
    expect(handle.value.projectFilter).toBeNull();
  });

  it('seeds the view from the legacy board fields while canvas.view has no row', () => {
    const { handle, board, view } = setup(null);

    expect(handle.value.viewport).toEqual(legacyBoard.viewport);
    expect(handle.value.location).toEqual(legacyBoard.location);
    expect(handle.value.projectFilter).toBe('p1');
    expect(board.writes).toHaveLength(0);
    expect(view.writes).toHaveLength(0);
  });

  it('writes a viewport change only to canvas.view', () => {
    const { handle, board, view } = setup(null);

    handle.update((current) => ({ ...current, viewport: { x: 9, y: 9, zoom: 2 } }));

    expect(board.writes).toHaveLength(0);
    expect(view.writes).toEqual([
      {
        version: '1',
        viewport: { x: 9, y: 9, zoom: 2 },
        location: legacyBoard.location,
        projectFilter: 'p1',
      },
    ]);
    expect(handle.value.viewport).toEqual({ x: 9, y: 9, zoom: 2 });
  });

  it('writes a tile move only to canvas.board, carrying its legacy view fields unchanged', () => {
    const { handle, board, view } = setup(storedView);

    handle.update((current) => ({
      ...current,
      tiles: { ...current.tiles, 'agent:1': { x: 50, y: 0, w: 100, h: 100 } },
    }));

    expect(view.writes).toHaveLength(0);
    expect(board.writes).toHaveLength(1);
    const written = board.writes[0];
    expect(written?.tiles['agent:1']).toEqual({ x: 50, y: 0, w: 100, h: 100 });
    expect(written?.viewport).toEqual(legacyBoard.viewport);
    expect(written?.location).toEqual(legacyBoard.location);
    expect(written?.projectFilter).toBe('p1');
  });

  it('writes nothing for an update that changes nothing', () => {
    const { handle, board, view } = setup(storedView);

    handle.update((current) => ({
      ...current,
      tiles: { ...current.tiles },
      viewport: { ...current.viewport },
    }));
    handle.update(handle.value);

    expect(board.writes).toHaveLength(0);
    expect(view.writes).toHaveLength(0);
  });

  it('keeps multi-canvas views on the device', () => {
    const { handle, board, view } = setup(storedView);
    const panes = { count: 2, active: 1, views: [] };

    handle.update((current) => ({ ...current, panes }));
    expect(board.writes).toHaveLength(0);
    expect(view.writes.at(-1)?.panes).toEqual(panes);
    expect(handle.value.panes).toEqual(panes);

    handle.update((current) => {
      const { panes: _panes, ...rest } = current;
      return rest;
    });
    expect(board.writes).toHaveLength(0);
    expect(view.writes.at(-1)).not.toHaveProperty('panes');
    expect(handle.value.panes).toBeUndefined();
  });
});
