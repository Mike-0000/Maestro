import type {
  RemoteAgent,
  RemoteOverview,
  RemoteProject,
} from '@emdash/core/services/remote-control/api';
import { ReplicaState } from '@emdash/wire/live';
import { makeAutoObservable, observable, reaction, runInAction } from 'mobx';
import {
  countNeedingAttention,
  filterAgents,
  groupAgents,
  type AgentGroup,
} from '../lib/agent-groups';
import { reconnectDelayMs } from '../lib/backoff';
import { OfflineCache } from '../lib/offline-cache';
import {
  deviceKeyOf,
  fetchSession,
  pairDevice,
  signOut,
  type PairFailure,
  type SessionInfo,
} from '../lib/session-api';
import {
  createWireLink,
  wireUrlFor,
  type LinkStatus,
  type RemoteApi,
  type WireLink,
} from '../lib/wire-link';
import { startPromptOutbox } from './prompt-outbox';
import { routePath, type Router } from './router';

/** Cached is a local preview, not authority to make host calls. */
export type AppPhase = 'loading' | 'unreachable' | 'unpaired' | 'cached' | 'paired';
export type Toast = { id: number; text: string; tone: 'info' | 'error' };

type UnpairedReason = 'expired' | 'changed' | 'signing-out' | 'pending' | 'signed-out' | null;
type Runtime = {
  epoch: number;
  loading: boolean;
  retries: number;
  verification: number;
  retry?: number;
  grace?: number;
  snapshotDeadline?: number;
  persist?: number;
  scrollTimer?: number;
  replica?: ReplicaState<RemoteOverview>;
  attach?: AbortController;
  pendingSignOut?: string;
  purge?: Promise<void>;
};

const SIGN_OUT_KEY = 'maestro:pending-signout';
const PAIRED_KEY = 'maestro:pairing-changed';
const TOAST_MS = 4_000;
const RECONNECTING_GRACE_MS = 800;
const SNAPSHOT_TIMEOUT_MS = 20_000;

/** Session, connection and the live overview of the host: everything above a single agent. */
export class AppStore {
  phase: AppPhase = 'loading';
  session: SessionInfo | null = null;
  unpairedReason: UnpairedReason = null;
  overview: RemoteOverview | null = null;
  linkStatus: LinkStatus = 'connecting';
  linkUp = false;
  linkUpAt = 0;
  slow = false;
  lastSyncedAt = 0;
  staleSince = 0;
  projectFilter: string | null = null;
  showArchived = false;
  listScroll = 0;
  toasts: Toast[] = [];
  now = Date.now();

  private readonly cache = new OfflineCache();
  private readonly runtime: Runtime = { epoch: 0, loading: false, retries: 0, verification: 0 };
  private link: WireLink | null = null;
  private synced = false;
  private resuming = false;
  private hasLiveOverview = false;
  private nextToastId = 1;

  constructor(private readonly router: Router) {
    makeAutoObservable<AppStore, 'link' | 'runtime' | 'cache' | 'router' | 'nextToastId'>(this, {
      runtime: false,
      cache: false,
      router: false,
      listScroll: false,
      nextToastId: false,
      link: observable.ref,
      overview: observable.ref,
      session: observable.ref,
    });
  }

  start(): () => void {
    const runtime = this.runtime;
    try {
      runtime.pendingSignOut = localStorage.getItem(SIGN_OUT_KEY) ?? undefined;
    } catch {
      // Some private contexts have no storage. Keep the intent for this page's lifetime.
    }
    if (runtime.pendingSignOut) this.enterUnpaired('pending');
    else void this.loadSession();

    // Network Information change also fires for routine bandwidth and RTT fluctuations. Never
    // suspend keystrokes on a healthy socket just because the browser revised its estimates.
    let lastProbe = 0;
    let hiddenAt = document.visibilityState === 'hidden' ? Date.now() : 0;
    const networkChanged = (): void => {
      if (document.visibilityState !== 'visible') return;
      if (this.linkUp && Date.now() - lastProbe < 5_000) return;
      lastProbe = Date.now();
      this.resume(false);
    };
    const visibilityChanged = (): void => {
      if (document.visibilityState !== 'visible') {
        hiddenAt = Date.now();
        this.flushWrites();
        return;
      }
      const stale = hiddenAt !== 0 && Date.now() - hiddenAt >= 5_000;
      hiddenAt = 0;
      lastProbe = Date.now();
      this.resume(stale);
    };
    const pageShown = (event: PageTransitionEvent): void => {
      if (event.persisted) this.resume(true);
    };
    const offline = (): void => this.link?.interrupt();
    const onStorage = (event: StorageEvent): void => {
      if (event.key === PAIRED_KEY && !runtime.pendingSignOut) {
        // A pairing in another tab replaced this origin's cookie. Never reattach a session
        // under a different identity or let an old /session response win over the new cookie.
        runInAction(() => {
          this.stopLink();
          this.phase = this.overview ? 'cached' : 'loading';
          this.linkStatus = this.overview ? 'reconnecting' : 'connecting';
          this.staleSince = Date.now();
          void this.loadSession();
        });
        return;
      }
      if (event.key !== SIGN_OUT_KEY) return;
      if (event.newValue && (!this.deviceKey || event.newValue === this.deviceKey)) {
        runtime.pendingSignOut = event.newValue;
        this.enterUnpaired('pending');
      } else if (!event.newValue && event.oldValue === runtime.pendingSignOut) {
        runtime.pendingSignOut = undefined;
        this.enterUnpaired('signed-out');
      }
    };
    const network = (navigator as Navigator & { connection?: EventTarget }).connection;
    network?.addEventListener('change', networkChanged);
    document.addEventListener('visibilitychange', visibilityChanged);
    window.addEventListener('online', networkChanged);
    window.addEventListener('offline', offline);
    window.addEventListener('pageshow', pageShown);
    window.addEventListener('storage', onStorage);
    const clock = window.setInterval(() => {
      if (document.visibilityState === 'visible') runInAction(() => (this.now = Date.now()));
    }, 15_000);
    const disposeBadge = reaction(
      () => this.attentionCount,
      (count) => reflectAttention(count),
      { fireImmediately: true }
    );
    const disposeContext = reaction(
      () => [
        this.deviceKey,
        this.router.route,
        this.router.under,
        this.projectFilter,
        this.showArchived,
      ],
      () => this.saveContext()
    );
    const disposeOutbox = startPromptOutbox(this);

    return () => {
      clearInterval(clock);
      network?.removeEventListener('change', networkChanged);
      document.removeEventListener('visibilitychange', visibilityChanged);
      window.removeEventListener('online', networkChanged);
      window.removeEventListener('offline', offline);
      window.removeEventListener('pageshow', pageShown);
      window.removeEventListener('storage', onStorage);
      disposeBadge();
      disposeContext();
      disposeOutbox();
      this.flushWrites();
      this.stopLink();
    };
  }

  get deviceKey(): string | null {
    return deviceKeyOf(this.session);
  }

  get canSend(): boolean {
    return this.phase === 'paired' && this.linkUp && this.synced && !this.resuming;
  }

  /** Stable through outages so the terminal, scrollback, focus and voice UI stay mounted. */
  get api(): RemoteApi | null {
    return this.hasLiveOverview ? (this.link?.api ?? null) : null;
  }

  readLocal<T>(key: string): Promise<T | undefined> {
    return this.deviceKey ? this.cache.readLocal<T>(key) : Promise.resolve(undefined);
  }

  saveLocal(key: string, value: unknown): Promise<void> {
    if (!this.deviceKey) return Promise.reject(new Error('No paired device'));
    return this.cache.saveLocal(key, value);
  }

  removeLocal(key: string): Promise<void> {
    if (!this.deviceKey) return Promise.reject(new Error('No paired device'));
    return this.cache.removeLocal(key);
  }

  get hostName(): string {
    return this.overview?.host.name ?? this.session?.hostName ?? 'your computer';
  }

  get agents(): readonly RemoteAgent[] {
    return this.overview?.agents ?? [];
  }

  get projects(): readonly RemoteProject[] {
    return this.overview?.projects ?? [];
  }

  get visibleAgents(): RemoteAgent[] {
    return filterAgents(this.agents, {
      projectId: this.projectFilter,
      showArchived: this.showArchived,
    });
  }

  get groups(): AgentGroup[] {
    return groupAgents(this.visibleAgents);
  }

  get attentionCount(): number {
    return countNeedingAttention(this.agents);
  }

  get archivedCount(): number {
    return this.agents.filter((agent) => agent.archived).length;
  }

  /** Projects that have at least one agent in the list, for the filter chips. */
  get filterProjects(): RemoteProject[] {
    const used = new Set(
      this.agents.filter((agent) => this.showArchived || !agent.archived).map((a) => a.projectId)
    );
    return this.projects.filter((project) => used.has(project.id));
  }

  agentById(conversationId: string): RemoteAgent | undefined {
    return this.agents.find((agent) => agent.conversationId === conversationId);
  }

  projectName(projectId: string): string {
    return this.projects.find((project) => project.id === projectId)?.name ?? '';
  }

  providerName(providerId: string): string {
    return this.overview?.providers.find((provider) => provider.id === providerId)?.name ?? '';
  }

  // ── Actions ────────────────────────────────────────────────────────────────

  setProjectFilter(projectId: string | null): void {
    this.projectFilter = projectId;
  }

  setShowArchived(show: boolean): void {
    this.showArchived = show;
  }

  toast(text: string, tone: Toast['tone'] = 'info'): void {
    const id = this.nextToastId++;
    this.toasts.push({ id, text, tone });
    setTimeout(() => this.dismissToast(id), TOAST_MS);
  }

  dismissToast(id: number): void {
    this.toasts = this.toasts.filter((toast) => toast.id !== id);
  }

  rememberListScroll(scroll: number): void {
    this.listScroll = Math.max(0, scroll);
    const runtime = this.runtime;
    if (runtime.scrollTimer === undefined) {
      runtime.scrollTimer = window.setTimeout(() => this.saveContext(), 300);
    }
  }

  private saveContext(): void {
    clearTimeout(this.runtime.scrollTimer);
    this.runtime.scrollTimer = undefined;
    if (!this.deviceKey || !this.overview) return;
    void this.cache
      .saveContext({
        path: routePath(this.router.route),
        under: routePath(this.router.under),
        project: this.projectFilter,
        archived: this.showArchived,
        scroll: this.listScroll,
      })
      .catch(() => {});
  }

  private flushWrites(): void {
    if (this.runtime.scrollTimer !== undefined) this.saveContext();
    if (this.runtime.persist !== undefined) this.persistOverview();
  }

  private persistOverview(): void {
    clearTimeout(this.runtime.persist);
    this.runtime.persist = undefined;
    if (!this.session || !this.overview || !this.hasLiveOverview) return;
    void this.cache.saveWorkspace(this.session, this.overview, this.lastSyncedAt).catch(() => {});
  }

  async loadSession(): Promise<void> {
    const runtime = this.runtime;
    if (runtime.loading || this.link || this.phase === 'unpaired') return;
    const epoch = runtime.epoch;
    runtime.loading = true;
    clearTimeout(runtime.retry);
    const request = fetchSession().catch(() => null);
    // Run the HTTP check alongside IndexedDB, never behind it. A late local read cannot overwrite
    // a sign-out or a new pairing, and a slow network can't keep a returning user on the splash.
    if (this.phase === 'loading') {
      const saved = await this.cache.restore().catch(() => null);
      if (runtime.epoch !== epoch) return;
      if (saved) {
        const known = await Promise.race([request, Promise.resolve(null)]);
        if (runtime.epoch !== epoch) return;
        if (known && deviceKeyOf(known) !== deviceKeyOf(saved.session)) {
          this.enterUnpaired('expired');
          if (known.authenticated) this.acceptSession(known);
          else runInAction(() => (this.session = known));
          return;
        }
        runInAction(() => {
          this.phase = 'cached';
          this.session = saved.session;
          this.overview = saved.overview;
          this.lastSyncedAt = saved.syncedAt;
          this.linkStatus = 'reconnecting';
          this.staleSince = Date.now();
          if (saved.context) {
            const { path, under, project, archived, scroll } = saved.context;
            this.router.restore(path, under);
            this.projectFilter = project;
            this.showArchived = archived;
            this.listScroll = scroll;
          }
        });
      }
    }
    const session = await request;
    if (runtime.epoch !== epoch) return;
    runtime.loading = false;
    runInAction(() => {
      if (session) {
        this.acceptSession(session);
        return;
      }
      if (!this.overview) this.phase = 'unreachable';
      runtime.retry = window.setTimeout(
        () => void this.loadSession(),
        reconnectDelayMs(runtime.retries++)
      );
    });
  }

  async pair(code: string, deviceName: string): Promise<PairFailure | undefined> {
    const runtime = this.runtime;
    if (runtime.pendingSignOut || this.phase !== 'unpaired' || runtime.loading)
      return 'unreachable';
    const epoch = ++runtime.epoch;
    runtime.loading = true;
    const result = await pairDevice(code, deviceName);
    // A lost response after Set-Cookie must not make a person redeem a second code.
    const recovered =
      !result.ok && result.reason === 'unreachable' ? await fetchSession().catch(() => null) : null;
    if (runtime.epoch !== epoch) return;
    runtime.loading = false;
    if (result.ok) {
      this.acceptSession({
        authenticated: true,
        hostId: result.hostId,
        hostName: result.hostName,
        device: { id: result.deviceId, name: deviceName },
      });
    } else {
      if (!recovered?.authenticated) return result.reason;
      this.acceptSession(recovered);
    }
    try {
      localStorage.setItem(PAIRED_KEY, crypto.randomUUID());
    } catch {
      // Other tabs without shared storage will verify on resume or reconnect.
    }
  }

  async signOut(): Promise<void> {
    const runtime = this.runtime;
    const key = runtime.pendingSignOut ?? this.deviceKey;
    if (!key || this.unpairedReason === 'signing-out') return;
    runtime.pendingSignOut = key;
    try {
      localStorage.setItem(SIGN_OUT_KEY, key);
    } catch {
      // Block re-entry in memory even in a private context.
    }
    this.enterUnpaired('signing-out');
    const epoch = runtime.epoch;
    // Don't revoke another tab's new pairing when retrying an unconfirmed sign-out.
    const [current] = await Promise.all([fetchSession().catch(() => null), runtime.purge]);
    if (runtime.epoch !== epoch) return;
    const changed =
      current &&
      (current.authenticated
        ? deviceKeyOf(current) !== key
        : !key.startsWith(`[${JSON.stringify(current.hostId)},`));
    const confirmed = current && !changed && (!current.authenticated || (await signOut()));
    if (runtime.epoch !== epoch) return;
    if (confirmed || changed) {
      runtime.pendingSignOut = undefined;
      try {
        localStorage.removeItem(SIGN_OUT_KEY);
      } catch {
        // Only the in-memory intent was available.
      }
    }
    runInAction(() => {
      this.unpairedReason = changed ? 'changed' : confirmed ? 'signed-out' : 'pending';
    });
  }

  private acceptSession(session: SessionInfo): void {
    const key = deviceKeyOf(session);
    const previous = this.deviceKey;
    this.runtime.retries = 0;
    if (!key) {
      this.enterUnpaired(previous ? 'expired' : null);
      this.session = session;
      return;
    }
    if (previous && previous !== key) this.enterUnpaired('expired');
    if (previous !== key) this.cache.activate(key);
    this.session = session;
    this.phase = 'paired';
    this.unpairedReason = null;
    if (this.link) return;
    this.markStale();
    const link: WireLink = createWireLink({
      url: wireUrlFor(window.location),
      verifySession: () => this.verifySession(link),
      onStatus: (status) => this.reflectLinkStatus(link, status),
      onSlow: (slow) =>
        runInAction(() => {
          if (this.link === link) this.slow = slow;
        }),
    });
    this.link = link;
  }

  private async verifySession(link: WireLink): Promise<boolean> {
    const attempt = ++this.runtime.verification;
    const session = await fetchSession();
    if (this.link !== link || this.runtime.verification !== attempt) return false;
    if (deviceKeyOf(session) === this.deviceKey) return true;
    this.acceptSession(session);
    return false;
  }

  private resume(stale: boolean): void {
    this.now = Date.now();
    const link = this.link;
    if (!link) {
      if (this.phase === 'unreachable' || this.phase === 'cached') void this.loadSession();
      return;
    }
    if (!this.linkUp || !stale) {
      void link.probe();
      return;
    }
    if (this.resuming) return;
    this.resuming = true;
    const replica = this.runtime.replica;
    void Promise.all([link.probe(), this.verifySession(link)])
      .then(([alive, verified]) => {
        if (this.link !== link || this.runtime.replica !== replica) return;
        if (alive && verified) runInAction(() => (this.resuming = false));
      })
      .catch(() => {
        if (this.link === link && this.runtime.replica === replica) link.interrupt();
      });
  }

  private reflectLinkStatus(link: WireLink, status: LinkStatus): void {
    if (this.link !== link) return;
    this.linkUp = status === 'online';
    this.slow = false;
    this.resuming = false;
    this.stopReplica();
    this.markStale();
    if (!this.linkUp) return;
    this.linkUpAt = Date.now();
    this.followOverview(link);
  }

  private markStale(): void {
    this.synced = false;
    if (this.staleSince) return;
    this.staleSince = Date.now();
    this.runtime.grace = window.setTimeout(() => {
      runInAction(() => {
        this.now = Date.now();
        this.linkStatus = 'reconnecting';
      });
    }, RECONNECTING_GRACE_MS);
  }

  private followOverview(link: WireLink): void {
    const runtime = this.runtime;
    const handle = link.api.remote.overview.state(undefined, 'snapshot');
    const attach = new AbortController();
    runtime.attach = attach;
    let ready = false;
    let missedUpdate = false;
    // Every socket gets its own replica. Its first seed requires both attach and snapshot; a
    // delayed answer from a dead socket can never unlock actions on a replacement connection.
    const replica: ReplicaState<RemoteOverview> = new ReplicaState<RemoteOverview>(
      {
        ...handle,
        attach: (push, options) =>
          handle.attach(
            (update) => {
              if (ready) push(update);
              else missedUpdate = true;
            },
            {
              ...options,
              signal: attach.signal,
              onReattachError: () => {
                if (runtime.attach === attach) link.interrupt();
              },
            }
          ),
        snapshot: () => {
          this.markStale();
          clearTimeout(runtime.snapshotDeadline);
          runtime.snapshotDeadline = window.setTimeout(() => link.interrupt(), SNAPSHOT_TIMEOUT_MS);
          return handle.snapshot();
        },
      },
      {
        onChange: (value, meta) => {
          if (!ready || runtime.replica !== replica) return;
          if (meta.kind === 'seed' || this.synced) this.publishOverview(value);
        },
      }
    );
    runtime.replica = replica;
    void replica.ready
      .then(() => {
        if (runtime.replica !== replica) return;
        ready = true;
        if (missedUpdate) return replica.refresh();
        this.publishOverview(replica.current());
      })
      .catch(() => {
        if (runtime.replica === replica) link.interrupt();
      });
  }

  private publishOverview(value: RemoteOverview): void {
    if (value.host.id !== this.session?.hostId) {
      this.enterUnpaired('expired');
      return;
    }
    const first = !this.hasLiveOverview;
    clearTimeout(this.runtime.snapshotDeadline);
    clearTimeout(this.runtime.grace);
    this.overview = value;
    this.lastSyncedAt = Date.now();
    this.staleSince = 0;
    this.linkStatus = 'online';
    this.hasLiveOverview = true;
    this.synced = true;
    if (this.projectFilter && !this.projects.some((project) => project.id === this.projectFilter)) {
      this.projectFilter = null;
    }
    if (first) {
      this.saveContext();
      this.persistOverview();
    } else if (this.runtime.persist === undefined) {
      this.runtime.persist = window.setTimeout(() => this.persistOverview(), 500);
    }
  }

  private enterUnpaired(reason: UnpairedReason): void {
    this.stopLink();
    if (this.deviceKey || reason) this.router.reset();
    this.phase = 'unpaired';
    this.unpairedReason = reason;
    this.session = null;
    this.overview = null;
    this.lastSyncedAt = 0;
    this.projectFilter = null;
    this.showArchived = false;
    this.listScroll = 0;
    this.toasts = [];
    this.runtime.purge = this.cache.clear().catch(() => {
      this.toast(
        'Could not clear this browser’s saved data. Clear site data in settings.',
        'error'
      );
    });
  }

  private stopReplica(): void {
    const runtime = this.runtime;
    clearTimeout(runtime.snapshotDeadline);
    const replica = runtime.replica;
    runtime.replica = undefined;
    runtime.attach?.abort();
    runtime.attach = undefined;
    void replica?.dispose().catch(() => {});
  }

  private stopLink(): void {
    const runtime = this.runtime;
    runtime.epoch += 1;
    runtime.loading = false;
    clearTimeout(runtime.retry);
    clearTimeout(runtime.grace);
    clearTimeout(runtime.scrollTimer);
    clearTimeout(runtime.persist);
    runtime.scrollTimer = undefined;
    runtime.persist = undefined;
    this.stopReplica();
    const link = this.link;
    this.link = null;
    link?.close();
    this.hasLiveOverview = false;
    this.synced = false;
    this.resuming = false;
    this.slow = false;
    this.staleSince = 0;
    this.linkStatus = 'connecting';
    this.linkUp = false;
    this.linkUpAt = 0;
  }
}

/** Mirrors the number of waiting agents into the tab title and the installed app's badge. */
function reflectAttention(count: number): void {
  document.title = count > 0 ? `(${count}) Maestro` : 'Maestro';
  const badge = navigator as Navigator & {
    setAppBadge?: (count?: number) => Promise<void>;
    clearAppBadge?: () => Promise<void>;
  };
  try {
    const pending = count > 0 ? badge.setAppBadge?.(count) : badge.clearAppBadge?.();
    void pending?.catch(() => {});
  } catch {
    // Badging is unavailable in this browser or context.
  }
}
