import type { IBufferLine, Terminal } from '@xterm/xterm';
import { observeTerminalReplay } from './terminal-output';

const PROMPT = /^ {0,4}[❯›>] /u;
const MENU = /^\s*(?:[❯›>]\s*)?\d+[.)]\s|\b(?:enter to (?:confirm|select)|esc to cancel)\b/iu;
const PRIVATE =
  /\b(?:password|passphrase|passcode|secret|credential|token|otp|pin|2fa|mfa|(?:api|private|access)[ _-]?key|verification code|one[ -]?time code)\b/iu;
const MAX_PENDING = 96;
const ECHO_TIMEOUT_MS = 4_000;
const PROOF_TIMEOUT_MS = 8_000;

/** A single, unwrapped, end-of-line agent editor, not a general terminal model. */
type Prompt = { row: number; prefix: string; value: string; hidden: boolean };
type Edit = { value: string; start: number; painted: boolean };

export type TerminalEcho = {
  setConnected(active: boolean): void;
  dispose(): void;
};

function isPlaceholder(line: IBufferLine, column: number): boolean {
  let cell = line.getCell(column);
  for (let x = column; x < line.length; x++) {
    cell = line.getCell(x, cell);
    if (!cell || !cell.getChars().trim() || cell.isDim()) continue;
    if (x === column && cell.isInverse()) continue;
    // Some agents draw their dim hint using bright black or 256-colour grey instead of SGR 2.
    if (cell.isFgPalette()) {
      const color = cell.getFgColor();
      if (color === 8 || (color >= 240 && color <= 250)) continue;
    }
    return false;
  }
  return true;
}

// Claude can hide the hardware cursor and draw an inverse cell itself. A parked cursor
// without an explicit insertion point is not evidence of a text editor.
function inverseCursor(line: IBufferLine): number {
  let cell = line.getCell(0);
  let column = -1;
  for (let x = 0; x < line.length; x++) {
    cell = line.getCell(x, cell);
    if (!cell?.isInverse()) continue;
    if (column !== -1) return -1;
    column = x;
  }
  return column;
}

function readPrompt(terminal: Terminal): Prompt | undefined {
  const buffer = terminal.buffer.active;
  const modes = terminal.modes;
  if (buffer.viewportY !== buffer.baseY || modes.insertMode || modes.synchronizedOutputMode) return;
  // DECTCEM is absent from the public modes object in xterm 6.
  const internal = terminal as unknown as { _core?: { coreService?: { isCursorHidden: boolean } } };
  const hidden = internal._core?.coreService?.isCursorHidden;
  if (hidden === undefined) return;
  const first = hidden ? terminal.rows - 1 : buffer.cursorY;
  const last = hidden ? Math.max(0, first - 7) : first;
  for (let row = first; row >= last; row--) {
    const index = buffer.baseY + row;
    const line = buffer.getLine(index);
    if (!line || line.isWrapped || buffer.getLine(index + 1)?.isWrapped) continue;
    const text = line.translateToString(false);
    const prefix = PROMPT.exec(text)?.[0];
    if (!prefix) continue;
    const column = hidden ? inverseCursor(line) : buffer.cursorX;
    if (column < prefix.length || column >= terminal.cols - 1) return;
    const value = text.slice(prefix.length, column);
    if (!/^[ -~]*$/u.test(value) || /^[!/?@]/u.test(value)) return;
    if (text.slice(column).trim() && (value || !isPlaceholder(line, column))) return;
    // SGR conceal keeps the actual bytes in the buffer. Those are NOT a visible echo.
    let cell = line.getCell(0);
    for (let x = 0; x < column; x++) {
      cell = line.getCell(x, cell);
      if (!cell || cell.isInvisible() || cell.getWidth() !== 1) return;
    }
    if (MENU.test(text) || PRIVATE.test(text)) return;
    for (let y = Math.max(buffer.baseY, index - 2); y <= index + 2; y++) {
      if (y === index) continue;
      const nearby = buffer.getLine(y)?.translateToString(true);
      if (nearby && (PRIVATE.test(nearby) || MENU.test(nearby))) return;
    }
    return { row, prefix, value, hidden };
  }
}

function measure(clock: Performance, kind: 'prediction' | 'render', start: number, end: number) {
  // Keep the latest sample in the timeline. PerformanceObserver receives the complete stream.
  // Never put input, prompt text, or a conversation identifier in a mark, measure or log.
  const name = `maestro.terminal.key-to-${kind}`;
  clock.clearMeasures(name);
  clock.measure(name, { start, end });
}

/**
 * Observe physical keys only. The first edit on a prompt must actually render before we can
 * predict further edits there. The overlay is a sibling of xterm's rows/canvas: it never feeds
 * input or writes to the terminal, and cannot enter selection, scrollback, replay or a mirror.
 */
export function attachTerminalEcho(terminal: Terminal): TerminalEcho {
  const root = terminal.element!;
  const screen = root.querySelector<HTMLElement>('.xterm-screen')!;
  const document = screen.ownerDocument;
  const view = document.defaultView!;
  const clock = view.performance;
  const overlay = document.createElement('div');
  const cursor = document.createElement('span');
  cursor.style.height = '100%';
  overlay.className = 'maestro-terminal-echo';
  overlay.setAttribute('aria-hidden', 'true');
  Object.assign(overlay.style, {
    position: 'absolute',
    zIndex: '5',
    display: 'grid',
    alignItems: 'center',
    textAlign: 'center',
    whiteSpace: 'pre',
    overflow: 'hidden',
    pointerEvents: 'none',
    userSelect: 'none',
    lineHeight: '1',
  });

  let connected = false;
  let composing = false;
  let onScreen = true;
  let replaying = false;
  let confirmed = false;
  let prompt: Prompt | undefined;
  const edits: Edit[] = [];
  let expires = 0;
  let timer = 0;
  let frame = 0;

  const hide = (): void => {
    if (frame) view.cancelAnimationFrame(frame);
    frame = 0;
    overlay.remove();
    overlay.replaceChildren();
  };
  const reset = (): void => {
    if (!prompt) return;
    prompt = undefined;
    confirmed = false;
    edits.length = 0;
    view.clearTimeout(timer);
    hide();
  };
  const armTimeout = (): void => {
    view.clearTimeout(timer);
    // Continuous typing without a reply must not keep a stale projection alive forever.
    expires = edits.length ? edits[0]!.start + ECHO_TIMEOUT_MS : clock.now() + PROOF_TIMEOUT_MS;
    timer = view.setTimeout(reset, Math.max(0, expires - clock.now()));
  };
  const visible = (): boolean =>
    connected &&
    !replaying &&
    !composing &&
    onScreen &&
    !terminal.options.disableStdin &&
    !terminal.options.screenReaderMode &&
    document.visibilityState === 'visible' &&
    document.activeElement === terminal.textarea &&
    !terminal.hasSelection() &&
    screen.isConnected &&
    screen.clientWidth > 0 &&
    screen.clientHeight > 0 &&
    screen.checkVisibility?.({ checkOpacity: true, checkVisibilityCSS: true }) !== false;

  const paint = (): void => {
    const projected = edits.at(-1)?.value;
    if (!confirmed || !prompt || projected === undefined || projected === prompt.value) {
      hide();
      return;
    }
    const actual = prompt.value;
    let common = 0;
    while (common < projected.length && projected[common] === actual[common]) common++;
    // Cover the real cursor too. A pending Backspace may mask an already-rendered suffix.
    const columns = Math.max(actual.length, projected.length) - common + 1;
    const { theme, fontSize, fontFamily } = terminal.options;
    Object.assign(overlay.style, {
      left: `${((prompt.prefix.length + common) * 100) / terminal.cols}%`,
      top: `${(prompt.row * 100) / terminal.rows}%`,
      width: `${(columns * 100) / terminal.cols}%`,
      height: `${100 / terminal.rows}%`,
      gridTemplateColumns: `repeat(${columns}, 1fr)`,
      fontSize: `${fontSize}px`,
      fontFamily,
      color: theme?.foreground ?? '#fff',
      backgroundColor: theme?.background ?? '#000',
    });
    const suffix = projected.slice(common);
    cursor.remove();
    while (overlay.childElementCount > suffix.length) overlay.lastChild!.remove();
    for (let i = 0; i < suffix.length; i++) {
      const cell = overlay.children[i] ?? overlay.appendChild(document.createElement('span'));
      if (cell.textContent !== suffix[i]) cell.textContent = suffix[i]!;
    }
    cursor.style.backgroundColor = theme?.cursor ?? 'currentColor';
    overlay.appendChild(cursor);
    if (!overlay.isConnected) screen.appendChild(overlay);
    if (!frame) {
      frame = view.requestAnimationFrame(() => {
        frame = 0;
        if (!visible()) return reset();
        const now = clock.now();
        for (const edit of edits) {
          if (edit.painted) continue;
          edit.painted = true;
          measure(clock, 'prediction', edit.start, now);
        }
      });
    }
  };

  const key = terminal.onKey(({ key, domEvent }) => {
    const erase = domEvent.key === 'Backspace' && (key === '\x7f' || key === '\b');
    if (
      domEvent.isComposing ||
      domEvent.ctrlKey ||
      domEvent.altKey ||
      domEvent.metaKey ||
      (!erase && (key !== domEvent.key || !/^[ -~]$/u.test(key))) ||
      !visible()
    ) {
      reset();
      return;
    }
    const now = clock.now();
    if (now >= expires) reset();
    const current = readPrompt(terminal);
    if (!current) return reset();
    // The parser can be ahead of the last painted row. Only onRender confirms an edit.
    if (
      prompt &&
      (prompt.row !== current.row ||
        prompt.hidden !== current.hidden ||
        prompt.prefix !== current.prefix ||
        (prompt.value !== current.value && !edits.some((edit) => edit.value === current.value)))
    ) {
      reset();
    }
    const before = edits.at(-1)?.value ?? current.value;
    if (erase && !before) return reset();
    const value = erase ? before.slice(0, -1) : before + key;
    if (
      edits.length >= MAX_PENDING ||
      current.prefix.length + value.length >= terminal.cols - 1 ||
      /^[!/?@]/u.test(value) ||
      PRIVATE.test(value) ||
      MENU.test(value)
    ) {
      return reset();
    }
    prompt ??= current;
    const start = domEvent.timeStamp > 0 && domEvent.timeStamp <= now ? domEvent.timeStamp : now;
    edits.push({ value, start, painted: false });
    if (edits.length === 1) armTimeout();
    if (confirmed) paint();
  });

  const render = terminal.onRender(({ start, end }) => {
    if (!prompt) return;
    if (!visible() || clock.now() >= expires) return reset();
    const current = readPrompt(terminal);
    if (
      !current ||
      current.row !== prompt.row ||
      current.hidden !== prompt.hidden ||
      current.prefix !== prompt.prefix
    ) {
      return reset();
    }
    if (current.value === prompt.value || current.row < start || current.row > end) return;
    const index = edits.findIndex((edit) => edit.value === current.value);
    if (index === -1) return reset();
    const now = clock.now();
    for (let i = 0; i <= index; i++) {
      const edit = edits[i]!;
      if (current.value.startsWith(edit.value)) measure(clock, 'render', edit.start, now);
    }
    // A mask, whitespace or a cursor movement alone must not establish echo capability.
    if (
      current.value.length > prompt.value.length &&
      /[^ *]/u.test(current.value.slice(prompt.value.length))
    ) {
      confirmed = true;
    }
    prompt = current;
    edits.splice(0, index + 1);
    armTimeout();
    paint();
  });

  const disposables = [
    key,
    render,
    terminal.onResize(reset),
    terminal.onScroll(reset),
    terminal.onSelectionChange(reset),
    terminal.buffer.onBufferChange(reset),
  ];
  const stopReplay = observeTerminalReplay(terminal, (active) => {
    replaying = active;
    reset();
  });
  const visibility = new view.IntersectionObserver(([entry]) => {
    onScreen = entry!.isIntersecting;
    if (!onScreen) reset();
  });
  visibility.observe(screen);
  const textarea = terminal.textarea!;
  const keyDown = (event: KeyboardEvent) => {
    if (
      event.ctrlKey ||
      event.altKey ||
      event.metaKey ||
      event.isComposing ||
      event.key === 'Dead'
    ) {
      reset();
    }
  };
  const composition = (event: CompositionEvent) => {
    composing = event.type === 'compositionstart';
    reset();
  };
  root.addEventListener('keydown', keyDown, true);
  textarea.addEventListener('compositionstart', composition);
  textarea.addEventListener('compositionend', composition);
  textarea.addEventListener('paste', reset);
  textarea.addEventListener('blur', reset);
  document.addEventListener('visibilitychange', reset);
  view.addEventListener('blur', reset);
  return {
    setConnected(active: boolean) {
      if (active !== connected) reset();
      connected = active;
    },
    dispose() {
      reset();
      stopReplay();
      visibility.disconnect();
      for (const disposable of disposables) disposable.dispose();
      root.removeEventListener('keydown', keyDown, true);
      textarea.removeEventListener('compositionstart', composition);
      textarea.removeEventListener('compositionend', composition);
      textarea.removeEventListener('paste', reset);
      textarea.removeEventListener('blur', reset);
      document.removeEventListener('visibilitychange', reset);
      view.removeEventListener('blur', reset);
    },
  };
}
