import { ReplicaLog } from '@emdash/wire/live';
import { makeAutoObservable, reaction, runInAction } from 'mobx';
import type { TerminalGrid } from '../lib/terminal-fit';
import { encodeTerminalKey, type TerminalKey } from '../lib/terminal-keys';
import { readTerminalTheme, TERMINAL_FONT_FAMILY } from '../lib/terminal-theme';
import { TerminalView, type TerminalZoom } from '../lib/terminal-view';
import type { RemoteApi } from '../lib/wire-link';
import type { AppStore } from './app-store';
import { promptOutbox } from './prompt-outbox';

export type TerminalPhase = 'opening' | 'live' | 'failed' | 'stopped';

type SessionOptions = {
  app: AppStore;
  api: RemoteApi;
  conversationId: string;
  bootId: string | undefined;
  sessionStartedAt: number | undefined;
  viewport: HTMLElement;
  onError(message: string): void;
};

/** Font size "Fit to this screen" sizes the grid for: readable on a phone, denser on a desktop. */
function comfortableFontSize(viewportWidth: number): number {
  return viewportWidth < 600 ? 12 : 13;
}

const ERROR_TOAST_INTERVAL_MS = 3_000;

/**
 * One open terminal agent: asks the host to make the session live, mirrors its output into an
 * xterm view, and carries input back. Lives exactly as long as the agent screen showing it.
 */
export class TerminalSession {
  phase: TerminalPhase = 'opening';
  error: string | null = null;
  /** The host terminal's grid, shared with the desktop window. */
  grid: TerminalGrid | null = null;
  zoom: TerminalZoom = 'fit';
  fontSize = 12;
  scrolledBack = false;
  resizing = false;

  private readonly view: TerminalView;
  private log: ReplicaLog | null = null;
  private disposed = false;
  private lastErrorAt = 0;
  private connection = 0;
  private readonly detach: (() => void)[] = [];

  constructor(private readonly options: SessionOptions) {
    this.view = new TerminalView(options.viewport, {
      fontFamily: TERMINAL_FONT_FAMILY,
      theme: readTerminalTheme(),
      onInput: (data) => this.send(data),
      onState: (state) =>
        runInAction(() => {
          this.zoom = state.zoom;
          this.fontSize = state.fontSize;
          this.scrolledBack = state.scrolledBack;
        }),
    });
    makeAutoObservable<
      TerminalSession,
      'view' | 'log' | 'options' | 'disposed' | 'lastErrorAt' | 'connection' | 'detach'
    >(this, {
      view: false,
      log: false,
      options: false,
      disposed: false,
      lastErrorAt: false,
      connection: false,
      detach: false,
    });
    this.detach.push(
      reaction(
        () => this.inputEnabled,
        (enabled) => this.view.setConnected(enabled),
        { fireImmediately: true }
      ),
      reaction(
        () => this.online,
        (online) => {
          this.connection++;
          if (!online) {
            if (this.phase === 'opening' && this.log) {
              void this.log.dispose().catch(() => {});
              this.log = null;
            }
            return;
          }
          if (this.phase === 'opening') void this.open();
          else if (options.app.agentById(options.conversationId)?.running) void this.syncGrid();
        },
        { fireImmediately: true }
      )
    );
  }

  private get online(): boolean {
    const { app, api, bootId, sessionStartedAt, conversationId } = this.options;
    return (
      app.canSend &&
      app.api === api &&
      app.overview?.host.bootId === bootId &&
      app.agentById(conversationId)?.sessionStartedAt === sessionStartedAt
    );
  }

  get inputEnabled(): boolean {
    const { app, conversationId } = this.options;
    return (
      this.online &&
      !!this.options.bootId &&
      this.options.sessionStartedAt != null &&
      this.phase === 'live' &&
      !!app.agentById(conversationId)?.running &&
      promptOutbox(app).thread(conversationId).queue[0]?.status !== 'sending'
    );
  }

  /** Read xterm's current mode at submission, not when an earlier render ran. */
  pasteMode(): boolean | null {
    if (this.disposed || this.phase !== 'live' || (this.options.app.canSend && !this.online)) {
      return null;
    }
    return this.view.modes.bracketedPaste;
  }

  /** Only an explicit Resume may start an agent, never a foreground event or cached route. */
  async open(resume = false): Promise<void> {
    if (this.disposed || !this.online) return;
    const connection = this.connection;
    const { app, api, bootId, conversationId, sessionStartedAt, viewport } = this.options;
    if (!bootId) {
      this.fail('Update Maestro on your computer to open this terminal safely.');
      return;
    }
    if (!resume && !app.agentById(conversationId)?.running) {
      this.phase = 'stopped';
      return;
    }
    runInAction(() => {
      this.phase = 'opening';
      this.error = null;
    });
    try {
      const size = this.view.gridForViewport(comfortableFontSize(viewport.clientWidth));
      const result = await api.remote.openAgent(
        { conversationId, size, runningOnly: !resume },
        { requireConnected: true }
      );
      if (this.disposed || connection !== this.connection) return;
      if (!result.success) {
        if (!resume && result.error.type === 'not-found') {
          runInAction(() => {
            this.phase = 'stopped';
          });
        } else this.fail(result.error.message);
        return;
      }
      // A resumed or replaced process gets its own view when the overview publishes its ID.
      if (result.data.sessionStartedAt !== sessionStartedAt) return;
      const grid = result.data.size ?? size;
      this.view.setGrid(grid);
      runInAction(() => {
        this.grid = grid;
      });
      if (!this.log) {
        this.log = new ReplicaLog(api.remote.output.handle({ conversationId }), {
          store: this.view.createSink(),
        });
      }
      const log = this.log;
      try {
        await log.ready;
      } catch (error) {
        if (this.log === log) {
          this.log = null;
          void log.dispose().catch(() => {});
        }
        throw error;
      }
      if (this.disposed || connection !== this.connection) return;
      runInAction(() => {
        this.phase = 'live';
      });
    } catch (error) {
      if (this.disposed || connection !== this.connection) return;
      this.fail(error instanceof Error ? error.message : 'Could not open this agent');
    }
  }

  /**
   * Re-reads the host terminal's size. The desktop window can resize it at any time and nothing
   * announces that, so this runs whenever the screen comes back. Only for a running agent:
   * asking the host to open a stopped one would start it.
   */
  async syncGrid(): Promise<void> {
    if (this.disposed || !this.online || this.phase !== 'live' || this.resizing) return;
    const { api, bootId, conversationId, sessionStartedAt } = this.options;
    if (!bootId) return;
    const connection = this.connection;
    try {
      const result = await api.remote.openAgent(
        { conversationId, runningOnly: true },
        { requireConnected: true }
      );
      if (
        this.disposed ||
        connection !== this.connection ||
        !result.success ||
        result.data.sessionStartedAt !== sessionStartedAt ||
        !result.data.size
      ) {
        return;
      }
      const grid = result.data.size;
      if (this.grid?.cols === grid.cols && this.grid.rows === grid.rows) return;
      this.view.setGrid(grid);
      runInAction(() => {
        this.grid = grid;
      });
    } catch {
      // Offline; the next sync will catch up.
    }
  }

  /** Writes raw bytes to the agent's terminal. */
  send(data: string): void {
    if (this.disposed || !data || !this.inputEnabled) return;
    const { api, bootId, conversationId, sessionStartedAt } = this.options;
    api.remote
      .sendInput({ conversationId, data, bootId, sessionStartedAt }, { requireConnected: true })
      .then(
        (result) => {
          if (!result.success) this.reportError(result.error.message);
        },
        () => this.reportError('Input not confirmed. Check the terminal before repeating it.')
      );
  }

  sendKey(key: TerminalKey): void {
    this.send(encodeTerminalKey(key, this.view.modes));
  }

  /** Resizes the host terminal — for every viewer — to the grid that fills this screen. */
  async fitToScreen(): Promise<boolean> {
    if (this.disposed || this.resizing || !this.inputEnabled) return false;
    const connection = this.connection;
    const { api, conversationId, viewport } = this.options;
    const grid = this.view.gridForViewport(comfortableFontSize(viewport.clientWidth));
    runInAction(() => {
      this.resizing = true;
    });
    try {
      const result = await api.remote.resize(
        { conversationId, ...grid },
        { requireConnected: true }
      );
      if (this.disposed || connection !== this.connection) return false;
      if (!result.success) {
        this.reportError(result.error.message);
        return false;
      }
      this.view.setGrid(grid);
      this.view.setZoom('fit');
      runInAction(() => {
        this.grid = grid;
      });
      return true;
    } catch {
      this.reportError('Could not reach the host. The terminal was not resized.');
      return false;
    } finally {
      runInAction(() => {
        this.resizing = false;
      });
    }
  }

  setZoom(zoom: TerminalZoom): void {
    this.view.setZoom(zoom);
  }

  zoomBy(delta: number): void {
    this.view.zoomBy(delta);
  }

  jumpToLatest(): void {
    this.view.jumpToLatest();
  }

  focus(): void {
    this.view.focus();
  }

  refreshTheme(): void {
    this.view.setTheme(readTerminalTheme());
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const stop of this.detach) stop();
    void this.log?.dispose().catch(() => {});
    this.log = null;
    this.view.dispose();
  }

  private fail(message: string): void {
    runInAction(() => {
      this.phase = 'failed';
      this.error = message;
    });
  }

  private reportError(message: string): void {
    if (this.disposed) return;
    const now = Date.now();
    if (now - this.lastErrorAt < ERROR_TOAST_INTERVAL_MS) return;
    this.lastErrorAt = now;
    this.options.onError(message);
  }
}
