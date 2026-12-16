import { WebLinksAddon } from '@xterm/addon-web-links';
import { Terminal, type ITerminalOptions } from '@xterm/xterm';
import {
  FileLinkProvider,
  isPrimaryMouseButton,
} from '@core/features/terminals/api/browser/pty/file-link-provider';
import { buildTerminalFontFamily } from '@core/features/terminals/api/browser/pty/terminal-font';
import { confirmOpenExternalLink } from '@core/features/workbench/api/browser/open-external-link';
import { copyTextToClipboard } from '@core/primitives/desktop-host/browser/host-client';
import { log } from '@core/primitives/logging/browser/logger';
import { cssColorToHex, cssVar } from '@core/primitives/styling/browser/cssVars';
import { disposeTerminalOutput } from '../../../../../../shared/browser/terminal-output';
import { decodeOsc52ClipboardData } from '../../../browser/pty/pty-clipboard';
import { ensureXtermHost } from '../../../browser/pty/xterm-host';
import { attachWebglRenderer } from './canvas-webgl';
import { PtySizeSync, type PtyGrid } from './pty-size-sync';
import { installTerminalQueryGuard } from './terminal-query-guard';
import { getCellMetrics } from './xterm-cell-metrics';

/**
 * Task-terminal scrollback. The main side retains only 1 MB of output per PTY
 * session for replay, so deep scrollback never survives a restart anyway; 10k
 * lines is an order of magnitude beyond realistic scroll review and cuts the
 * dominant per-terminal memory cost ~10× versus the previous 100k.
 */
const SCROLLBACK_LINES = 10_000;

export const TERMINAL_PADDING_PX = 8;
// The DOM renderer cannot draw custom contiguous block glyphs. Keep xterm's
// default line height so ANSI block QR codes have no vertical seams.
export const TERMINAL_LINE_HEIGHT = 1;
export const TERMINAL_LETTER_SPACING = 0;

// ── Theme helpers ─────────────────────────────────────────────────────────────

export interface SessionTheme {
  override?: ITerminalOptions['theme'];
  /** Optional per-mount bottom inset; other sides retain the standard terminal padding. */
  paddingBottom?: number;
}

export type FrontendPtyConnector = {
  connect(terminal: Terminal): Promise<() => void> | (() => void);
  /**
   * Streams the session's output into another, read-only terminal: the retained output first,
   * then live. Independent of `connect`; several mirrors may be open at once.
   */
  mirror?(terminal: Terminal): Promise<() => void> | (() => void);
  sendInput?(data: string): void;
  resize?(cols: number, rows: number): void;
};

/** xterm theme keys for the 16 ANSI colours and the `--xterm-ansi-*` tokens that define them. */
export const XTERM_ANSI_COLOR_VARS = {
  black: '--xterm-ansi-black',
  red: '--xterm-ansi-red',
  green: '--xterm-ansi-green',
  yellow: '--xterm-ansi-yellow',
  blue: '--xterm-ansi-blue',
  magenta: '--xterm-ansi-magenta',
  cyan: '--xterm-ansi-cyan',
  white: '--xterm-ansi-white',
  brightBlack: '--xterm-ansi-bright-black',
  brightRed: '--xterm-ansi-bright-red',
  brightGreen: '--xterm-ansi-bright-green',
  brightYellow: '--xterm-ansi-bright-yellow',
  brightBlue: '--xterm-ansi-bright-blue',
  brightMagenta: '--xterm-ansi-bright-magenta',
  brightCyan: '--xterm-ansi-bright-cyan',
  brightWhite: '--xterm-ansi-bright-white',
} as const satisfies Partial<Record<keyof NonNullable<ITerminalOptions['theme']>, string>>;

export function readXtermCssVars(): ITerminalOptions['theme'] {
  const color = (name: string) => cssColorToHex(cssVar(name));
  const theme: NonNullable<ITerminalOptions['theme']> = {
    background: color('--xterm-bg'),
    foreground: color('--xterm-fg'),
    cursor: color('--xterm-cursor'),
    cursorAccent: color('--xterm-cursor-accent'),
    selectionBackground: color('--xterm-selection-bg'),
    selectionForeground: color('--xterm-selection-fg'),
  };
  // The palette follows the app theme; an undefined token keeps xterm's default for that slot.
  for (const [key, name] of Object.entries(XTERM_ANSI_COLOR_VARS)) {
    const value = cssVar(name);
    if (value) theme[key as keyof typeof XTERM_ANSI_COLOR_VARS] = cssColorToHex(value);
  }
  return theme;
}

function resolveOverride(override: NonNullable<ITerminalOptions['theme']>) {
  const resolved: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(override)) {
    const varName =
      typeof value === 'string' ? /^var\((--[\w-]+)\)$/.exec(value.trim())?.[1] : undefined;
    resolved[key] = varName ? cssColorToHex(cssVar(varName)) : value;
  }
  return resolved as ITerminalOptions['theme'];
}

export function buildTheme(theme?: SessionTheme): ITerminalOptions['theme'] {
  if (theme?.override) return { ...readXtermCssVars(), ...resolveOverride(theme.override) };
  return readXtermCssVars();
}

function shallowEqualRecords(a: object | undefined, b: object | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  const aRecord = a as Record<string, unknown>;
  const bRecord = b as Record<string, unknown>;
  const aKeys = Object.keys(aRecord);
  if (aKeys.length !== Object.keys(bRecord).length) return false;
  return aKeys.every((key) => Object.is(aRecord[key], bRecord[key]));
}

function sessionThemesEqual(a: SessionTheme | undefined, b: SessionTheme | undefined): boolean {
  if (a === b) return true;
  return (
    a?.paddingBottom === b?.paddingBottom &&
    shallowEqualRecords(a?.override ?? undefined, b?.override ?? undefined)
  );
}

// ── FrontendPty ───────────────────────────────────────────────────────────────

/**
 * Frontend counterpart to the main-process Pty interface.
 *
 * Owns the xterm Terminal instance for the full lifetime of the session.
 * The terminal is created synchronously during construction and opened into
 * an off-screen container. Call connect() to subscribe to the main-process
 * ring buffer and live IPC events — this writes historical output directly
 * to xterm and sets up ongoing data delivery without any renderer-side buffer.
 *
 * DOM management is handled via mount() / unmount():
 *  - mount()   → appends ownedContainer to the visible mount target
 *  - unmount() → moves ownedContainer back to the off-screen host
 *
 * Lifecycle: created and owned by PtySession (stores/pty-session.ts), one per
 * live session. Survives React component unmounts (e.g. navigating away from a
 * task), and is disposed only when the entity (terminal or conversation) is
 * explicitly deleted.
 */
export class FrontendPty {
  /** All live FrontendPty instances — used for app-wide operations (e.g. theme updates). */
  static readonly all = new Set<FrontendPty>();
  /** Lookup from session ID to live FrontendPty — used by the resize controller to fan out grid resizes. */
  static readonly bySession = new Map<string, FrontendPty>();
  readonly terminal: Terminal;
  readonly ownedContainer: HTMLDivElement;
  private theme?: SessionTheme;
  private offData: (() => void) | null = null;
  private webglRefCount = 0;
  private detachWebgl: (() => void) | null = null;
  /** Who sizes this PTY among the host's viewers; see `PtySizeSync`. */
  private readonly sizeSync: PtySizeSync;
  private readonly queryGuard: { dispose(): void };
  /** The published size this viewer shows scaled down (it does not drive the PTY), or null. */
  private scaledGrid: PtyGrid | null = null;
  private scaleObserver: ResizeObserver | null = null;

  constructor(
    readonly sessionId: string,
    theme?: SessionTheme,
    onOpenFile?: (filePath: string) => void,
    onOpenExternal?: (filePath: string) => void,
    private readonly connector: FrontendPtyConnector = noopConnector()
  ) {
    this.theme = theme;
    this.ownedContainer = document.createElement('div');
    Object.assign(this.ownedContainer.style, {
      width: '100%',
      height: '100%',
    });
    ensureXtermHost().appendChild(this.ownedContainer);

    this.terminal = new Terminal({
      cols: 120,
      rows: 32,
      scrollback: SCROLLBACK_LINES,
      // NOTE: convertEol must stay false (the default). The PTY/app owns line
      // discipline; rewriting bare \n to \r\n corrupts raw-mode TUIs (tmux, claude
      // code) that use \n as "line feed, keep column" — yanking the cursor to
      // column 0 and mangling column alignment, while leaving plain shells fine.
      fontFamily: buildTerminalFontFamily(),
      fontSize: 13,
      lineHeight: TERMINAL_LINE_HEIGHT,
      letterSpacing: TERMINAL_LETTER_SPACING,
      allowProposedApi: true,
      scrollOnUserInput: false,
      linkHandler: {
        activate: (_event: MouseEvent, text: string) => {
          if (!isPrimaryMouseButton(_event)) return;
          confirmOpenExternalLink(text, (error) => {
            log.warn('FrontendPty: failed to open external link', { text, error });
          });
        },
      },
      theme: buildTheme(theme),
    });

    // Keep xterm on its DOM renderer by default: CanvasAddon repaints the full
    // canvas on resize, which makes panel/sidebar transitions visibly flicker.
    // Canvas live tiles opt into WebGL via enableWebgl().

    const webLinksAddon = new WebLinksAddon((event, uri) => {
      if (!isPrimaryMouseButton(event)) return;
      event.preventDefault();
      confirmOpenExternalLink(uri);
    });

    this.terminal.loadAddon(webLinksAddon);
    if (onOpenFile && onOpenExternal) {
      this.terminal.registerLinkProvider(
        new FileLinkProvider(this.terminal, onOpenFile, onOpenExternal)
      );
    }

    this.terminal.parser.registerOscHandler(52, (data) => {
      const text = decodeOsc52ClipboardData(data);
      if (text === null) return false;

      void copyTextToClipboard(text).catch((error) => {
        log.warn('FrontendPty: failed to write OSC 52 clipboard payload', { error });
      });
      return true;
    });

    // Of several viewers showing this PTY, only the one that drives its size answers queries.
    this.queryGuard = installTerminalQueryGuard(this.terminal, () => this.answersQueries);
    this.sizeSync = new PtySizeSync(sessionId, {
      resizeGrid: (cols, rows) => this.resizeGrid(cols, rows),
      resizeBackend: (cols, rows) => this.resizeBackend(cols, rows),
      showScaled: (grid) => this.showScaled(grid),
    });

    this.terminal.open(this.ownedContainer);

    // xterm v6 insets .xterm-screen by padding on the .xterm element and subtracts
    // padding-left/padding-top in its coordinate math (getCoordsRelativeToElement),
    // so padding must live here — not on the parent ownedContainer.
    const el = (this.terminal as unknown as { element?: HTMLElement }).element;
    if (el) {
      el.style.width = '100%';
      el.style.height = '100%';
      el.style.boxSizing = 'border-box';
      el.style.padding = `${TERMINAL_PADDING_PX}px`;
      this.applyElementTheme(theme);
    }

    FrontendPty.all.add(this);
    FrontendPty.bySession.set(this.sessionId, this);
  }

  /**
   * Applies a per-mount theme. Callers pass a fresh object on every React render, so an
   * unchanged theme must be a no-op: each `options.theme` assignment makes xterm repaint every
   * row and (DOM renderer) rewrite its stylesheet, which re-renders multiplied into jank.
   */
  setTheme(theme?: SessionTheme): void {
    if (sessionThemesEqual(this.theme, theme)) return;
    this.theme = theme;
    this.applyTerminalTheme(buildTheme(theme));
    this.applyElementTheme(theme);
    if (this.scaledGrid) this.fitScale();
  }

  /** Re-resolves CSS theme variables (app theme changed) and repaints only if colors changed. */
  refreshTheme(): void {
    this.applyTerminalTheme(buildTheme(this.theme));
    this.applyElementTheme(this.theme);
  }

  private applyTerminalTheme(next: ITerminalOptions['theme']): void {
    if (shallowEqualRecords(this.terminal.options.theme, next)) return;
    this.terminal.options.theme = next;
  }

  private applyElementTheme(theme?: SessionTheme): void {
    const element = this.terminal.element;
    if (!element) return;
    const paddingBottom = `${theme?.paddingBottom ?? TERMINAL_PADDING_PX}px`;
    if (element.style.paddingBottom !== paddingBottom) element.style.paddingBottom = paddingBottom;
    const background = theme?.override?.background ?? 'var(--xterm-bg)';
    if (element.style.backgroundColor !== background) element.style.backgroundColor = background;
  }

  clear(): void {
    this.terminal.clear();
    this.terminal.clearSelection();
  }

  /**
   * Subscribe to the runtime-backed retained output log and mark status as
   * ready once the connector has replayed its snapshot.
   */
  async connect(): Promise<void> {
    this.offData?.();
    this.offData = null;
    this.offData = await this.connector.connect(this.terminal);
  }

  /** True when the session's output can be streamed into a second terminal. */
  get canMirror(): boolean {
    return this.connector.mirror !== undefined;
  }

  /** Streams this session's output into `terminal` (see `mountTerminalMirror`). */
  async connectMirror(terminal: Terminal): Promise<() => void> {
    return (await this.connector.mirror?.(terminal)) ?? (() => {});
  }

  sendInput(data: string): void {
    this.connector.sendInput?.(data);
  }

  /** Resizes the PTY itself. Only `PtySizeSync` calls this, and only while this viewer drives. */
  resizeBackend(cols: number, rows: number): void {
    this.connector.resize?.(cols, rows);
  }

  /**
   * True when this viewer answers the PTY's terminal queries (it drives the PTY's size, or no
   * viewer does and this one is responsible). Handlers that answer queries themselves check it.
   */
  get answersQueries(): boolean {
    return this.sizeSync.answersQueries;
  }

  /**
   * The pane's grid for this terminal changed. Fits the xterm grid when this viewer drives the
   * PTY; a viewer that does not keeps the PTY's size and shows it scaled to fit.
   */
  fitGrid(cols: number, rows: number): void {
    this.sizeSync.fit({ cols, rows });
  }

  /**
   * Asks for the PTY to be `cols` x `rows` (the pane controller's debounced broadcast). Resizes
   * the PTY when this viewer drives it; otherwise the terminal follows the driver's size.
   */
  requestSize(cols: number, rows: number): void {
    this.sizeSync.request({ cols, rows });
  }

  private resizeGrid(cols: number, rows: number): void {
    if (this.terminal.cols !== cols || this.terminal.rows !== rows) {
      try {
        this.terminal.resize(cols, rows);
      } catch (error) {
        log.warn('FrontendPty: grid resize failed', { sessionId: this.sessionId, error });
      }
    }
    if (this.scaledGrid) this.fitScale();
  }

  /**
   * Shows the grid at its own size, centred and scaled down (never up) to fit the pane, with
   * the terminal background around it; null restores the normal fill-the-pane layout.
   */
  private showScaled(grid: PtyGrid | null): void {
    const element = this.terminal.element;
    if (!grid) {
      if (!this.scaledGrid) return;
      this.scaledGrid = null;
      this.scaleObserver?.disconnect();
      this.scaleObserver = null;
      Object.assign(this.ownedContainer.style, {
        position: '',
        overflow: '',
        backgroundColor: '',
      });
      if (element) {
        Object.assign(element.style, {
          position: '',
          left: '',
          top: '',
          width: '100%',
          height: '100%',
          transform: '',
          transformOrigin: '',
        });
      }
      return;
    }
    const wasScaled = this.scaledGrid !== null;
    this.scaledGrid = grid;
    if (!wasScaled) {
      // The grid is taken out of flow (absolute), so its own size never widens the pane: the
      // pane keeps the size its layout gives it, and the scale is measured against that.
      Object.assign(this.ownedContainer.style, {
        position: 'relative',
        overflow: 'hidden',
        backgroundColor: this.theme?.override?.background ?? 'var(--xterm-bg)',
      });
      if (element) {
        Object.assign(element.style, {
          position: 'absolute',
          left: '50%',
          top: '50%',
          transform: 'translate(-50%, -50%)',
          transformOrigin: 'center',
        });
      }
      const Observer = this.ownedContainer.ownerDocument.defaultView?.ResizeObserver;
      if (Observer) {
        this.scaleObserver = new Observer(() => this.fitScale());
        this.scaleObserver.observe(this.ownedContainer);
      }
    }
    this.fitScale();
  }

  private fitScale(): void {
    const element = this.terminal.element;
    const cell = getCellMetrics(this.terminal);
    if (!this.scaledGrid || !element || !cell) return;
    const paddingBottom = this.theme?.paddingBottom ?? TERMINAL_PADDING_PX;
    const width = this.terminal.cols * cell.width + 2 * TERMINAL_PADDING_PX;
    const height = this.terminal.rows * cell.height + TERMINAL_PADDING_PX + paddingBottom;
    element.style.width = `${width}px`;
    element.style.height = `${height}px`;
    const availableWidth = this.ownedContainer.clientWidth;
    const availableHeight = this.ownedContainer.clientHeight;
    // Parked off-screen (1 px host): keep the last scale until it is shown again.
    if (availableWidth <= 1 || availableHeight <= 1) return;
    const scale = Math.min(1, availableWidth / width, availableHeight / height);
    // Centred on the pane, then scaled down about its centre (never up).
    element.style.transform =
      scale < 1 ? `translate(-50%, -50%) scale(${scale})` : 'translate(-50%, -50%)';
  }

  /**
   * Opt-in WebGL renderer for canvas live tiles. Task-view terminals stay on
   * the DOM renderer. Ref-counted so a shared FrontendPty can be shown in both.
   */
  enableWebgl(): () => void {
    this.webglRefCount += 1;
    if (this.webglRefCount === 1 && !this.detachWebgl) {
      this.detachWebgl = attachWebglRenderer(this.terminal);
    }
    return () => {
      this.webglRefCount = Math.max(0, this.webglRefCount - 1);
      if (this.webglRefCount > 0) return;
      this.detachWebgl?.();
      this.detachWebgl = null;
    };
  }

  /**
   * Append ownedContainer to a visible mount target.
   * If targetDims are provided the terminal is resized BEFORE the appendChild
   * to eliminate the flash caused by a post-mount resize.
   */
  mount(mountTarget: HTMLElement, targetDims?: { cols: number; rows: number }): void {
    if (targetDims) this.fitGrid(targetDims.cols, targetDims.rows);
    mountTarget.appendChild(this.ownedContainer);
    this.followWindow();
    this.sizeSync.setMounted(true);
    // Force a repaint after reparenting in the DOM.
    const t = this.terminal;
    const view = this.ownedContainer.ownerDocument.defaultView ?? window;
    view.requestAnimationFrame(() => {
      try {
        if ((t as unknown as { _isDisposed?: boolean })._isDisposed) return;
        t.refresh(0, t.rows - 1);
      } catch {}
    });
  }

  /**
   * Move ownedContainer back to the off-screen host (tab deactivated /
   * TerminalPane unmounting).  Must be called after all ResizeObservers on
   * the visible mount target have been disconnected.
   *
   * While parked, xterm's render service pauses itself: the host sits outside
   * the viewport, so the core IntersectionObserver reports zero intersection
   * and refreshes are skipped until the terminal is mounted again. The text
   * buffer stays intact for an instant, pixel-faithful restore.
   */
  unmount(): void {
    this.sizeSync.setMounted(false);
    ensureXtermHost().appendChild(this.ownedContainer);
    this.followWindow();
  }

  /**
   * A terminal can move between windows: a task popped out into its own window shows its
   * terminals there. Opening an already opened terminal again only points xterm at the window
   * its element now lives in, for its animation frames, focus and pixel ratio.
   */
  private followWindow(): void {
    try {
      this.terminal.open(this.ownedContainer);
    } catch {}
  }

  /**
   * Permanently dispose this session (terminal or conversation deleted).
   * Tears down the runtime output binding, disposes the xterm Terminal, and
   * removes the owned container from the DOM.
   */
  dispose(): void {
    FrontendPty.all.delete(this);
    FrontendPty.bySession.delete(this.sessionId);
    this.offData?.();
    this.offData = null;
    this.detachWebgl?.();
    this.detachWebgl = null;
    this.webglRefCount = 0;
    this.sizeSync.dispose();
    this.queryGuard.dispose();
    disposeTerminalOutput(this.terminal);
    this.scaleObserver?.disconnect();
    this.scaleObserver = null;
    try {
      this.terminal.dispose();
    } catch {}
    try {
      this.ownedContainer.remove();
    } catch {}
  }
}

function noopConnector(): FrontendPtyConnector {
  return {
    connect() {
      return () => {};
    },
  };
}

// ── Session lookup ────────────────────────────────────────────────────────────

/** Returns the live FrontendPty for the given session ID, or undefined if not yet connected. */
export function getFrontendPty(sessionId: string): FrontendPty | undefined {
  return FrontendPty.bySession.get(sessionId);
}

// ── App-wide helpers ──────────────────────────────────────────────────────────

/** Apply a theme to all live terminals. Called on app-level theme change. */
export function applyThemeToAll(theme?: SessionTheme): void {
  for (const pty of FrontendPty.all) {
    if (theme) {
      pty.setTheme(theme);
    } else {
      pty.refreshTheme();
    }
  }
}

/** Dispose all live FrontendPty instances. Called on app teardown. */
export function disposeAllPtys(): void {
  for (const pty of [...FrontendPty.all]) {
    pty.dispose();
  }
}
