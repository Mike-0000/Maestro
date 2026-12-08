import type { Scope } from '@emdash/shared/concurrency';
import { comparer, computed, makeObservable, reaction, type IReactionDisposer } from 'mobx';
import type { MementoHandle } from '@core/primitives/mementos/browser';
import type { CanvasBoardState, CanvasViewState } from '../../../contributions/mementos';

type BoardUpdater = CanvasBoardState | ((current: CanvasBoardState) => CanvasBoardState);

/** The board fields `canvas.view` holds for this device. */
type ViewFields = Pick<CanvasBoardState, 'viewport' | 'location' | 'panes' | 'projectFilter'>;

/**
 * One `CanvasBoardState` made of the shared `canvas.board` and this device's `canvas.view`.
 *
 * `value` is the board with the view's fields laid over it. `update` splits the result again and
 * writes only the memento whose part changed (compared by structure), and nothing when neither
 * did. The view fields still inside `canvas.board` are from before devices kept their own view:
 * they seed the view while `canvas.view` has no row, are ignored otherwise, and are carried
 * through every board write unchanged.
 */
class CanvasBoardHandle implements MementoHandle<CanvasBoardState> {
  readonly ready: Promise<void>;

  constructor(
    private readonly board: MementoHandle<CanvasBoardState>,
    private readonly view: MementoHandle<CanvasViewState>
  ) {
    this.ready = Promise.all([board.ready, view.ready]).then(() => undefined);
    makeObservable<CanvasBoardHandle, 'viewFields'>(this, {
      viewFields: computed({ equals: comparer.structural }),
      value: computed,
      isPending: computed,
      hasStoredValue: computed,
    });
  }

  /** This device's view: its own row, else the legacy fields of the board. */
  private get viewFields(): ViewFields {
    return pickView(this.view.hasStoredValue ? this.view.value : this.board.value);
  }

  get value(): CanvasBoardState {
    return overlayView(this.board.value, this.viewFields);
  }

  get isPending(): boolean {
    return this.board.isPending || this.view.isPending;
  }

  get hasStoredValue(): boolean {
    return this.board.hasStoredValue;
  }

  read(): CanvasBoardState {
    return this.value;
  }

  update(next: BoardUpdater): void {
    const value = typeof next === 'function' ? next(this.value) : next;
    const storedBoard = this.board.value;
    const nextBoard = overlayView(value, pickView(storedBoard));
    if (differs(nextBoard, storedBoard)) this.board.update(nextBoard);
    const nextView = pickView(value);
    if (differs(nextView, this.viewFields)) {
      this.view.update({ version: '1', ...withoutAbsentPanes(nextView) });
    }
  }

  async reset(): Promise<void> {
    await Promise.all([this.board.reset(), this.view.reset()]);
  }

  async flush(): Promise<void> {
    await Promise.all([this.board.flush(), this.view.flush()]);
  }

  autoPersist(read: () => CanvasBoardState, scope?: Scope): IReactionDisposer {
    const dispose = reaction(read, (value) => this.update(value), {
      equals: comparer.structural,
    });
    scope?.add(dispose);
    return dispose;
  }

  async dispose(): Promise<void> {
    await Promise.all([this.board.dispose(), this.view.dispose()]);
  }
}

/** Composes the shared board and this device's view into the one handle `CanvasStore` uses. */
export function composeCanvasBoardHandle(
  board: MementoHandle<CanvasBoardState>,
  view: MementoHandle<CanvasViewState>
): MementoHandle<CanvasBoardState> {
  return new CanvasBoardHandle(board, view);
}

function pickView(source: ViewFields): ViewFields {
  return {
    viewport: source.viewport,
    location: source.location,
    panes: source.panes,
    projectFilter: source.projectFilter,
  };
}

function withoutAbsentPanes(view: ViewFields): Omit<ViewFields, 'panes'> & Partial<ViewFields> {
  const { panes, ...rest } = view;
  return panes ? { ...rest, panes } : rest;
}

function overlayView(board: CanvasBoardState, view: ViewFields): CanvasBoardState {
  const { panes: _panes, ...rest } = board;
  return { ...rest, ...withoutAbsentPanes(view) };
}

/** True when any field differs; fields that are the same object are not compared further. */
function differs(next: object, current: object): boolean {
  const a = next as Record<string, unknown>;
  const b = current as Record<string, unknown>;
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const key of keys) {
    if (a[key] !== b[key] && !comparer.structural(a[key], b[key])) return true;
  }
  return false;
}
