import type { LogSink } from '@emdash/wire/live';
import type { Terminal } from '@xterm/xterm';
import { createTerminalOutput } from '../../../../../../shared/browser/terminal-output';
import { noteTerminalOutput } from './terminal-output-tally';

export type XtermLogSinkOptions = {
  /** Names this output in the renderer stall log's per-session output tally. */
  label?: string;
};

/** Feed desktop PTY output through the same ordered, adaptive writer as the web terminal. */
export function createXtermLogSink(
  terminal: Pick<Terminal, 'reset' | 'write'>,
  { label }: XtermLogSinkOptions = {}
): LogSink {
  return createTerminalOutput(terminal, {
    truncatedNotice: '\r\n[output truncated]\r\n',
    onChars: label ? (length) => noteTerminalOutput(label, length) : undefined,
  });
}
