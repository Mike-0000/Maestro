import type { IDisposable, Terminal } from '@xterm/xterm';

/** `CSI Ps t` window operations that only produce a report (XTWINOPS). */
const WINDOW_REPORTS = new Set([11, 13, 14, 15, 16, 18, 19, 20, 21]);

/** OSC colour queries: `OSC 4 ; n ; ?`, `OSC 10/11/12 ; ?`. */
const COLOR_QUERY_OSCS = [4, 10, 11, 12] as const;

/**
 * Swallows the terminal queries a PTY's program sends (device attributes, status and cursor
 * reports, mode reports, version, window reports, colour queries, DECRQSS, XTGETTCAP, kitty
 * keyboard flags) while `answers()` is false, so of several viewers showing one PTY only one
 * replies. While it is true, xterm's own handlers answer as usual.
 *
 * xterm calls the most recently registered handler first; a handler that returns true stops the
 * sequence there. Handlers registered after this guard (such as the DECRQM answer in `use-pty`)
 * run before it and must check `answers()` themselves.
 */
export function installTerminalQueryGuard(
  terminal: Pick<Terminal, 'parser'>,
  answers: () => boolean
): IDisposable {
  const swallow = () => !answers();
  const parser = terminal.parser;
  const disposables: IDisposable[] = [
    // DA1 (CSI c), DA2 (CSI > c), DA3 (CSI = c).
    parser.registerCsiHandler({ final: 'c' }, swallow),
    parser.registerCsiHandler({ prefix: '>', final: 'c' }, swallow),
    parser.registerCsiHandler({ prefix: '=', final: 'c' }, swallow),
    // DSR, including the cursor position report (CSI 6 n, CSI ? 6 n).
    parser.registerCsiHandler({ final: 'n' }, swallow),
    parser.registerCsiHandler({ prefix: '?', final: 'n' }, swallow),
    // DECRQM (CSI Ps $ p, CSI ? Ps $ p).
    parser.registerCsiHandler({ intermediates: '$', final: 'p' }, swallow),
    parser.registerCsiHandler({ prefix: '?', intermediates: '$', final: 'p' }, swallow),
    // XTVERSION (CSI > q).
    parser.registerCsiHandler({ prefix: '>', final: 'q' }, swallow),
    // Kitty keyboard flags query (CSI ? u).
    parser.registerCsiHandler({ prefix: '?', final: 'u' }, swallow),
    // Window reports (CSI Ps t); other window operations pass.
    parser.registerCsiHandler({ final: 't' }, (params) => {
      const op = params[0];
      return typeof op === 'number' && WINDOW_REPORTS.has(op) && !answers();
    }),
    // DECRQSS (DCS $ q ... ST) and XTGETTCAP (DCS + q ... ST).
    parser.registerDcsHandler({ intermediates: '$', final: 'q' }, swallow),
    parser.registerDcsHandler({ intermediates: '+', final: 'q' }, swallow),
    ...COLOR_QUERY_OSCS.map((ident) =>
      parser.registerOscHandler(ident, (data) => data.includes('?') && !answers())
    ),
  ];
  return {
    dispose() {
      for (const disposable of disposables.splice(0)) disposable.dispose();
    },
  };
}
