import type { Result } from '@emdash/shared';
import { action, computed, makeObservable, observable, runInAction } from 'mobx';
import { log } from '@core/primitives/logging/browser/logger';
import { getMediaGenClient } from '../../api/browser/client';
import type {
  MediaError,
  ReviewDetail,
  ReviewFeedback,
  ReviewItem,
  ReviewRecord,
  ReviewRef,
} from '../../api/types';

/** A draft is saved this long after the last change (and when the board closes). */
export const DRAFT_SAVE_DELAY_MS = 600;
/** Limits of the feedback schema: longer text is cut rather than rejected by the main process. */
export const ITEM_COMMENT_MAX = 2000;
export const OVERALL_COMMENT_MAX = 4000;

type ReviewKey = { projectId: string; workspaceId: string; reviewId: string };
type ReviewChange = {
  workspaceId: string;
  reviewId: string;
  change: 'presented' | 'draft' | 'submitted' | 'delivery';
};
type AssetDownload = { readonly meta: { mimeType: string }; bytes(): Promise<Uint8Array> };

/** The part of the media-gen Wire client the board uses; tests hand in a fake. */
export interface ReviewBoardClient {
  getReview(input: ReviewKey): Promise<Result<ReviewDetail, MediaError>>;
  saveFeedbackDraft(
    input: ReviewKey & { feedback: ReviewFeedback }
  ): Promise<Result<{ saved: true }, MediaError>>;
  submitFeedback(
    input: ReviewKey & { feedback: ReviewFeedback }
  ): Promise<Result<ReviewDetail, MediaError>>;
  redeliverFeedback(input: ReviewKey): Promise<Result<ReviewDetail, MediaError>>;
  readAsset(input: {
    projectId: string;
    workspaceId: string;
    path: string;
  }): Promise<Result<AssetDownload, MediaError>>;
  reviewChanges: {
    subscribe(
      key: undefined,
      options: { onEvent: (event: ReviewChange) => void }
    ): Promise<() => void>;
  };
}

export type ReviewBoardStoreDeps = {
  getClient: () => Promise<ReviewBoardClient>;
  createObjectUrl: (blob: Blob) => string;
  revokeObjectUrl: (url: string) => void;
};

const browserDeps: ReviewBoardStoreDeps = {
  getClient: getMediaGenClient,
  createObjectUrl: (blob) => URL.createObjectURL(blob),
  revokeObjectUrl: (url) => URL.revokeObjectURL(url),
};

export type Verdict = 'up' | 'down';
export type ItemFeedback = { verdict: Verdict | null; comment: string };
export type FeedbackCounts = { liked: number; disliked: number; unrated: number };

export type LoadState =
  | { readonly status: 'loading' }
  | { readonly status: 'ready' }
  | { readonly status: 'error'; readonly message: string };

/** An earlier round shown read-only in the same tab. */
export type PastRound = {
  readonly reviewId: string;
  readonly load: LoadState;
  readonly detail: ReviewDetail | null;
};

export type AssetState =
  | { readonly status: 'loading' }
  | { readonly status: 'ready'; readonly url: string; readonly mimeType: string }
  | { readonly status: 'error'; readonly message: string };

/** What the board says about where the feedback went. */
export type BoardStatus =
  | { readonly kind: 'waiting' }
  | { readonly kind: 'sending' }
  | { readonly kind: 'sent'; readonly at: string | null }
  | { readonly kind: 'undelivered'; readonly detail: string | null };

const EMPTY_ITEM: ItemFeedback = { verdict: null, comment: '' };

export function emptyFeedback(): ReviewFeedback {
  return { items: {}, overall: '' };
}

function cloneFeedback(feedback: ReviewFeedback | undefined): ReviewFeedback {
  if (!feedback) return emptyFeedback();
  const items: ReviewFeedback['items'] = {};
  for (const [id, entry] of Object.entries(feedback.items)) {
    items[id] = { verdict: entry.verdict, comment: entry.comment };
  }
  return { items, overall: feedback.overall };
}

/** The feedback a review shows: what was sent, else the saved draft. */
function recordedFeedback(review: ReviewRecord): ReviewFeedback {
  return cloneFeedback(review.feedback ?? review.draft);
}

export function countFeedback(
  items: readonly ReviewItem[],
  feedback: ReviewFeedback
): FeedbackCounts {
  let liked = 0;
  let disliked = 0;
  for (const item of items) {
    const verdict = feedback.items[item.id]?.verdict ?? null;
    if (verdict === 'up') liked += 1;
    else if (verdict === 'down') disliked += 1;
  }
  return { liked, disliked, unrated: items.length - liked - disliked };
}

/** Browsers often hand a video back as octet-stream; the extension decides then. */
function mimeTypeFor(path: string, reported: string): string {
  if (reported && reported !== 'application/octet-stream') return reported;
  const extension = path.toLowerCase().split('.').pop() ?? '';
  const byExtension: Record<string, string> = {
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    webp: 'image/webp',
    gif: 'image/gif',
    mp4: 'video/mp4',
    webm: 'video/webm',
    mov: 'video/quicktime',
  };
  return byExtension[extension] ?? reported;
}

/**
 * One review board: the review and the rounds before it, the developer's feedback while they
 * write it (saved as a draft a moment after each change), sending it, and the media files as
 * object URLs. The board reloads whenever the main process reports a change to its review.
 */
export class ReviewBoardStore {
  load: LoadState = { status: 'loading' };
  detail: ReviewDetail | null = null;
  /** The developer's feedback for this review while it is pending. */
  draft: ReviewFeedback = emptyFeedback();
  /** An earlier round being looked at, or null for this review. */
  pastRound: PastRound | null = null;
  submitting = false;
  redelivering = false;
  /** Why the last send (or send again) failed, until the next attempt. */
  actionError: string | null = null;
  readonly assets = observable.map<string, AssetState>({}, { deep: false });

  private readonly deps: ReviewBoardStoreDeps;
  private dirty = false;
  private saving: Promise<void> | null = null;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private unsubscribe: (() => void) | null = null;
  private started = false;
  private loadSeq = 0;
  private pastSeq = 0;
  private readonly objectUrls = new Set<string>();
  private readonly retried = new Set<string>();

  constructor(
    readonly ref: Pick<ReviewRef, 'projectId' | 'workspaceId' | 'reviewId'>,
    deps: Partial<ReviewBoardStoreDeps> = {}
  ) {
    this.deps = { ...browserDeps, ...deps };
    makeObservable<ReviewBoardStore, 'applyDetail'>(this, {
      load: observable.ref,
      detail: observable.ref,
      draft: observable,
      pastRound: observable.ref,
      submitting: observable,
      redelivering: observable,
      actionError: observable,
      shown: computed,
      viewingPast: computed,
      readOnly: computed,
      shownFeedback: computed,
      counts: computed,
      canSend: computed,
      status: computed,
      setVerdict: action,
      setComment: action,
      setOverall: action,
      viewRound: action,
      backToCurrent: action,
      applyDetail: action,
    });
  }

  // ── Derived state ──────────────────────────────────────────────────────────

  /** The review on screen: an earlier round when one is chosen, else this one. */
  get shown(): ReviewDetail | null {
    if (this.pastRound) return this.pastRound.detail;
    return this.detail;
  }

  get viewingPast(): boolean {
    return this.pastRound !== null;
  }

  get readOnly(): boolean {
    if (this.viewingPast || this.submitting) return true;
    return this.detail?.review.status !== 'pending';
  }

  /** The feedback the board shows: the live draft, or what an earlier or sent round recorded. */
  get shownFeedback(): ReviewFeedback {
    const shown = this.shown;
    if (!shown) return this.draft;
    if (this.viewingPast || shown.review.status === 'submitted')
      return recordedFeedback(shown.review);
    return this.draft;
  }

  get counts(): FeedbackCounts {
    return countFeedback(this.shown?.review.items ?? [], this.shownFeedback);
  }

  /** Something to send: a verdict or any comment. */
  get canSend(): boolean {
    if (this.readOnly || !this.detail) return false;
    if (this.draft.overall.trim()) return true;
    return Object.values(this.draft.items).some(
      (entry) => entry.verdict !== null || entry.comment.trim() !== ''
    );
  }

  get status(): BoardStatus {
    const review = this.detail?.review;
    if (!review || review.status === 'pending') return { kind: 'waiting' };
    const delivery = review.delivery;
    if (delivery?.state === 'undelivered')
      return { kind: 'undelivered', detail: delivery.detail ?? null };
    if (delivery?.state === 'message-pending') return { kind: 'sending' };
    return { kind: 'sent', at: review.feedback?.submittedAt ?? delivery?.at ?? null };
  }

  itemFeedback(itemId: string): ItemFeedback {
    return this.shownFeedback.items[itemId] ?? EMPTY_ITEM;
  }

  isMissing(itemId: string): boolean {
    return this.shown?.missing.includes(itemId) ?? false;
  }

  // ── Lifecycle ──────────────────────────────────────────────────────────────

  start(): void {
    if (this.started) return;
    this.started = true;
    void this.reload();
    void this.deps
      .getClient()
      .then(async (client) => {
        const stop = await client.reviewChanges.subscribe(undefined, {
          onEvent: (event) => this.onReviewChange(event),
        });
        if (this.started) this.unsubscribe = stop;
        else stop();
      })
      .catch((error: unknown) =>
        log.warn('media review: subscribing to review changes failed', { error })
      );
  }

  /** Saves a pending draft, stops listening and frees the media URLs. */
  dispose(): void {
    this.started = false;
    this.unsubscribe?.();
    this.unsubscribe = null;
    void this.flushDraft();
    for (const url of this.objectUrls) this.deps.revokeObjectUrl(url);
    this.objectUrls.clear();
    this.retried.clear();
    runInAction(() => this.assets.clear());
  }

  async reload(): Promise<void> {
    const seq = ++this.loadSeq;
    try {
      const client = await this.deps.getClient();
      const result = await client.getReview(this.key(this.ref.reviewId));
      if (seq !== this.loadSeq) return;
      if (result.success) {
        this.applyDetail(result.data);
      } else {
        runInAction(() => {
          // A board already on screen keeps showing what it has.
          if (!this.detail) this.load = { status: 'error', message: result.error.message };
        });
      }
    } catch (error: unknown) {
      log.warn('media review: loading a review failed', { error });
      if (seq !== this.loadSeq) return;
      runInAction(() => {
        if (!this.detail) this.load = { status: 'error', message: 'The review could not be read.' };
      });
    }
  }

  retry(): void {
    runInAction(() => {
      this.load = { status: 'loading' };
    });
    void this.reload();
  }

  private applyDetail(detail: ReviewDetail): void {
    this.detail = detail;
    this.load = { status: 'ready' };
    // The developer's unsaved typing wins over what the main process has.
    if (detail.review.status === 'submitted') {
      this.cancelSave();
      this.dirty = false;
      this.draft = recordedFeedback(detail.review);
    } else if (!this.dirty && !this.saving) {
      this.draft = cloneFeedback(detail.review.draft);
    }
  }

  private onReviewChange(event: ReviewChange): void {
    if (event.workspaceId !== this.ref.workspaceId) return;
    if (event.reviewId === this.ref.reviewId) void this.reload();
    else if (event.reviewId === this.pastRound?.reviewId) void this.loadPastRound(event.reviewId);
  }

  // ── Feedback ───────────────────────────────────────────────────────────────

  /** Sets a verdict; choosing the verdict already set clears it. */
  setVerdict(itemId: string, verdict: Verdict): void {
    if (this.readOnly) return;
    const current = this.draft.items[itemId] ?? EMPTY_ITEM;
    const next = current.verdict === verdict ? null : verdict;
    this.writeItem(itemId, { verdict: next, comment: current.comment });
  }

  setComment(itemId: string, comment: string): void {
    if (this.readOnly) return;
    const current = this.draft.items[itemId] ?? EMPTY_ITEM;
    this.writeItem(itemId, {
      verdict: current.verdict,
      comment: comment.slice(0, ITEM_COMMENT_MAX),
    });
  }

  setOverall(overall: string): void {
    if (this.readOnly) return;
    this.draft.overall = overall.slice(0, OVERALL_COMMENT_MAX);
    this.changed();
  }

  private writeItem(itemId: string, entry: ItemFeedback): void {
    if (entry.verdict === null && entry.comment === '') delete this.draft.items[itemId];
    else this.draft.items[itemId] = entry;
    this.changed();
  }

  private changed(): void {
    this.dirty = true;
    this.cancelSave();
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      void this.flushDraft();
    }, DRAFT_SAVE_DELAY_MS);
  }

  private cancelSave(): void {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = null;
  }

  /** Saves the draft now when it has unsaved changes. */
  async flushDraft(): Promise<void> {
    this.cancelSave();
    if (this.saving) await this.saving;
    if (!this.dirty || this.detail?.review.status !== 'pending') return;
    this.dirty = false;
    const feedback = cloneFeedback(this.draft);
    const saving = (async () => {
      try {
        const client = await this.deps.getClient();
        const result = await client.saveFeedbackDraft({
          ...this.key(this.ref.reviewId),
          feedback,
        });
        if (!result.success)
          log.warn('media review: saving a draft failed', { error: result.error });
      } catch (error: unknown) {
        log.warn('media review: saving a draft failed', { error });
      }
    })();
    this.saving = saving;
    try {
      await saving;
    } finally {
      if (this.saving === saving) this.saving = null;
    }
  }

  /** Sends the feedback to the agent. Resolves true when it was accepted. */
  async submit(): Promise<boolean> {
    if (!this.canSend) return false;
    this.cancelSave();
    if (this.saving) await this.saving;
    const feedback = cloneFeedback(this.draft);
    runInAction(() => {
      this.submitting = true;
      this.actionError = null;
    });
    try {
      const client = await this.deps.getClient();
      const result = await client.submitFeedback({ ...this.key(this.ref.reviewId), feedback });
      if (result.success) {
        this.dirty = false;
        this.applyDetail(result.data);
        return true;
      }
      runInAction(() => {
        this.actionError = result.error.message;
      });
      if (result.error.code === 'already-submitted') void this.reload();
      return false;
    } catch (error: unknown) {
      log.warn('media review: sending feedback failed', { error });
      runInAction(() => {
        this.actionError = 'The feedback could not be sent.';
      });
      return false;
    } finally {
      runInAction(() => {
        this.submitting = false;
      });
    }
  }

  /** Types the stored feedback into the agent again after it was not delivered. */
  async redeliver(): Promise<void> {
    if (this.redelivering) return;
    runInAction(() => {
      this.redelivering = true;
      this.actionError = null;
    });
    try {
      const client = await this.deps.getClient();
      const result = await client.redeliverFeedback(this.key(this.ref.reviewId));
      if (result.success) this.applyDetail(result.data);
      else
        runInAction(() => {
          this.actionError = result.error.message;
        });
    } catch (error: unknown) {
      log.warn('media review: sending feedback again failed', { error });
      runInAction(() => {
        this.actionError = 'The feedback could not be sent again.';
      });
    } finally {
      runInAction(() => {
        this.redelivering = false;
      });
    }
  }

  // ── Rounds ─────────────────────────────────────────────────────────────────

  /** Shows a round of the lineage; this review's own round returns to it. */
  viewRound(reviewId: string): void {
    if (reviewId === this.ref.reviewId) {
      this.backToCurrent();
      return;
    }
    if (this.pastRound?.reviewId === reviewId) return;
    this.pastRound = { reviewId, load: { status: 'loading' }, detail: null };
    void this.loadPastRound(reviewId);
  }

  backToCurrent(): void {
    this.pastSeq += 1;
    this.pastRound = null;
  }

  private async loadPastRound(reviewId: string): Promise<void> {
    const seq = ++this.pastSeq;
    const settle = (round: PastRound) =>
      runInAction(() => {
        if (seq === this.pastSeq && this.pastRound?.reviewId === reviewId) this.pastRound = round;
      });
    try {
      const client = await this.deps.getClient();
      const result = await client.getReview(this.key(reviewId));
      if (result.success) settle({ reviewId, load: { status: 'ready' }, detail: result.data });
      else
        settle({
          reviewId,
          load: { status: 'error', message: result.error.message },
          detail: this.pastRound?.detail ?? null,
        });
    } catch (error: unknown) {
      log.warn('media review: loading an earlier round failed', { error });
      settle({
        reviewId,
        load: { status: 'error', message: 'That round could not be read.' },
        detail: null,
      });
    }
  }

  // ── Media files ────────────────────────────────────────────────────────────

  asset(path: string): AssetState | undefined {
    return this.assets.get(path);
  }

  /** Reads a media file once; a failed read is tried once more by itself. */
  loadAsset(path: string): void {
    const current = this.assets.get(path);
    if (current && current.status !== 'error') return;
    if (current?.status === 'error' && this.retried.has(path)) return;
    void this.readAsset(path);
  }

  /** The developer's "Try again" on a file that failed twice. */
  reloadAsset(path: string): void {
    this.retried.delete(path);
    this.setAsset(path, undefined);
    void this.readAsset(path);
  }

  /**
   * Replaces a file's state. An object URL it held is revoked here, so a file read again
   * (Try again, or two reads racing) never leaves its earlier copy in memory until dispose.
   */
  private setAsset(path: string, next: AssetState | undefined): void {
    const previous = this.assets.get(path);
    if (previous?.status === 'ready' && (next?.status !== 'ready' || next.url !== previous.url)) {
      this.deps.revokeObjectUrl(previous.url);
      this.objectUrls.delete(previous.url);
    }
    runInAction(() => {
      if (next) this.assets.set(path, next);
      else this.assets.delete(path);
    });
  }

  private async readAsset(path: string, attempt = 1): Promise<void> {
    this.setAsset(path, { status: 'loading' });
    let failure = 'The file could not be read.';
    try {
      const client = await this.deps.getClient();
      const result = await client.readAsset({
        projectId: this.ref.projectId,
        workspaceId: this.ref.workspaceId,
        path,
      });
      if (result.success) {
        const bytes = await result.data.bytes();
        if (!this.started) return;
        const buffer = new ArrayBuffer(bytes.byteLength);
        new Uint8Array(buffer).set(bytes);
        const mimeType = mimeTypeFor(path, result.data.meta.mimeType);
        const url = this.deps.createObjectUrl(new Blob([buffer], { type: mimeType }));
        this.objectUrls.add(url);
        this.setAsset(path, { status: 'ready', url, mimeType });
        return;
      }
      failure = result.error.message;
    } catch (error: unknown) {
      log.warn('media review: reading a media file failed', { error, path });
    }
    if (!this.started) return;
    if (attempt === 1) {
      this.retried.add(path);
      await this.readAsset(path, 2);
      return;
    }
    this.setAsset(path, { status: 'error', message: failure });
  }

  private key(reviewId: string): ReviewKey {
    return { projectId: this.ref.projectId, workspaceId: this.ref.workspaceId, reviewId };
  }
}
