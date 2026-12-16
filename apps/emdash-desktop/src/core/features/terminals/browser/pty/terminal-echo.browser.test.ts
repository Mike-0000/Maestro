import '@xterm/xterm/css/xterm.css';
import { deferred } from '@emdash/shared/testing';
import { Terminal } from '@xterm/xterm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { userEvent } from 'vitest/browser';
import { createXtermLogSink } from '@core/features/terminals/api/browser/pty/xterm-log-sink';
import { attachTerminalEcho, type TerminalEcho } from '../../../../../shared/browser/terminal-echo';

let host: HTMLDivElement;
let terminal: Terminal;
let echo: TerminalEcho;
let sent: string;
const predicted = 'maestro.terminal.key-to-prediction';
const rendered = 'maestro.terminal.key-to-render';

beforeEach(() => {
  host = document.body.appendChild(document.createElement('div'));
  terminal = new Terminal({ cols: 50, rows: 8, scrollOnUserInput: false, allowProposedApi: true });
  terminal.open(host);
  sent = '';
  terminal.onData((text) => {
    sent += text;
  });
  echo = attachTerminalEcho(terminal);
  echo.setConnected(true);
  terminal.focus();
});

afterEach(() => {
  echo.dispose();
  terminal.dispose();
  host.remove();
  performance.clearMeasures(predicted);
  performance.clearMeasures(rendered);
});

function overlay() {
  return host.querySelector<HTMLElement>('.maestro-terminal-echo');
}

function draw(text: string) {
  const drawn = deferred();
  terminal.write(text, () => {
    const event = terminal.onRender(() => {
      event.dispose();
      drawn.resolve();
    });
    terminal.refresh(0, terminal.rows - 1);
  });
  return drawn.promise;
}

describe('remote agent typeahead', () => {
  it('requires real echo over a dim hint and reconciles partial redraws and deletion', async () => {
    await draw('❯ \x1b[2mTry a command\x1b[m\r\x1b[2C');
    await userEvent.keyboard('a');
    expect(overlay()).toBeNull();
    expect(performance.getEntriesByName(rendered)).toEqual([]);
    await draw('\r\x1b[K❯ a');
    expect(performance.getEntriesByName(rendered)).toHaveLength(1);
    await userEvent.keyboard('bc');
    await expect.poll(() => performance.getEntriesByName(predicted).length).toBe(1);
    expect(overlay()?.textContent).toBe('bc');
    expect(terminal.buffer.active.getLine(0)?.translateToString(true)).toBe('❯ a');
    await draw('b');
    expect(overlay()?.textContent).toBe('c');
    await draw('c');
    expect(overlay()).toBeNull();
    await userEvent.keyboard('{Backspace}');
    expect(overlay()?.textContent).toBe('');
    expect(overlay()?.getBoundingClientRect().width).toBeGreaterThan(0);
    expect(terminal.buffer.active.getLine(0)?.translateToString(true)).toBe('❯ abc');
    await draw('\b \b');
    expect(overlay()).toBeNull();
    // The host overwrote the deleted character with an explicit space, then moved back.
    expect(terminal.buffer.active.getLine(0)?.translateToString(true)).toBe('❯ ab ');
    expect(terminal.buffer.active.cursorX).toBe(4);
    expect(sent).toBe('abc\x7f');
  });

  it('keeps the suffix visible when the same key is erased and typed again', async () => {
    await draw('> ');
    await userEvent.keyboard('a');
    await draw('a');
    await userEvent.keyboard('b{Backspace}bc');
    expect(overlay()?.textContent).toBe('bc');
    await draw('b');
    expect(overlay()?.textContent).toBe('c');
    await draw('\b \b');
    expect(overlay()?.textContent).toBe('bc');
    await draw('b');
    expect(overlay()?.textContent).toBe('c');
    await draw('c');
    expect(overlay()).toBeNull();

    // The same sequence can also arrive as one redraw with no visible intermediate states.
    await userEvent.keyboard('d{Backspace}de');
    await draw('d\b \bd');
    expect(overlay()?.textContent).toBe('e');
    await draw('e');
    expect(overlay()).toBeNull();
    expect(terminal.buffer.active.getLine(0)?.translateToString(true)).toBe('> abcde');
    expect(sent).toBe('ab\x7fbcd\x7fde');
  });

  it('abandons predictions on divergence, disconnect, composition and selection', async () => {
    await draw('› ');
    await userEvent.keyboard('a');
    await draw('a');
    await userEvent.keyboard('b');
    expect(overlay()?.textContent).toBe('b');
    await draw('X');
    expect(overlay()).toBeNull();
    await userEvent.keyboard('c');
    expect(overlay()).toBeNull();
    await draw('c');
    await userEvent.keyboard('d');
    expect(overlay()?.textContent).toBe('d');
    echo.setConnected(false);
    expect(overlay()).toBeNull();
    await draw('d');
    echo.setConnected(true);
    await userEvent.keyboard('e');
    expect(overlay()).toBeNull();
    await draw('e');
    await userEvent.keyboard('f');
    expect(overlay()?.textContent).toBe('f');
    terminal.textarea!.dispatchEvent(new CompositionEvent('compositionstart'));
    expect(overlay()).toBeNull();
    terminal.textarea!.dispatchEvent(new CompositionEvent('compositionend'));
    await draw('f');
    await userEvent.keyboard('g');
    await draw('g');
    await userEvent.keyboard('h');
    expect(overlay()?.textContent).toBe('h');
    terminal.select(0, 0, 1);
    expect(overlay()).toBeNull();
  });

  it.each([
    ['unknown editor', '$ ', 'a'],
    ['password request', 'Password:\r\n> ', 'a'],
    ['concealed text', '> ', '\x1b[8ma\x1b[m'],
    ['masked text', '> ', '*'],
    ['menu', '❯ 1. Yes ', 'a'],
    ['hidden cursor', '\x1b[?25l› ', 'a'],
    ['wrapped input', 'x'.repeat(50) + '> ', 'a'],
  ])('does not expose typing in a %s', async (_reason, start, response) => {
    await draw(start);
    await userEvent.keyboard('a');
    await draw(response);
    await userEvent.keyboard('b');
    expect(overlay()).toBeNull();
    expect(performance.getEntriesByName(predicted)).toEqual([]);
  });

  it('preserves the scrolled passage when reconnect replaces the output sink', async () => {
    const lines = Array.from({ length: 30 }, (_, index) => `line ${index}\r\n`);
    await draw(lines.join('') + '> ');
    terminal.scrollToLine(7);
    await expect.poll(() => terminal.buffer.active.viewportY).toBe(7);
    const sink = createXtermLogSink(terminal);
    sink.reset({ baseOffset: 0, text: lines.join('') + 'more\r\n> ', truncated: false });
    const replayed = deferred();
    terminal.write('', replayed.resolve);
    await replayed.promise;
    expect(terminal.buffer.active.viewportY).toBe(7);
    const replacement = createXtermLogSink(terminal);
    replacement.reset({ baseOffset: 24, text: lines.slice(3).join('') + '> ', truncated: true });
    const replaced = deferred();
    terminal.write('', replaced.resolve);
    await replaced.promise;
    const buffer = terminal.buffer.active;
    expect(buffer.getLine(buffer.viewportY)?.translateToString(true)).toBe('line 7');
  });
});
