import { describe, expect, it, vi } from 'vitest';
import { takeTerminalOutputTally } from '@core/features/terminals/api/browser/pty/terminal-output-tally';
import { createXtermLogSink } from '@core/features/terminals/api/browser/pty/xterm-log-sink';

/** Simulates xterm's asynchronous FIFO. reset(), unlike write(), is synchronous. */
class QueuedTerminal {
  readonly writes: string[] = [];
  readonly queue: (() => void)[] = [];
  screen = '';

  reset(): void {
    this.screen = '';
  }

  write(data: string, done?: () => void): void {
    this.writes.push(data);
    this.queue.push(() => {
      this.screen += data;
      done?.();
    });
  }

  parse(): void {
    while (this.queue.length) this.queue.shift()!();
  }
}

describe('createXtermLogSink', () => {
  it('forwards the first echo immediately and coalesces the burst behind it', async () => {
    const terminal = new QueuedTerminal();
    const sink = createXtermLogSink(terminal);
    sink.append('a');
    sink.append('b');
    sink.append('c');
    expect(terminal.writes).toEqual(['a']);
    await Promise.resolve();
    expect(terminal.writes).toEqual(['a', 'bc']);
    terminal.parse();
    expect(terminal.screen).toBe('abc');
  });

  it('keeps partial appends in order and never splits a surrogate pair', async () => {
    const terminal = new QueuedTerminal();
    const sink = createXtermLogSink(terminal);
    const text = 'a'.repeat(16 * 1024 - 1) + '😀' + 'b'.repeat(130_000);
    sink.reset({ baseOffset: 0, text, truncated: false });
    sink.append('prefix');
    sink.append(text);
    sink.append('tail');
    await Promise.resolve();
    terminal.parse();
    expect(terminal.screen).toBe(`${text}prefix${text}tail`);
    for (const piece of terminal.writes) {
      expect(piece.length).toBeLessThanOrEqual(64 * 1024);
      expect(piece).not.toMatch(/[\ud800-\udbff]$/u);
      expect(piece).not.toMatch(/^[\udc00-\udfff]/u);
    }
  });

  it('shrinks expensive parse pieces and grows them again for cheap output', () => {
    let now = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
    try {
      const terminal = new QueuedTerminal();
      const sink = createXtermLogSink(terminal);
      const text = 'x'.repeat(64 * 1024);
      sink.append(text);
      const first = terminal.writes[0]!.length;
      while (terminal.queue.length) {
        now += 8;
        terminal.queue.shift()!();
      }
      terminal.writes.length = 0;
      sink.append(text);
      const smaller = terminal.writes[0]!.length;
      expect(smaller).toBeLessThan(first);
      terminal.parse();
      terminal.writes.length = 0;
      sink.append(text);
      expect(terminal.writes[0]!.length).toBeGreaterThan(smaller);
      terminal.parse();
      expect(terminal.screen).toBe(text.repeat(3));
    } finally {
      clock.mockRestore();
    }
  });

  it('tallies the output it receives under its label', () => {
    const sink = createXtermLogSink(new QueuedTerminal(), { label: 'conversation c1' });
    takeTerminalOutputTally();
    sink.reset({ baseOffset: 0, text: 'abc', truncated: false });
    sink.append('de');
    expect(takeTerminalOutputTally()).toEqual([{ label: 'conversation c1', chars: 5 }]);
  });

  it('resets before retained text and appends the live suffix after it', async () => {
    const terminal = new QueuedTerminal();
    terminal.screen = 'previous';
    const sink = createXtermLogSink(terminal);
    sink.reset({ baseOffset: 0, text: 'hello', truncated: false });
    expect(terminal.screen).toBe('');
    sink.append('\nworld');
    await Promise.resolve();
    terminal.parse();
    expect(terminal.screen).toBe('hello\nworld');
  });

  it('fences outstanding writes across resets, empty snapshots and sink replacement', async () => {
    const terminal = new QueuedTerminal();
    const old = createXtermLogSink(terminal);
    old.append('stale');
    old.append('coalesced');
    old.reset({ baseOffset: 0, text: 'superseded', truncated: false });
    const sink = createXtermLogSink(terminal);
    sink.reset({ baseOffset: 1024, text: 'tail', truncated: true });
    old.reset({ baseOffset: 0, text: 'late', truncated: false });
    old.append('late');
    sink.append('!');
    await Promise.resolve();
    terminal.parse();
    expect(terminal.screen).toBe('\r\n[output truncated]\r\ntail!');
    sink.append('stale');
    sink.reset({ baseOffset: 0, text: '', truncated: false });
    terminal.parse();
    expect(terminal.screen).toBe('');
  });
});
