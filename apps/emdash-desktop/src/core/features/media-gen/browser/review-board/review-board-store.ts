import type { Result } from '@emdash/shared';
import type { UploadFileValue } from '@emdash/wire/rpc';
import { action, computed, makeObservable, observable, runInAction, when } from 'mobx';
import { formatBytes } from '@core/primitives/formatting/browser/formatBytes';
import { log } from '@core/primitives/logging/browser/logger';
import { getMediaGenClient } from '../../api/browser/client';
import {
  MAX_MODEL_TOTAL_BYTES,
  MAX_VIEWS_PER_ITEM,
  type MediaError,
  type ReviewDetail,
  type ReviewFeedback,
  type ReviewItem,
  type ReviewRecord,
  type ReviewRef,
  type ViewPin,
} from '../../api/types';
import type { CapturedView, ModelSource, RenderModelPoster } from '../model-viewer/types';

/** A draft is saved this long after the last change (and when the board closes). */
export const DRAFT_SAVE_DELAY_MS = 600;
/** Limits of the feedback schema: longer text is cut rather than rejected by the main process. */
export const ITEM_COMMENT_MAX = 2000;
export const OVERALL_COMMENT_MAX = 4000;
/** Models larger than this get a "Render preview" button instead of a poster drawn on sight. */
export const POSTER_AUTO_MAX_BYTES = 64 * 1024 * 1024;
/** The size posters are drawn at: twice a large tile, so they stay sharp on HiDPI screens. */
const POSTER_WIDTH = 960;
const POSTER_HEIGHT = 720;

type ReviewKey = { projectId: string; workspaceId: string; reviewId: string };
type ReviewChange = {
  workspaceId: string;
  reviewId: string;
  change: 'presented' | 'draft' | 'submitted' | 'delivery';
};
type AssetDownload = {
  readonly meta: { mimeType: string; size?: number };
  bytes(): Promise<Uint8Array>;
  /** Drops a download that will not be read. */
  cancel?(): void;
};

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
  /** A file a .gltf model refers to (buffer or texture), resolved and checked by the main process. */
  readModelPart(input: {
    projectId: string;
    workspaceId: string;
    model: string;
    uri: string;
  }): Promise<Result<AssetDownload, MediaError>>;
  saveViewSnapshot(
    input: ReviewKey & { itemId: string },
    file: UploadFileValue
  ): Promise<Result<{ snapshot: string }, MediaError>>;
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
  /** Draws a model's tile poster. The default loads the 3D chunk only when first called. */
  renderModelPoster: RenderModelPoster;
};

const browserDeps: ReviewBoardStoreDeps = {
  getClient: getMediaGenClient,
  createObjectUrl: (blob) => URL.createObjectURL(blob),
  revokeObjectUrl: (url) => URL.revokeObjectURL(url),
  renderModelPoster: (request) =>
    // oxlint-disable-next-line emdash/no-dynamic-imports -- Keeps three.js out of the main chunk until a model tile shows.
    import('../model-viewer/poster').then((module) => module.renderModelPoster(request)),
};

export type Verdict = 'up' | 'down';
/** One item's feedback. `views` (pinned camera views on a 3D model) is left out when empty. */
export type ItemFeedback = { verdict: Verdict | null; comment: string; views?: ViewPin[] };
export type FeedbackCounts = { liked: number; disliked: number; unrated: number };

/** A model's tile poster. `skipped`: too large to draw on sight; the developer asks for it. */
export type PosterState =
  | { readonly status: 'rendering' }
  | { readonly status: 'ready'; readonly url: string }
  | { readonly status: 'error'; readonly message: string }
  | { readonly status: 'skipped' };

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
const NO_VIEWS: readonly ViewPin[] = [];

export function emptyFeedback(): ReviewFeedback {
  return { items: {}, overall: '' };
}

function cloneView(view: ViewPin): ViewPin {
  return {
    snapshot: view.snapshot,
    position: [view.position[0], view.position[1], view.position[2]],
    target: [view.target[0], view.target[1], view.target[2]],
    fovDeg: view.fovDeg,
  };
}

/** A plain copy of one item's feedback: no observable arrays, and no empty `views`. */
function cloneItem(entry: ItemFeedback): ItemFeedback {
  const copy: ItemFeedback = { verdict: entry.verdict, comment: entry.comment };
  if (entry.views && entry.views.length > 0) copy.views = entry.views.map(cloneView);
  return copy;
}

/** Copies every field the schema knows, so nothing (pinned views included) is lost on a save. */
function cloneFeedback(feedback: ReviewFeedback | undefined): ReviewFeedback {
  if (!feedback) return emptyFeedback();
  const items: ReviewFeedback['items'] = {};
  for (const [id, entry] of Object.entries(feedback.items)) items[id] = cloneItem(entry);
  return { items, overall: feedback.overall };
}

function hasContent(entry: ItemFeedback): boolean {
  return entry.verdict !== null || entry.comment.trim() !== '' || (entry.views?.length ?? 0) > 0;
}

/**
 * The bytes as an ArrayBuffer for a Blob. A download that already owns its whole buffer is used
 * as it is: copying a model of hundreds of megabytes would double the memory it takes.
 */
function wholeBuffer(bytes: Uint8Array): ArrayBuffer {
  const { buffer } = bytes;
  if (
    buffer instanceof ArrayBuffer &&
    bytes.byteOffset === 0 &&
    bytes.byteLength === buffer.byteLength
  ) {
    return buffer;
  }
  const copy = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(copy).set(bytes);
  return copy;
}

function fileName(path: string): string {
  return path.split(/[\\/]/u).pop() || path;
}

/** The parts of one model: reads by normalized URI, their object URLs and bytes. */
type ModelParts = {
  readonly reads: Map<string, Promise<string>>;
  readonly urls: Set<string>;
  bytes: number;
};

/**
 * The cache key of a URI a model refers to: percent-decoded, with `.` and `name/..` segments
 * and repeated slashes collapsed, as the main process's `path.resolve` would. Backslashes stay as
 * they are (a separator on Windows, a file-name character elsewhere), so two keys are equal only
 * when the main process resolves both to the same file. A URI that does not decode keys as itself.
 */
export function normalizePartUri(uri: string): string {
  let decoded: string;
  try {
    decoded = decodeURIComponent(uri);
  } catch {
    return uri;
  }
  const segments: string[] = [];
  for (const segment of decoded.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..' && segments.length > 0 && segments[segments.length - 1] !== '..') {
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  return segments.join('/');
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
    glb: 'model/gltf-binary',
    gltf: 'model/gltf+json',
    bin: 'application/octet-stream',
    ktx2: 'image/ktx2',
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
  /** The item whose view is being saved, so its "Pin this view" waits for the upload. */
  pinningItem: string | null = null;
  readonly assets = observable.map<string, AssetState>({}, { deep: false });
  /** Tile posters of 3D models, keyed by the model's path. */
  readonly posters = observable.map<string, PosterState>({}, { deep: false });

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
  /** Bytes behind each media object URL, for a model's file size. */
  private readonly urlBytes = new Map<string, number>();
  /** Model sources by the model's object URL, so the viewer sees one object per file read. */
  private readonly sources = new Map<string, ModelSource>();
  /** Files each model refers to, read while the model is held. */
  private readonly modelParts = new Map<string, ModelParts>();
  /** How many viewers and poster renders hold each model's parts. */
  private readonly modelHolds = new Map<string, number>();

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
      pinningItem: observable,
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
      removeView: action,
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

  /** Something to send: a verdict, any comment or a pinned view. */
  get canSend(): boolean {
    if (this.readOnly || !this.detail) return false;
    if (this.draft.overall.trim()) return true;
    return Object.values(this.draft.items).some(hasContent);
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

  /** The camera views pinned on an item, oldest first. */
  itemViews(itemId: string): readonly ViewPin[] {
    return this.itemFeedback(itemId).views ?? NO_VIEWS;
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
    this.urlBytes.clear();
    this.sources.clear();
    this.modelParts.clear();
    this.modelHolds.clear();
    runInAction(() => {
      this.assets.clear();
      this.posters.clear();
    });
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
    this.writeItem(itemId, { ...cloneItem(current), verdict: next });
  }

  setComment(itemId: string, comment: string): void {
    if (this.readOnly) return;
    const current = this.draft.items[itemId] ?? EMPTY_ITEM;
    this.writeItem(itemId, { ...cloneItem(current), comment: comment.slice(0, ITEM_COMMENT_MAX) });
  }

  setOverall(overall: string): void {
    if (this.readOnly) return;
    this.draft.overall = overall.slice(0, OVERALL_COMMENT_MAX);
    this.changed();
  }

  /**
   * Saves a captured view of a 3D model: the snapshot is uploaded first, then the view joins the
   * item's feedback and the draft is saved as usual. Resolves null when pinned, else a sentence
   * saying why not. A snapshot left over by a removed view stays on disk as scratch.
   */
  async pinView(itemId: string, capture: CapturedView): Promise<string | null> {
    const refused = this.pinRefusal(itemId);
    if (refused) return refused;
    if (this.pinningItem !== null) return 'A view is still being saved.';
    runInAction(() => {
      this.pinningItem = itemId;
    });
    try {
      const png = new Uint8Array(await capture.png.arrayBuffer());
      const client = await this.deps.getClient();
      const result = await client.saveViewSnapshot(
        { ...this.key(this.ref.reviewId), itemId },
        {
          name: 'view.png',
          mimeType: 'image/png',
          size: png.byteLength,
          source: (async function* () {
            yield png;
          })(),
        }
      );
      if (!result.success) return result.error.message;
      // The review may have been sent, or the limit reached, while the snapshot was uploading.
      const late = this.pinRefusal(itemId);
      if (late) return late;
      const { camera } = capture;
      const view: ViewPin = {
        snapshot: result.data.snapshot,
        position: [camera.position[0], camera.position[1], camera.position[2]],
        target: [camera.target[0], camera.target[1], camera.target[2]],
        fovDeg: camera.fovDeg,
      };
      runInAction(() => {
        const current = cloneItem(this.draft.items[itemId] ?? EMPTY_ITEM);
        this.writeItem(itemId, { ...current, views: [...(current.views ?? []), view] });
      });
      return null;
    } catch (error: unknown) {
      log.warn('media review: pinning a view failed', { error });
      return 'The view could not be saved.';
    } finally {
      runInAction(() => {
        this.pinningItem = null;
      });
    }
  }

  /** Takes a pinned view out of the item's feedback. */
  removeView(itemId: string, index: number): void {
    if (this.readOnly) return;
    const current = cloneItem(this.draft.items[itemId] ?? EMPTY_ITEM);
    const views = current.views ?? [];
    if (index < 0 || index >= views.length) return;
    const rest = views.filter((_, at) => at !== index);
    const next: ItemFeedback = { verdict: current.verdict, comment: current.comment };
    if (rest.length > 0) next.views = rest;
    this.writeItem(itemId, next);
  }

  private pinRefusal(itemId: string): string | null {
    if (this.readOnly) return 'This review can no longer be changed.';
    if (!this.detail?.review.items.some((item) => item.id === itemId))
      return 'That item is not on this board.';
    if ((this.draft.items[itemId]?.views?.length ?? 0) >= MAX_VIEWS_PER_ITEM)
      return `An item takes up to ${MAX_VIEWS_PER_ITEM} pinned views. Remove one to pin another.`;
    return null;
  }

  private writeItem(itemId: string, entry: ItemFeedback): void {
    if (!hasContent(entry) && entry.comment === '') delete this.draft.items[itemId];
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
      this.urlBytes.delete(previous.url);
      this.sources.delete(previous.url);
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
        const mimeType = mimeTypeFor(path, result.data.meta.mimeType);
        const url = this.deps.createObjectUrl(new Blob([wholeBuffer(bytes)], { type: mimeType }));
        this.objectUrls.add(url);
        this.urlBytes.set(url, bytes.byteLength);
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

  // ── 3D models ──────────────────────────────────────────────────────────────

  /**
   * What the 3D viewer loads for a model item, once its file is read (`loadAsset`); null before.
   * The same object comes back for the same read, so the viewer does not load the model twice.
   */
  modelSource(item: ReviewItem): ModelSource | null {
    const state = this.assets.get(item.path);
    if (state?.status !== 'ready') return null;
    const known = this.sources.get(state.url);
    if (known) return known;
    const path = item.path;
    const source: ModelSource = {
      url: state.url,
      format: path.toLowerCase().endsWith('.gltf') ? 'gltf' : 'glb',
      name: fileName(path),
      bytes: this.urlBytes.get(state.url) ?? item.bytes ?? 0,
      resolvePart: (uri) => this.modelPartUrl(path, uri),
    };
    this.sources.set(state.url, source);
    return source;
  }

  /**
   * An object URL for a file a .gltf refers to (`uri` as written in the model), read through the
   * main process, which resolves it beside the model and checks it stays in the workspace. Reads
   * are shared by spelling-equivalent URIs (`a.bin`, `./a.bin`, `a%2Ebin`) and kept while the
   * model is held (`holdModel`); a failed read is tried again on the next call. A model's file
   * plus its parts may not pass `MAX_MODEL_TOTAL_BYTES`; a part's size is checked before its
   * bytes are read. Rejects with an Error whose message is a sentence.
   */
  modelPartUrl(modelPath: string, uri: string): Promise<string> {
    const parts = this.partsOf(modelPath);
    const key = normalizePartUri(uri);
    const known = parts.reads.get(key);
    if (known) return known;
    const reading = this.readModelPart(modelPath, uri, parts);
    parts.reads.set(key, reading);
    reading.catch(() => {
      if (parts.reads.get(key) === reading) parts.reads.delete(key);
    });
    return reading;
  }

  /**
   * Keeps a model's parts in memory while something shows it (the lightbox's viewer, a poster
   * being drawn). When the last hold is released the parts are freed; a later view reads them
   * again. Returns the release, which may be called more than once.
   */
  holdModel(modelPath: string): () => void {
    this.modelHolds.set(modelPath, (this.modelHolds.get(modelPath) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = (this.modelHolds.get(modelPath) ?? 1) - 1;
      if (left > 0) {
        this.modelHolds.set(modelPath, left);
        return;
      }
      this.modelHolds.delete(modelPath);
      this.freeModelParts(modelPath);
    };
  }

  private partsOf(modelPath: string): ModelParts {
    let parts = this.modelParts.get(modelPath);
    if (!parts) {
      parts = { reads: new Map(), urls: new Set(), bytes: 0 };
      this.modelParts.set(modelPath, parts);
    }
    return parts;
  }

  private freeModelParts(modelPath: string): void {
    const parts = this.modelParts.get(modelPath);
    if (!parts) return;
    this.modelParts.delete(modelPath);
    for (const url of parts.urls) {
      this.deps.revokeObjectUrl(url);
      this.objectUrls.delete(url);
    }
  }

  /** The bytes a model's parts may still take: the total cap less its file and parts so far. */
  private partBudget(modelPath: string, parts: ModelParts): number {
    const state = this.assets.get(modelPath);
    const main = state?.status === 'ready' ? (this.urlBytes.get(state.url) ?? 0) : 0;
    return MAX_MODEL_TOTAL_BYTES - main - parts.bytes;
  }

  private async readModelPart(modelPath: string, uri: string, parts: ModelParts): Promise<string> {
    const unreadable = `${uri}, which this model refers to, could not be read.`;
    const tooLarge = `This model and the files it refers to are larger than ${formatBytes(MAX_MODEL_TOTAL_BYTES)}, the most the viewer shows.`;
    let result: Result<AssetDownload, MediaError>;
    try {
      const client = await this.deps.getClient();
      result = await client.readModelPart({
        projectId: this.ref.projectId,
        workspaceId: this.ref.workspaceId,
        model: modelPath,
        uri,
      });
    } catch (error: unknown) {
      log.warn('media review: reading a model part failed', { error, modelPath, uri });
      throw new Error(unreadable);
    }
    if (!result.success) throw new Error(result.error.message);
    const download = result.data;
    // Reserve the announced size before reading, so parts read side by side share one budget.
    const announced = download.meta.size;
    let reserved = 0;
    if (typeof announced === 'number') {
      if (announced > this.partBudget(modelPath, parts)) {
        download.cancel?.();
        throw new Error(tooLarge);
      }
      reserved = announced;
      parts.bytes += reserved;
    }
    let bytes: Uint8Array;
    try {
      bytes = await download.bytes();
    } catch (error: unknown) {
      parts.bytes -= reserved;
      log.warn('media review: reading a model part failed', { error, modelPath, uri });
      throw new Error(unreadable);
    }
    parts.bytes += bytes.byteLength - reserved;
    if (reserved === 0 && this.partBudget(modelPath, parts) < 0) {
      parts.bytes -= bytes.byteLength;
      throw new Error(tooLarge);
    }
    if (!this.started) throw new Error('The review board was closed.');
    // Freed while reading: nothing holds the model any more, so the read is not kept.
    if (this.modelParts.get(modelPath) !== parts) throw new Error('The model was closed.');
    const type = mimeTypeFor(uri.split(/[?#]/u)[0] ?? uri, download.meta.mimeType);
    const url = this.deps.createObjectUrl(new Blob([wholeBuffer(bytes)], { type }));
    this.objectUrls.add(url);
    parts.urls.add(url);
    return url;
  }

  poster(path: string): PosterState | undefined {
    return this.posters.get(path);
  }

  /**
   * Draws a model's tile poster once. Models above `POSTER_AUTO_MAX_BYTES` are `skipped` until
   * the developer asks (`force`), which also retries a poster that failed.
   */
  loadPoster(item: ReviewItem, options: { force?: boolean } = {}): void {
    const force = options.force === true;
    const current = this.posters.get(item.path);
    if (current?.status === 'rendering' || current?.status === 'ready') return;
    if (current && !force) return;
    // The file and what it refers to, when the main process measured both; else the file alone.
    const size = item.modelInfo?.totalBytes ?? item.bytes ?? 0;
    if (!force && size > POSTER_AUTO_MAX_BYTES) {
      this.setPoster(item.path, { status: 'skipped' });
      return;
    }
    this.setPoster(item.path, { status: 'rendering' });
    // A retry after the file itself failed reads it again.
    if (force && this.assets.get(item.path)?.status === 'error') this.reloadAsset(item.path);
    void this.renderPoster(item);
  }

  private async renderPoster(item: ReviewItem): Promise<void> {
    const path = item.path;
    this.loadAsset(path);
    await when(() => {
      const state = this.assets.get(path);
      return !this.started || state?.status === 'ready' || state?.status === 'error';
    });
    if (!this.started) return;
    const state = this.assets.get(path);
    const source = this.modelSource(item);
    if (!source) {
      const message = state?.status === 'error' ? state.message : 'The file could not be read.';
      this.setPoster(path, { status: 'error', message });
      return;
    }
    // The parts stay only while the poster is drawn, unless the lightbox holds them too.
    const release = this.holdModel(path);
    try {
      const png = await this.deps.renderModelPoster({
        source,
        width: POSTER_WIDTH,
        height: POSTER_HEIGHT,
      });
      release();
      if (!this.started) return;
      const url = this.deps.createObjectUrl(png);
      this.objectUrls.add(url);
      this.setPoster(path, { status: 'ready', url });
    } catch (error: unknown) {
      release();
      log.warn('media review: drawing a model preview failed', { error, path });
      if (!this.started) return;
      const message =
        error instanceof Error && error.message
          ? error.message
          : 'The preview of this model could not be drawn.';
      this.setPoster(path, { status: 'error', message });
    }
  }

  private setPoster(path: string, next: PosterState): void {
    const previous = this.posters.get(path);
    if (previous?.status === 'ready' && (next.status !== 'ready' || next.url !== previous.url)) {
      this.deps.revokeObjectUrl(previous.url);
      this.objectUrls.delete(previous.url);
    }
    runInAction(() => this.posters.set(path, next));
  }

  private key(reviewId: string): ReviewKey {
    return { projectId: this.ref.projectId, workspaceId: this.ref.workspaceId, reviewId };
  }
}
