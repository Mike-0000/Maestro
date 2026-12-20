import { observable, runInAction } from 'mobx';
import { describe, expect, it } from 'vitest';
import { BACKGROUND_PAGE_IDLE_MS, BackgroundAppBrowsers } from './background-app-browsers';

function setup(maxPages = 3) {
  let now = 1_000;
  const eligible = observable.set<string>();
  const mounted = observable.set<string>();
  const leased = new Set<string>();
  const pages = new BackgroundAppBrowsers({
    eligible: (id) => eligible.has(id),
    tabMounted: (id) => mounted.has(id),
    isLeased: (id) => leased.has(id),
    now: () => now,
    maxPages,
  });
  /** Keeps a browser agents drive, a moment after the last one. */
  const keep = (id: string) => {
    runInAction(() => eligible.add(id));
    now += 10;
    pages.keep(id);
  };
  return {
    pages,
    keep,
    eligible,
    mounted,
    leased,
    advance: (ms: number) => (now += ms),
  };
}

describe('BackgroundAppBrowsers', () => {
  it('keeps at most a few hidden pages, closing the least recently used idle one', () => {
    const { pages, keep } = setup();
    keep('a');
    keep('b');
    keep('c');
    pages.touch('a');
    keep('d');
    // b was used longest ago.
    expect(pages.pages).toEqual(['a', 'c', 'd']);
  });

  it('never closes a page an agent holds a lease on', () => {
    const { pages, keep, leased } = setup(2);
    keep('a');
    keep('b');
    leased.add('a');
    leased.add('b');
    keep('c');
    expect(pages.pages).toEqual(['a', 'b']);
    // Leases end: the oldest idle page goes on the next change.
    leased.clear();
    keep('d');
    expect(pages.pages).toEqual(['b', 'd']);
  });

  it('gives the browser up to its tab while the task view shows it', () => {
    const { pages, keep, mounted } = setup(2);
    keep('a');
    keep('b');
    runInAction(() => mounted.add('a'));
    expect(pages.pages).toEqual(['b']);
    // A page in its tab does not count against the bound.
    keep('c');
    expect(pages.pages).toEqual(['b', 'c']);
    // The developer leaves the view: its page would be hidden again, but the bound holds and it
    // is the least recently used.
    runInAction(() => mounted.delete('a'));
    pages.trim();
    expect(pages.pages).toEqual(['b', 'c']);
    // Used again by an agent, it is back (and the oldest idle one goes).
    keep('a');
    expect(pages.pages).toEqual(['c', 'a']);
  });

  it('only hides pages agents drive on the isolated profile', () => {
    const { pages, keep, eligible } = setup();
    keep('a');
    // The developer took it back (or it moved to their own profile).
    runInAction(() => eligible.delete('a'));
    expect(pages.pages).toEqual([]);
    pages.trim();
    expect(pages.isKept('a')).toBe(false);
  });

  it('closes a page nobody used for a while', () => {
    const { pages, keep, advance } = setup();
    keep('a');
    keep('b');
    advance(BACKGROUND_PAGE_IDLE_MS - 5);
    pages.touch('b');
    advance(10);
    pages.trim();
    expect(pages.pages).toEqual(['b']);
    pages.release('b');
    expect(pages.pages).toEqual([]);
  });
});
