import type { Terminal } from '@xterm/xterm';
import { describe, expect, it } from 'vitest';
import { readOutputLogTail, readTerminalTail, stripAnsi, SUGGESTION_MARK } from './terminal-tail';

describe('readOutputLogTail', () => {
  it('returns the last printable lines after stripping CSI', () => {
    const text = '\x1b[32mgreen\x1b[0m\nkeep\n\x1b[1;1Hspinner';
    expect(readOutputLogTail(text, 2)).toEqual(['keep', 'spinner']);
  });

  it('drops leading and trailing blank lines from the tail window', () => {
    expect(readOutputLogTail('a\n\n\nb\n\n', 10)).toEqual(['a', '', '', 'b']);
  });
});

describe('stripAnsi', () => {
  it('removes CSI color sequences', () => {
    expect(stripAnsi('\x1b[31mred\x1b[0m')).toBe('red');
  });
});

type CellStyle = { dim?: boolean; palette?: number; rgb?: number; inverse?: boolean };

/** A stand-in for xterm: rows of text, each character with its own style. */
function fakeTerminal(rows: readonly { text: string; style?: (x: number) => CellStyle }[]) {
  const lines = rows.map(({ text, style }) => {
    const chars = Array.from(text);
    return {
      length: chars.length,
      translateToString: () => text.replace(/\s+$/, ''),
      getCell: (x: number) => {
        if (x >= chars.length) return undefined;
        const at = style?.(x) ?? {};
        return {
          getChars: () => chars[x] ?? '',
          isInverse: () => (at.inverse ? 1 : 0),
          isDim: () => (at.dim ? 1 : 0),
          isFgDefault: () => at.palette === undefined && at.rgb === undefined,
          isFgPalette: () => at.palette !== undefined,
          isFgRGB: () => at.rgb !== undefined,
          getFgColor: () => at.palette ?? at.rgb ?? -1,
        };
      },
    };
  });
  return {
    rows: lines.length,
    buffer: { active: { baseY: 0, getLine: (index: number) => lines[index] } },
  } as unknown as Terminal;
}

describe('readTerminalTail', () => {
  const afterGlyph = (style: CellStyle) => (x: number) => (x >= 2 ? style : {});

  it('marks a dim or grey input box as a suggestion nobody typed', () => {
    for (const style of [{ dim: true }, { palette: 8 }, { rgb: 0x999999 }]) {
      const tail = readTerminalTail(
        fakeTerminal([
          { text: '● Fixed all three.' },
          { text: '❯ push the three fixes to GitHub', style: afterGlyph(style) },
          { text: '  ⏵⏵ bypass permissions on' },
        ]),
        10
      );
      expect(tail[1]).toBe(`❯ push the three fixes to GitHub ${SUGGESTION_MARK}`);
    }
  });

  it('judges only the bottom glyph line, even an empty one, so dim history stays sent', () => {
    const tail = readTerminalTail(
      fakeTerminal([
        { text: '> push it', style: afterGlyph({ dim: true }) },
        { text: '● Pushing.' },
        { text: '❯ ' },
        { text: '  ⏵⏵ bypass permissions on' },
      ]),
      10
    );
    expect(tail).toEqual(['> push it', '● Pushing.', '❯', '  ⏵⏵ bypass permissions on']);
  });

  it("never marks a menu's selected option, so Codex's approval dialog reads as before", () => {
    const option = '› 1. Yes, proceed (y)';
    const tail = readTerminalTail(
      fakeTerminal([
        { text: 'Would you like to run the following command?' },
        { text: option, style: afterGlyph({ dim: true }) },
        { text: '  2. No, and tell Codex what to do differently (esc)' },
      ]),
      10
    );
    expect(tail[1]).toBe(option);
    expect(/^\s*(?:›\s*)?\d\.\s.*\((?:y|a|p|esc)\)\s*$/.test(tail[1] ?? '')).toBe(true);
  });

  it("skips the agent's own cursor cell, and leaves typed text and older prompts alone", () => {
    const ghost = (x: number): CellStyle =>
      x === 2 ? { inverse: true } : x > 2 ? { dim: true } : {};
    const tail = readTerminalTail(
      fakeTerminal([
        { text: '❯ fix the bug', style: afterGlyph({ dim: true }) },
        { text: '● Fixed.' },
        { text: '❯ push it', style: ghost },
      ]),
      10
    );
    // Only the input box at the bottom is judged.
    expect(tail[0]).toBe('❯ fix the bug');
    expect(tail[2]).toBe(`❯ push it ${SUGGESTION_MARK}`);
    const typed = readTerminalTail(
      fakeTerminal([{ text: '● Fixed.' }, { text: "❯ push it when it's done" }]),
      10
    );
    expect(typed).toEqual(['● Fixed.', "❯ push it when it's done"]);
    const coloured = readTerminalTail(
      fakeTerminal([{ text: '❯ push it', style: afterGlyph({ rgb: 0xff8800 }) }]),
      10
    );
    expect(coloured).toEqual(['❯ push it']);
  });
});
