import { action, makeObservable, observable } from 'mobx';

/**
 * Which browsers have their page mounted in a task-view tab right now: the task view is open and
 * the tab's surface is in the DOM. While one is, the background host must not mount a second
 * webview for that browser (it would take the binding away from the tab).
 */
export class BrowserTabMounts {
  private readonly counts = observable.map<string, number>();

  constructor() {
    makeObservable<BrowserTabMounts, 'add' | 'remove'>(this, { add: action, remove: action });
  }

  /** Records a mounted tab surface; returns how to record its unmount. */
  mount(browserId: string): () => void {
    this.add(browserId);
    let mounted = true;
    return () => {
      if (!mounted) return;
      mounted = false;
      this.remove(browserId);
    };
  }

  has(browserId: string): boolean {
    return (this.counts.get(browserId) ?? 0) > 0;
  }

  private add(browserId: string): void {
    this.counts.set(browserId, (this.counts.get(browserId) ?? 0) + 1);
  }

  private remove(browserId: string): void {
    const next = (this.counts.get(browserId) ?? 0) - 1;
    if (next > 0) this.counts.set(browserId, next);
    else this.counts.delete(browserId);
  }
}

export const browserTabMounts = new BrowserTabMounts();
