import { action, comparer, computed, makeObservable, observable, reaction } from 'mobx';

/** Hidden pages kept at once; beyond this the least recently used idle one is closed. */
export const MAX_BACKGROUND_PAGES = 3;
/** A hidden page nobody has used for this long is closed. */
export const BACKGROUND_PAGE_IDLE_MS = 10 * 60_000;
const SWEEP_INTERVAL_MS = 60_000;

export type BackgroundAppBrowsersDeps = {
  /**
   * The browser may have a hidden page: its session exists, it is on the task's isolated profile,
   * and agents drive it. A browser the developer drives, or one on their own profile, never does.
   */
  eligible(browserId: string): boolean;
  /** The browser's task-view tab has its page mounted (the developer has the view open). */
  tabMounted(browserId: string): boolean;
  /** An agent or the conductor holds a control lease on it right now. */
  isLeased(browserId: string): boolean;
  now(): number;
  maxPages?: number;
  idleMs?: number;
};

/**
 * The task app browsers that keep a page while their task view is closed, so an agent or the
 * conductor can open and drive a task's app while the developer looks at something else. Each
 * entry is the same browser (same id and session) as its task-view tab: the hidden page is
 * shown by `BackgroundAppBrowserHost` only while that tab is not mounted, and gives way to the
 * tab when the developer opens the view.
 *
 * Bounded: at most `maxPages` hidden pages; the least recently used idle one is closed first, a
 * page idle for `idleMs` is closed, and a page under an agent's control lease is never closed.
 */
export class BackgroundAppBrowsers {
  /** Kept browsers in keep order. Order never changes: React must not move webview nodes. */
  kept: readonly string[] = [];
  private readonly lastUsed = new Map<string, number>();
  private readonly maxPages: number;
  private readonly idleMs: number;

  constructor(private readonly deps: BackgroundAppBrowsersDeps) {
    this.maxPages = deps.maxPages ?? MAX_BACKGROUND_PAGES;
    this.idleMs = deps.idleMs ?? BACKGROUND_PAGE_IDLE_MS;
    makeObservable(this, {
      kept: observable.ref,
      pages: computed({ equals: comparer.structural }),
      keep: action,
      release: action,
      trim: action,
    });
  }

  /** The hidden pages to render: kept browsers whose tab is not mounted, in keep order. */
  get pages(): string[] {
    return this.kept.filter((id) => this.deps.eligible(id) && !this.deps.tabMounted(id));
  }

  isKept(browserId: string): boolean {
    return this.kept.includes(browserId);
  }

  /** Keeps a page for the browser while its tab is not mounted, and records use. */
  keep(browserId: string): void {
    this.lastUsed.set(browserId, this.deps.now());
    if (!this.kept.includes(browserId)) this.kept = [...this.kept, browserId];
    this.trim();
  }

  /** Records use of a kept browser (an agent acted in it). */
  touch(browserId: string): void {
    if (this.kept.includes(browserId)) this.lastUsed.set(browserId, this.deps.now());
  }

  release(browserId: string): void {
    if (!this.kept.includes(browserId)) return;
    this.kept = this.kept.filter((id) => id !== browserId);
    this.lastUsed.delete(browserId);
  }

  /** Drops browsers that may no longer have a hidden page, idle ones, and those over budget. */
  trim(): void {
    const now = this.deps.now();
    const idle = (id: string) =>
      !this.deps.isLeased(id) && now - (this.lastUsed.get(id) ?? 0) >= this.idleMs;
    const drop = new Set(this.kept.filter((id) => !this.deps.eligible(id) || idle(id)));
    const hidden = this.kept.filter((id) => !drop.has(id) && !this.deps.tabMounted(id));
    const closable = hidden
      .filter((id) => !this.deps.isLeased(id))
      .sort((a, b) => (this.lastUsed.get(b) ?? 0) - (this.lastUsed.get(a) ?? 0));
    const room = Math.max(0, this.maxPages - (hidden.length - closable.length));
    for (const id of closable.slice(room)) drop.add(id);
    if (drop.size === 0) return;
    this.kept = this.kept.filter((id) => !drop.has(id));
    for (const id of drop) this.lastUsed.delete(id);
  }

  /**
   * Keeps the bound as tabs mount and unmount (a page whose view closes becomes hidden) and
   * closes idle pages over time. Returns how to stop.
   */
  start(): () => void {
    const disposeReaction = reaction(
      () => this.pages.length,
      () => this.trim()
    );
    const timer = setInterval(() => this.trim(), SWEEP_INTERVAL_MS);
    return () => {
      disposeReaction();
      clearInterval(timer);
    };
  }
}
