import type { LogSink } from '@emdash/wire/live';
import type { Terminal } from '@xterm/xterm';

type OutputTerminal = Pick<Terminal, 'reset' | 'write'> &
  Partial<Pick<Terminal, 'buffer' | 'scrollToLine'>>;

type OutputOptions = {
  truncatedNotice: string;
  onChars?: (length: number) => void;
  onReplay?: (active: boolean) => void;
};

type ScrollAnchor = { top: number; distance: number; row: number; text: string };

type OutputState = {
  generation: number;
  inFlight: number;
  hasOutput: boolean;
  pieceSize: number;
  lastWrite: number;
  replaying: boolean;
  anchor?: ScrollAnchor;
  onReplay?: (active: boolean) => void;
};

// A reconnect can replace the sink while xterm is still parsing the old one's writes.
const states = new WeakMap<OutputTerminal, OutputState>();

function stateFor(terminal: OutputTerminal): OutputState {
  let state = states.get(terminal);
  if (!state) {
    state = {
      generation: 0,
      inFlight: 0,
      hasOutput: false,
      pieceSize: 16 * 1024,
      lastWrite: 0,
      replaying: false,
    };
    states.set(terminal, state);
  }
  return state;
}

/** The mounted input view follows replays even when the output connection outlives that view. */
export function observeTerminalReplay(terminal: Terminal, onReplay: (active: boolean) => void) {
  const state = stateFor(terminal);
  state.onReplay = onReplay;
  onReplay(state.replaying);
  return () => {
    if (state.onReplay === onReplay) state.onReplay = undefined;
  };
}

export function disposeTerminalOutput(terminal: Terminal): void {
  const state = states.get(terminal);
  if (state) state.generation++;
  states.delete(terminal);
}

function captureScroll(terminal: OutputTerminal): ScrollAnchor | undefined {
  const buffer = terminal.buffer?.active;
  if (!buffer || buffer.viewportY === buffer.baseY) return;
  const top = buffer.viewportY;
  const distance = buffer.baseY - top;
  // A short, non-blank line near the top identifies the same passage when the log ring rotates.
  let anchor = { top, distance, row: 0, text: '' };
  for (let row = 0; row < 4; row++) {
    const text = buffer.getLine(top + row)?.translateToString(true) ?? '';
    if (text.length > anchor.text.length) anchor = { top, distance, row, text };
  }
  return anchor;
}

function restoreScroll(terminal: OutputTerminal, anchor: ScrollAnchor): void {
  const buffer = terminal.buffer?.active;
  if (!buffer || !terminal.scrollToLine) return;
  const { top, distance, row, text } = anchor;
  if (text) {
    // First try the original position (ordinary reconnect); then look for a shifted passage.
    for (let line = Math.min(top, buffer.baseY); line >= 0; line--) {
      if (buffer.getLine(line + row)?.translateToString(true) === text) {
        terminal.scrollToLine(line);
        return;
      }
    }
  }
  terminal.scrollToLine(Math.max(0, buffer.baseY - distance));
}

/**
 * Give the first live bytes directly to xterm (it has a synchronous fast path after a key).
 * Only coalesce a same-turn burst behind an outstanding write, never wait for a paint. Keep at
 * most one piece here: xterm owns the FIFO, parser time slicing and yielding between pieces.
 */
export function createTerminalOutput(terminal: OutputTerminal, options: OutputOptions): LogSink {
  const state = stateFor(terminal);
  let generation = ++state.generation;
  let pending = '';
  let scheduled = false;

  const write = (text: string, done?: () => void): void => {
    state.hasOutput = true;
    if (state.inFlight++ === 0) state.lastWrite = performance.now();
    const size = text.length;
    const token = generation;
    terminal.write(text, () => {
      state.inFlight--;
      const now = performance.now();
      const elapsed = now - state.lastWrite;
      state.lastWrite = now;
      if (state.generation !== token) return;
      // Adapt to the cost of parsing full pieces (ANSI redraws vs. plain output), not the
      // network's chunk size or the total wait behind all the earlier writes in the FIFO.
      if (size >= state.pieceSize / 2) {
        if (elapsed > 4) state.pieceSize = Math.max(2048, state.pieceSize / 2);
        else if (elapsed < 1) state.pieceSize = Math.min(64 * 1024, state.pieceSize * 2);
      }
      done?.();
    });
  };

  const writePieces = (text: string, done?: () => void): void => {
    let start = 0;
    while (text.length - start > state.pieceSize) {
      let end = start + state.pieceSize;
      const last = text.charCodeAt(end - 1);
      if (last >= 0xd800 && last <= 0xdbff) end--;
      write(text.slice(start, end));
      start = end;
    }
    write(start ? text.slice(start) : text, done);
  };

  const flush = (): void => {
    scheduled = false;
    if (!pending || generation !== state.generation) return;
    const text = pending;
    pending = '';
    writePieces(text);
  };

  return {
    reset(data) {
      if (generation !== state.generation) return;
      generation = ++state.generation;
      pending = '';
      if (!state.replaying) state.anchor = captureScroll(terminal);
      state.replaying = true;
      state.onReplay?.(true);
      options.onReplay?.(true);
      // reset() is synchronous and clears neither outstanding writes nor a partial escape
      // sequence. CAN cancels an unfinished CSI/OSC/DCS without displaying anything or
      // executing it. Its write callback fences the reset behind all the old bytes.
      if (state.hasOutput) write('\x18', () => terminal.reset());
      else terminal.reset();
      if (data.truncated) write(options.truncatedNotice);
      const replayed = (): void => {
        if (state.anchor) restoreScroll(terminal, state.anchor);
        state.anchor = undefined;
        state.replaying = false;
        state.onReplay?.(false);
        options.onReplay?.(false);
      };
      if (data.text) options.onChars?.(data.text.length);
      if (data.text || state.inFlight) writePieces(data.text, replayed);
      else replayed();
    },
    append(chunk) {
      if (!chunk || generation !== state.generation) return;
      options.onChars?.(chunk.length);
      if (pending.length + chunk.length >= state.pieceSize) {
        flush();
        writePieces(chunk);
      } else if (!pending && !state.inFlight) {
        write(chunk);
      } else {
        pending += chunk;
        if (scheduled) return;
        scheduled = true;
        queueMicrotask(flush);
      }
    },
  };
}
