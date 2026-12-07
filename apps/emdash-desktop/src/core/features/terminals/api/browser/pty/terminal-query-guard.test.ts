import { Terminal } from '@xterm/xterm';
import { describe, expect, it } from 'vitest';
import { installTerminalQueryGuard } from './terminal-query-guard';

const DA1 = '\x1b[c';
const DA2 = '\x1b[>c';
const DSR_CURSOR = '\x1b[6n';
const DSR_STATUS = '\x1b[5n';
const DECRQM = '\x1b[?2004$p';
const OSC_BACKGROUND = '\x1b]11;?\x07';

async function repliesTo(input: string, answers: boolean): Promise<string[]> {
  const terminal = new Terminal({ allowProposedApi: true });
  const replies: string[] = [];
  terminal.onData((data) => replies.push(data));
  const guard = installTerminalQueryGuard(terminal, () => answers);
  try {
    await new Promise<void>((resolve) => terminal.write(input, resolve));
    return replies;
  } finally {
    guard.dispose();
    terminal.dispose();
  }
}

describe('installTerminalQueryGuard', () => {
  it('lets a non-driver emit nothing for DA, DSR and DECRQM queries', async () => {
    await expect(
      repliesTo(DA1 + DA2 + DSR_CURSOR + DSR_STATUS + DECRQM + OSC_BACKGROUND, false)
    ).resolves.toEqual([]);
  });

  it('lets the driver reply once to each query', async () => {
    const replies = await repliesTo(DA1 + DSR_CURSOR, true);
    expect(replies).toHaveLength(2);
    expect(replies[0]).toMatch(/^\x1b\[\?[\d;]+c$/);
    expect(replies[1]).toBe('\x1b[1;1R');
  });

  it('still prints text and runs non-report sequences for a non-driver', async () => {
    const terminal = new Terminal({ allowProposedApi: true, cols: 20, rows: 5 });
    const guard = installTerminalQueryGuard(terminal, () => false);
    try {
      await new Promise<void>((resolve) => terminal.write('hello\x1b[3;4Hx', resolve));
      const buffer = terminal.buffer.active;
      expect(buffer.getLine(0)?.translateToString(true)).toBe('hello');
      expect(buffer.getLine(2)?.translateToString(true)).toBe('   x');
    } finally {
      guard.dispose();
      terminal.dispose();
    }
  });
});
