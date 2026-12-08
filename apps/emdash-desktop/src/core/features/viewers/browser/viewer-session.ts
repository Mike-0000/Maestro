import { createScope } from '@emdash/shared/concurrency';
import { observe, remote } from '@emdash/wire/state';
import { log } from '@core/primitives/logging/browser/logger';
import type { ViewersClient } from '../api/browser/client';
import { viewersContract } from '../api/contract';
import {
  HOST_DEVICE_SCOPE,
  VIEWER_BEAT_INTERVAL_MS,
  VIEWER_BEAT_TIMEOUT_MS,
  VIEWER_IDLE_MS,
  VIEWER_INPUT_BEAT_MIN_MS,
  type HelloOutput,
  type Viewer,
  type ViewersState,
} from '../api/schemas';

/** The events that count as the developer using this page. */
const INPUT_EVENTS = ['keydown', 'pointerdown', 'wheel', 'touchstart'] as const;

export type ViewerSessionTimers = {
  now(): number;
  every(ms: number, callback: () => void): () => void;
  after(ms: number, callback: () => void): () => void;
};

const browserTimers: ViewerSessionTimers = {
  now: () => Date.now(),
  every: (ms, callback) => {
    const id = setInterval(callback, ms);
    return () => clearInterval(id);
  },
  after: (ms, callback) => {
    const id = setTimeout(callback, ms);
    return () => clearTimeout(id);
  },
};

export type ViewerSessionDeps = {
  viewerId: string;
  getClient: () => Promise<ViewersClient>;
  /** What this page calls itself; the host prefers the paired device's name. */
  describe: () => { name: string; platform: string };
  /** Receives every state from the host (the brain role). */
  applyState: (state: ViewersState) => void;
  /** Subscribes this page's inbox and notices before it can be granted the lease. */
  startRelay: () => Promise<void>;
  setDeviceScope: (scope: string) => void;
  /** Shows a short notice (the app's toast). */
  toast: (message: string) => void;
  /** Where input and page lifecycle events are heard; null where there is no window. */
  target: Pick<Window, 'addEventListener' | 'removeEventListener'> | null;
  /**
   * Say `bye` on `pagehide`. Off for the host window: a reloaded host window replaces its old
   * viewer in one step on `hello`, while a `bye` first would hand the lease to a client for the
   * moment in between and then take it back (reloading that client).
   */
  byeOnPageHide?: boolean;
  /** The page's visibility, for an immediate beat when it comes back. */
  isVisible?: () => boolean;
  timers?: ViewerSessionTimers;
};

/**
 * This page as a viewer of the host: `hello` at start, a beat every 5 s and at once on input after
 * 5 s idle (at most once a second), `hello` again when a beat says the host forgot this page, and
 * `bye` on `pagehide`. Feeds the host's viewers state to the brain role, and shows one toast when
 * a new device joins.
 */
export class ViewerSession {
  private readonly scope = createScope({ label: 'viewer-session' });
  private readonly timers: ViewerSessionTimers;
  private started = false;
  private stopped = false;
  private helloInFlight: Promise<void> | undefined;
  private beatInFlight = false;
  private inputSinceBeat = false;
  private lastInputAt = Number.NEGATIVE_INFINITY;
  private lastInputBeatAt = Number.NEGATIVE_INFINITY;
  /** The host's active viewer, from the last state. */
  private activeViewer: string | null = null;
  /** An input beat asked for while one was in flight; sent when it lands. */
  private beatAgain = false;
  private knownDevices: Set<string> | undefined;
  private hello: HelloOutput | undefined;

  constructor(private readonly deps: ViewerSessionDeps) {
    this.timers = deps.timers ?? browserTimers;
  }

  /** What `hello` answered, once it has. */
  get identity(): HelloOutput | undefined {
    return this.hello;
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.listen();
    this.scope.add(this.timers.every(VIEWER_BEAT_INTERVAL_MS, () => void this.beat()));
    void this.boot();
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    void this.scope.dispose();
  }

  /**
   * Records input. Beats at once (at most once a second) when the page had been idle, or when
   * another viewer is active, so the host moves `active` (and the terminal driver) here without
   * waiting for the next regular beat.
   */
  noteInput(): void {
    const now = this.timers.now();
    const wasIdle = now - this.lastInputAt >= VIEWER_IDLE_MS;
    this.lastInputAt = now;
    this.inputSinceBeat = true;
    const elsewhere = this.activeViewer !== this.deps.viewerId;
    if ((wasIdle || elsewhere) && now - this.lastInputBeatAt >= VIEWER_INPUT_BEAT_MIN_MS) {
      this.lastInputBeatAt = now;
      if (this.beatInFlight) this.beatAgain = true;
      else void this.beat();
    }
  }

  /** Sends one beat; says hello again when the host no longer knows this page. */
  async beat(): Promise<void> {
    if (this.stopped || this.beatInFlight || !this.hello) return;
    this.beatInFlight = true;
    const active = this.inputSinceBeat;
    this.inputSinceBeat = false;
    // How long ago the latest input was, so the host compares input times, not beat times.
    const idleMs = active
      ? Math.min(
          Math.max(0, Math.round(this.timers.now() - this.lastInputAt)),
          VIEWER_BEAT_TIMEOUT_MS
        )
      : undefined;
    try {
      const client = await this.deps.getClient();
      const { known } = await client.beat({ viewerId: this.deps.viewerId, active, idleMs });
      if (!known) await this.sayHello();
    } catch (error) {
      // The link is down; the next beat tries again and still reports this input.
      if (active) this.inputSinceBeat = true;
      log.debug('viewers: beat failed', { error: String(error) });
    } finally {
      this.beatInFlight = false;
    }
    if (this.beatAgain && !this.stopped) {
      this.beatAgain = false;
      await this.beat();
    }
  }

  /** Tells the host this page is going away. */
  bye(): void {
    if (this.stopped) return;
    void this.deps
      .getClient()
      .then((client) => client.bye({ viewerId: this.deps.viewerId }))
      .catch(() => undefined);
  }

  private async boot(): Promise<void> {
    try {
      await this.deps.startRelay();
    } catch (error) {
      log.warn('viewers: relay unavailable', { error: String(error) });
    }
    await this.sayHello();
    if (this.stopped) return;
    try {
      const client = await this.deps.getClient();
      const model = remote(viewersContract.state, client.state, { lingerMs: 15_000 });
      observe(
        model(undefined).states.state,
        (current) => {
          if (current.status === 'error' || current.value === undefined) return;
          this.accept(current.value);
        },
        { scope: this.scope }
      );
    } catch (error) {
      log.error('viewers: state unavailable', { error: String(error) });
    }
  }

  private sayHello(): Promise<void> {
    this.helloInFlight ??= this.helloUntilAnswered().finally(() => {
      this.helloInFlight = undefined;
    });
    return this.helloInFlight;
  }

  private async helloUntilAnswered(): Promise<void> {
    while (!this.stopped) {
      try {
        const client = await this.deps.getClient();
        const answer = await client.hello({
          viewerId: this.deps.viewerId,
          ...this.deps.describe(),
        });
        this.hello = answer;
        this.deps.setDeviceScope(answer.scope);
        return;
      } catch (error) {
        log.warn('viewers: hello failed; trying again', { error: String(error) });
        await new Promise<void>((resolve) => {
          const cancel = this.timers.after(VIEWER_BEAT_INTERVAL_MS, resolve);
          this.scope.add(() => {
            cancel();
            resolve();
          });
        });
      }
    }
  }

  private accept(state: ViewersState): void {
    this.activeViewer = state.active;
    this.deps.applyState(state);
    this.toastNewDevices(state.viewers);
  }

  private toastNewDevices(viewers: readonly Viewer[]): void {
    const deviceOf = (viewer: Viewer) => viewer.deviceId ?? HOST_DEVICE_SCOPE;
    if (!this.knownDevices) {
      // The first state is what was already here: nothing has joined yet.
      this.knownDevices = new Set(viewers.map(deviceOf));
      return;
    }
    for (const viewer of viewers) {
      const device = deviceOf(viewer);
      if (this.knownDevices.has(device)) continue;
      this.knownDevices.add(device);
      if (viewer.viewerId === this.deps.viewerId) continue;
      this.deps.toast(`${viewer.name} joined`);
    }
  }

  private listen(): void {
    const target = this.deps.target;
    if (!target) return;
    const onInput = () => this.noteInput();
    const onPageHide = () => this.bye();
    const onVisibility = () => {
      if (this.deps.isVisible?.() ?? true) void this.beat();
    };
    for (const type of INPUT_EVENTS) {
      target.addEventListener(type, onInput, { capture: true, passive: true });
    }
    const sayBye = this.deps.byeOnPageHide ?? true;
    if (sayBye) target.addEventListener('pagehide', onPageHide);
    target.addEventListener('visibilitychange', onVisibility);
    this.scope.add(() => {
      for (const type of INPUT_EVENTS) target.removeEventListener(type, onInput, { capture: true });
      if (sayBye) target.removeEventListener('pagehide', onPageHide);
      target.removeEventListener('visibilitychange', onVisibility);
    });
  }
}
