import type { IBufferCell, IBufferLine, Terminal } from '@xterm/xterm';

export const PREVIEW_MAX_ROWS = 40;

/**
 * Appended to an input-box line whose text is drawn dim or grey: a suggestion or placeholder the
 * agent shows ("❯ push the three fixes to GitHub" in Claude Code, "› Ask Codex to do anything"),
 * which plain text cannot tell from typed input. `markInputLines` reads it back.
 */
export const SUGGESTION_MARK = '[suggestion shown by the agent, not typed by anyone]';

/** A prompt glyph starting an input line: Claude Code's "❯", Codex's "›", a plain ">". */
const PROMPT_START = /^\s*(?:❯|›|>)(?:\s|$)/u;
/** A menu's selected option ("› 1. Yes, proceed (y)"): read by its end elsewhere, never marked. */
const MENU_OPTION = /^\s*[❯›>]\s*\d+[.)]\s/u;

/**
 * Reads the bottom `rows` lines of the terminal's active buffer as plain text. The last input
 * line, the input box, gets `SUGGESTION_MARK` when every character typed in it is dim or grey.
 */
export function readTerminalTail(terminal: Terminal, rows: number): string[] {
  const buffer = terminal.buffer.active;
  const end = buffer.baseY + terminal.rows;
  const start = Math.max(0, end - rows);
  const lines: string[] = [];
  for (let index = start; index < end; index++) {
    lines.push(buffer.getLine(index)?.translateToString(true) ?? '');
  }
  while (lines.length > 0 && lines[lines.length - 1]?.trim() === '') lines.pop();
  // Only the bottom glyph line is the input box: an empty one means nothing is in it, and a dim
  // prompt above it is history (sent), never a suggestion.
  for (let index = lines.length - 1; index >= 0; index--) {
    const text = lines[index] ?? '';
    if (!PROMPT_START.test(text)) continue;
    const line = buffer.getLine(start + index);
    if (text.trim().length >= 2 && !MENU_OPTION.test(text) && line && isSuggestion(line, text)) {
      lines[index] = `${text} ${SUGGESTION_MARK}`;
    }
    break;
  }
  return lines;
}

/**
 * Whether the text after an input line's glyph is all drawn dim or grey. The cell under the
 * agent's own cursor is drawn inverse, so it is skipped; text in the default colour is typed.
 */
function isSuggestion(line: IBufferLine, text: string): boolean {
  const glyphAt = text.search(/[❯›>]/u);
  if (glyphAt < 0) return false;
  let seen = 0;
  let cell: IBufferCell | undefined;
  for (let x = glyphAt + 1; x < line.length; x++) {
    cell = line.getCell(x, cell);
    if (!cell) break;
    const chars = cell.getChars();
    if (!chars.trim() || cell.isInverse()) continue;
    if (!cell.isDim() && !isGrey(cell)) return false;
    seen++;
  }
  return seen > 0;
}

function isGrey(cell: IBufferCell): boolean {
  if (cell.isFgDefault()) return false;
  const color = cell.getFgColor();
  // Palette 8 is bright black; 240-250 are the 256-colour greys a hint is drawn in.
  if (cell.isFgPalette()) return color === 8 || (color >= 240 && color <= 250);
  if (!cell.isFgRGB()) return false;
  const [r, g, b] = [(color >> 16) & 0xff, (color >> 8) & 0xff, color & 0xff];
  return Math.max(r, g, b) - Math.min(r, g, b) <= 16 && r >= 80 && r <= 180;
}

/**
 * Last `rows` printable lines from a retained PTY log snapshot. Used for agent
 * previews (the conductor reads agents) without connecting an xterm.
 */
export function readOutputLogTail(text: string, rows: number = PREVIEW_MAX_ROWS): string[] {
  const stripped = stripAnsi(text).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lines = stripped.split('\n');
  const tail = lines.slice(Math.max(0, lines.length - rows));
  while (tail.length > 0 && tail[0]?.trim() === '') tail.shift();
  while (tail.length > 0 && tail[tail.length - 1]?.trim() === '') tail.pop();
  return tail;
}

/** Best-effort CSI / OSC strip for overview preview; not a full terminal emulator. */
export function stripAnsi(text: string): string {
  return text
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, '')
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\u001b[PX^_][^\u001b]*\u001b\\/g, '')
    .replace(/\u001b./g, '');
}
