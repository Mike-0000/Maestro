import { createScope, type Scope } from '@emdash/shared/concurrency';
import { observe, remote, type RemoteModel } from '@emdash/wire/state';
import { computed, makeObservable, observable, runInAction } from 'mobx';
import { log } from '@core/primitives/logging/browser/logger';
import { viewerId } from '@core/primitives/viewer/browser/viewer-identity';
import { viewersContract } from '../contract';
import type { PtySize } from '../schemas';
import { getViewersClient } from './client';

/**
 * PTY size arbitration. Each PTY has one driver viewer; only the driver resizes the PTY and
 * answers terminal queries. Every other viewer sets its terminal to the published `cols`/`rows`
 * and scales it to fit. A viewer showing a PTY claims it before resizing; the host accepts when
 * the caller is the active viewer, the PTY has no driver, its driver is gone, or the caller
 * already drives it.
 */

/** True when `size` names this page (or `who`) as the PTY's driver. */
export function isPtyDriver(size: PtySize | null | undefined, who: string = viewerId): boolean {
  return size?.driver === who;
}

/**
 * Asks to drive `sessionId` at `cols` x `rows`. Resolves with the entry in force afterwards (the
 * caller drives when `isPtyDriver(entry)`), or null when the host could not be asked.
 */
export async function claimPtySize(
  sessionId: string,
  cols: number,
  rows: number
): Promise<PtySize | null> {
  try {
    const client = await getViewersClient();
    return await client.claimPtySize({
      viewerId,
      sessionId,
      cols: clampDimension(cols),
      rows: clampDimension(rows),
    });
  } catch (error) {
    log.warn('viewers: PTY size claim failed', { sessionId, error: String(error) });
    return null;
  }
}

/**
 * Gives up driving a PTY (call when its terminal unmounts), so another viewer still showing it
 * takes over. Does nothing unless this page is the driver. Never throws.
 */
export async function releasePtySize(sessionId: string): Promise<void> {
  try {
    const client = await getViewersClient();
    await client.releasePtySize({ viewerId, sessionId });
  } catch (error) {
    log.warn('viewers: PTY size release failed', { sessionId, error: String(error) });
  }
}

/** A live view of one PTY's driver and size. MobX observable. */
export type PtySizeHandle = {
  /** Null while no viewer has sized it. */
  readonly size: PtySize | null;
  /** This page drives the PTY. */
  readonly isDriver: boolean;
  /** True once the host answered at least once. */
  readonly loaded: boolean;
  dispose(): void;
};

class PtySizeBox implements PtySizeHandle {
  size: PtySize | null = null;
  loaded = false;

  constructor(private readonly scope: Scope) {
    makeObservable(this, { size: observable.ref, loaded: observable, isDriver: computed });
  }

  get isDriver(): boolean {
    return isPtyDriver(this.size);
  }

  dispose(): void {
    void this.scope.dispose();
  }
}

let model: Promise<RemoteModel<typeof viewersContract.ptySize>> | undefined;

function getPtySizeModel(): Promise<RemoteModel<typeof viewersContract.ptySize>> {
  model ??= getViewersClient().then((client) =>
    remote(viewersContract.ptySize, client.ptySize, { lingerMs: 15_000 })
  );
  return model;
}

/** Follows `sessionId`'s driver and size. Dispose when the terminal unmounts. */
export function watchPtySize(sessionId: string): PtySizeHandle {
  const scope = createScope({ label: `pty-size:${sessionId}` });
  const box = new PtySizeBox(scope);
  void getPtySizeModel()
    .then((ptySize) => {
      if (scope.disposed) return;
      observe(
        ptySize(sessionId).states.value,
        (current) => {
          if (current.status === 'error' || current.status === 'loading') return;
          runInAction(() => {
            box.size = current.value ?? null;
            box.loaded = true;
          });
        },
        { scope }
      );
    })
    .catch((error: unknown) => {
      log.warn('viewers: PTY size unavailable', { sessionId, error: String(error) });
    });
  return box;
}

function clampDimension(value: number): number {
  if (!Number.isFinite(value)) return 1;
  return Math.min(2_000, Math.max(1, Math.floor(value)));
}
