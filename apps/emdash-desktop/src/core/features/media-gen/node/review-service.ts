import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { err, ok, type Result } from '@emdash/shared';
import type { ReviewAck } from '../api/contract';
import { newReviewId } from '../api/media-paths';
import { formatFeedbackNotice } from '../api/notice-format';
import { isReviewId } from '../api/tools/parse-arguments';
import {
  MEDIA_DIR,
  reviewFeedbackSchema,
  type AssetKind,
  type MediaError,
  type ReviewDetail,
  type ReviewFeedback,
  type ReviewItem,
  type ReviewRecord,
  type ReviewSummary,
} from '../api/types';
import { inspectModel } from './model-inspect';
import { NOTICE_REPORT_TIMEOUT_MS } from './notice-hub';
import type { LocalCaller, MediaAccessPort, MediaStorePort, NoticePort } from './ports';
import type { ReviewChange, ReviewHub } from './review-hub';

/** Names a workspace for the window's calls; the review id comes separately. */
export type WorkspaceRef = { readonly projectId: string; readonly workspaceId: string };

export type PresentReviewInput = {
  readonly title: string;
  readonly items: readonly { path: string; label?: string; caption?: string }[];
  readonly notes?: string;
  readonly parentReviewId?: string;
};

export type ReviewServiceDeps = {
  readonly access: MediaAccessPort;
  readonly store: MediaStorePort;
  readonly hub: Pick<ReviewHub, 'present'>;
  readonly notices: NoticePort;
  readonly emitChange: (event: ReviewChange) => void;
  readonly now?: () => Date;
  /** Six hex digits for a new review id; `randomBytes(3)` by default. */
  readonly randomHex?: () => string;
  /**
   * How old a `message-pending` delivery may get before it counts as undelivered. Defaults to a
   * minute past the notice hub's own wait.
   */
  readonly staleDeliveryMs?: number;
  /** Checks a presented 3D model; `inspectModel` by default (tests replace it). */
  readonly inspectModel?: typeof inspectModel;
};

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

function isPng(bytes: Uint8Array): boolean {
  return bytes.byteLength > PNG_MAGIC.length && PNG_MAGIC.every((byte, i) => bytes[i] === byte);
}

/** The session a feedback message is typed into. */
type SessionScope = {
  readonly conversationId: string;
  readonly taskId: string;
  readonly projectId: string;
};

const STALE_DELIVERY_DETAIL =
  'Maestro lost track of the message (it restarted or the window reloaded) before it was delivered.';

/** How many rounds back the lineage strip follows parent links. */
const LINEAGE_MAX = 50;

function unknownReview(reviewId: string): MediaError {
  return {
    code: 'unknown-review',
    message: `There is no review ${reviewId} in this workspace.`,
  };
}

/** Absolute path of a stored item path: workspace-relative paths are joined to the workspace. */
export function absoluteItemPath(workspacePath: string, stored: string): string {
  if (path.isAbsolute(stored) || path.win32.isAbsolute(stored)) return stored;
  return path.join(workspacePath, ...stored.split('/'));
}

/**
 * Absolute paths for the agent: item id -> the item's file, and stored snapshot path -> the
 * snapshot of each view pinned in the feedback (or draft). Item ids never contain a slash.
 */
export function itemPaths(workspacePath: string, review: ReviewRecord): Record<string, string> {
  const paths: Record<string, string> = Object.fromEntries(
    review.items.map((item) => [item.id, absoluteItemPath(workspacePath, item.path)])
  );
  const feedback = review.feedback ?? review.draft;
  for (const entry of Object.values(feedback?.items ?? {})) {
    for (const view of entry.views ?? []) {
      paths[view.snapshot] = absoluteItemPath(workspacePath, view.snapshot);
    }
  }
  return paths;
}

function summaryOf(review: ReviewRecord): ReviewSummary {
  const feedback = review.feedback ?? review.draft;
  let liked = 0;
  let disliked = 0;
  for (const item of review.items) {
    const verdict = feedback?.items[item.id]?.verdict;
    if (verdict === 'up') liked += 1;
    else if (verdict === 'down') disliked += 1;
  }
  return {
    id: review.id,
    title: review.title,
    round: review.round,
    createdAt: review.createdAt,
    status: review.status,
    itemCount: review.items.length,
    ...(review.parentReviewId ? { parentReviewId: review.parentReviewId } : {}),
    liked,
    disliked,
  };
}

/**
 * Review boards: an agent presents a set of images and videos, the developer gives verdicts and
 * comments in the window, and the feedback goes back to the agent, either as the result of a
 * waiting `media_get_feedback` call or as a message typed into its conversation. Feedback is
 * always stored before it is delivered.
 *
 * Reviews live as JSON sidecars in their workspace (`.maestro/media/reviews/<id>.json`); a review
 * belongs to the workspace it was presented in. Writes to one review are serialized.
 */
export class ReviewService {
  private readonly now: () => Date;
  private readonly randomHex: () => string;
  /** One write chain per review, so a draft save cannot overwrite a submit. */
  private readonly chains = new Map<string, Promise<unknown>>();
  /** `media_get_feedback` calls waiting for a review's feedback. */
  private readonly waiters = new Map<string, Set<(review: ReviewRecord) => void>>();
  /** Reviews whose feedback message is with the notice hub right now. */
  private readonly inFlight = new Set<string>();
  /** The session that presented each review during this run of the app (see `deliver`). */
  private readonly presenters = new Map<string, SessionScope>();
  private readonly staleDeliveryMs: number;
  private readonly inspectModel: typeof inspectModel;

  constructor(private readonly deps: ReviewServiceDeps) {
    this.now = deps.now ?? (() => new Date());
    this.inspectModel = deps.inspectModel ?? inspectModel;
    this.randomHex = deps.randomHex ?? (() => randomBytes(3).toString('hex'));
    this.staleDeliveryMs = deps.staleDeliveryMs ?? NOTICE_REPORT_TIMEOUT_MS + 60_000;
  }

  /**
   * Stores a new board and hands it to the windows. Every item is checked against the caller's
   * workspace first; one bad path refuses the whole call and nothing is stored.
   */
  async present(
    caller: LocalCaller,
    input: PresentReviewInput
  ): Promise<Result<{ review: ReviewRecord; ack: ReviewAck }, MediaError>> {
    const ref = { projectId: caller.projectId, workspaceId: caller.workspaceId };
    let round = 1;
    if (input.parentReviewId) {
      const parent = await this.readOwn(caller.workspacePath, ref, input.parentReviewId);
      if (!parent) return err(unknownReview(input.parentReviewId));
      round = parent.round + 1;
    }

    const items: ReviewItem[] = [];
    for (const [index, entry] of input.items.entries()) {
      const id = String(index + 1);
      const refuse = (error: MediaError) =>
        err({
          code: error.code,
          message: `Item ${id} (${entry.path}): ${error.message} Nothing was presented.`,
        });
      const located = await this.deps.access.locate(ref, entry.path, ['image', 'video', 'model']);
      if (!located.success) return refuse(located.error);
      const kind = assetKindOf(located.data.kind);
      if (kind === null) {
        return refuse({ code: 'not-media', message: 'That file cannot be a review item.' });
      }
      let modelInfo: ReviewItem['modelInfo'];
      if (kind === 'model') {
        // The model and the allowed folders are looked up once for all of its parts.
        const locator = await this.deps.access.partLocator(ref, located.data.stored);
        if (!locator.success) return refuse(locator.error);
        const inspected = await this.inspectModel(located.data, locator.data);
        if (!inspected.success) return refuse(inspected.error);
        modelInfo = inspected.data.modelInfo;
      }
      const generated = await this.deps.store.generationForPath(
        caller.workspacePath,
        located.data.stored
      );
      const output = generated?.record.outputs.find(
        (candidate) => candidate.index === generated.index
      );
      items.push({
        id,
        path: located.data.stored,
        kind,
        bytes: located.data.size,
        ...(modelInfo ? { modelInfo } : {}),
        ...(entry.label ? { label: entry.label } : {}),
        ...(entry.caption ? { caption: entry.caption } : {}),
        ...(generated
          ? {
              generationId: generated.record.id,
              prompt: generated.record.request.prompt,
              model: generated.record.request.model,
              ...(output?.seed !== undefined ? { seed: output.seed } : {}),
            }
          : {}),
      });
    }

    const dir = await this.deps.store.ensureMediaDir(caller.workspacePath);
    if (!dir.success) return err(dir.error);

    const now = this.now();
    let id = newReviewId(now, this.randomHex());
    for (let attempt = 0; attempt < 5; attempt += 1) {
      if (!(await this.deps.store.readReview(caller.workspacePath, id))) break;
      id = newReviewId(now, this.randomHex());
    }

    const review: ReviewRecord = {
      schemaVersion: 1,
      id,
      title: input.title,
      ...(input.notes ? { notes: input.notes } : {}),
      createdAt: now.toISOString(),
      conversationId: caller.conversationId,
      taskId: caller.taskId,
      projectId: caller.projectId,
      workspaceId: caller.workspaceId,
      agentName: caller.name,
      ...(input.parentReviewId ? { parentReviewId: input.parentReviewId } : {}),
      round,
      items,
      status: 'pending',
    };
    const written = await this.deps.store.writeReview(caller.workspacePath, review);
    if (!written.success) return err(written.error);
    this.presenters.set(waiterKey(caller.workspaceId, id), {
      conversationId: caller.conversationId,
      taskId: caller.taskId,
      projectId: caller.projectId,
    });
    this.deps.emitChange({ workspaceId: caller.workspaceId, reviewId: id, change: 'presented' });

    const ack = await this.deps.hub.present({
      conversationId: caller.conversationId,
      review: {
        projectId: caller.projectId,
        workspaceId: caller.workspaceId,
        taskId: caller.taskId,
        reviewId: id,
        title: input.title,
      },
      round,
      itemCount: items.length,
    });
    return ok({ review, ack });
  }

  /** The workspace's reviews, newest first. */
  async list(ref: WorkspaceRef): Promise<Result<ReviewSummary[], MediaError>> {
    const workspacePath = await this.deps.access.workspacePath(ref);
    if (!workspacePath.success) return err(workspacePath.error);
    const reviews = await this.deps.store.listReviews(workspacePath.data);
    return ok(
      reviews
        .filter((review) => this.belongs(review, ref))
        .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
        .map(summaryOf)
    );
  }

  async get(ref: WorkspaceRef, reviewId: string): Promise<Result<ReviewDetail, MediaError>> {
    const workspacePath = await this.deps.access.workspacePath(ref);
    if (!workspacePath.success) return err(workspacePath.error);
    const review = await this.readOwn(workspacePath.data, ref, reviewId);
    if (!review) return err(unknownReview(reviewId));
    return ok(await this.detail(workspacePath.data, ref, review));
  }

  async saveDraft(
    ref: WorkspaceRef,
    reviewId: string,
    feedback: ReviewFeedback
  ): Promise<Result<{ saved: true }, MediaError>> {
    const workspacePath = await this.deps.access.workspacePath(ref);
    if (!workspacePath.success) return err(workspacePath.error);
    const result = await this.serialized(
      reviewId,
      async (): Promise<Result<{ saved: true }, MediaError>> => {
        const review = await this.readOwn(workspacePath.data, ref, reviewId);
        if (!review) return err(unknownReview(reviewId));
        if (review.status === 'submitted') return err(alreadySubmitted(review));
        const checked = checkFeedback(review, feedback);
        if (!checked.success) return checked;
        const written = await this.deps.store.writeReview(workspacePath.data, {
          ...review,
          draft: checked.data,
        });
        if (!written.success) return err(written.error);
        return ok({ saved: true as const });
      }
    );
    if (result.success) {
      this.deps.emitChange({ workspaceId: ref.workspaceId, reviewId, change: 'draft' });
    }
    return result;
  }

  /**
   * Stores the PNG of a camera view the developer pinned on an item of a pending review, under
   * `.maestro/media/views/<reviewId>/`. The window then adds the view to its draft; a snapshot
   * that never makes it into feedback stays on disk as scratch.
   */
  async saveViewSnapshot(
    ref: WorkspaceRef,
    reviewId: string,
    itemId: string,
    bytes: Uint8Array
  ): Promise<Result<{ snapshot: string }, MediaError>> {
    const workspacePath = await this.deps.access.workspacePath(ref);
    if (!workspacePath.success) return err(workspacePath.error);
    return this.serialized(
      reviewId,
      async (): Promise<Result<{ snapshot: string }, MediaError>> => {
        const review = await this.readOwn(workspacePath.data, ref, reviewId);
        if (!review) return err(unknownReview(reviewId));
        if (review.status !== 'pending') return err(alreadySubmitted(review));
        if (!review.items.some((item) => item.id === itemId)) {
          return err({
            code: 'invalid-request',
            message: `The review "${review.title}" has no item ${itemId}.`,
          });
        }
        if (!isPng(bytes)) {
          return err({ code: 'invalid-request', message: 'The view snapshot is not a PNG image.' });
        }
        const written = await this.deps.store.writeViewSnapshot(
          workspacePath.data,
          reviewId,
          itemId,
          bytes
        );
        return written.success ? ok({ snapshot: written.data }) : err(written.error);
      }
    );
  }

  /**
   * Stores the developer's feedback, then gives it to a waiting `media_get_feedback` call, or
   * else sends it to the agent as a message (not awaited: the delivery state follows later).
   */
  async submit(
    ref: WorkspaceRef,
    reviewId: string,
    feedback: ReviewFeedback
  ): Promise<Result<ReviewDetail, MediaError>> {
    const workspacePath = await this.deps.access.workspacePath(ref);
    if (!workspacePath.success) return err(workspacePath.error);
    const stored = await this.serialized(
      reviewId,
      async (): Promise<Result<ReviewRecord, MediaError>> => {
        const review = await this.readOwn(workspacePath.data, ref, reviewId);
        if (!review) return err(unknownReview(reviewId));
        if (review.status === 'submitted') return err(alreadySubmitted(review));
        const checked = checkFeedback(review, feedback);
        if (!checked.success) return checked;
        const at = this.now().toISOString();
        const waiting = (this.waiters.get(waiterKey(ref.workspaceId, reviewId))?.size ?? 0) > 0;
        const { draft: _draft, ...rest } = review;
        const next: ReviewRecord = {
          ...rest,
          status: 'submitted',
          feedback: { ...checked.data, submittedAt: at },
          delivery: { state: waiting ? 'tool' : 'message-pending', at },
        };
        const written = await this.deps.store.writeReview(workspacePath.data, next);
        if (!written.success) return err(written.error);
        return ok(next);
      }
    );
    if (!stored.success) return stored;
    this.deps.emitChange({ workspaceId: ref.workspaceId, reviewId, change: 'submitted' });

    const review = stored.data;
    if (review.delivery?.state === 'tool' && this.resolveWaiters(ref.workspaceId, review)) {
      return ok(await this.detail(workspacePath.data, ref, review));
    }
    if (review.delivery?.state === 'tool') {
      // The waiting call left between the decision and the write: send a message instead.
      const pending = await this.setDelivery(workspacePath.data, ref, reviewId, {
        state: 'message-pending',
      });
      this.deliver(workspacePath.data, ref, pending ?? review);
      return ok(await this.detail(workspacePath.data, ref, pending ?? review));
    }
    this.deliver(workspacePath.data, ref, review);
    return ok(await this.detail(workspacePath.data, ref, review));
  }

  /** Sends the stored feedback to the agent again as a message. */
  async redeliver(ref: WorkspaceRef, reviewId: string): Promise<Result<ReviewDetail, MediaError>> {
    const workspacePath = await this.deps.access.workspacePath(ref);
    if (!workspacePath.success) return err(workspacePath.error);
    const current = await this.readOwn(workspacePath.data, ref, reviewId);
    if (!current) return err(unknownReview(reviewId));
    if (current.status !== 'submitted' || !current.feedback) {
      return err({
        code: 'invalid-request',
        message: `The review "${current.title}" has no feedback to send yet.`,
      });
    }
    // Already on its way: sending again would type it twice. A stale pending state (the app
    // restarted or the hub gave up) counts as undelivered and is sent again.
    if (this.withLiveDelivery(current).delivery?.state === 'message-pending') {
      return ok(await this.detail(workspacePath.data, ref, current));
    }
    const pending = await this.setDelivery(workspacePath.data, ref, reviewId, {
      state: 'message-pending',
    });
    if (!pending) return err(unknownReview(reviewId));
    this.deliver(workspacePath.data, ref, pending);
    return ok(await this.detail(workspacePath.data, ref, pending));
  }

  /**
   * For `media_get_feedback`: the review at once when it is submitted or `waitMs` is 0, else
   * once the developer submits or `waitMs` passes, whichever comes first.
   */
  async feedback(
    caller: LocalCaller,
    reviewId: string,
    waitMs: number
  ): Promise<Result<ReviewRecord, MediaError>> {
    const ref = { projectId: caller.projectId, workspaceId: caller.workspaceId };
    const key = waiterKey(caller.workspaceId, reviewId);
    // Read and register in the review's write chain, the same chain `submit` decides in: either
    // this call sees the feedback, or `submit` sees this waiter and sends no message.
    const registered = await this.serialized(reviewId, async () => {
      const review = await this.readOwn(caller.workspacePath, ref, reviewId);
      if (!review) return null;
      if (review.status === 'submitted' || waitMs <= 0) return { review };
      return { review, wait: this.addWaiter(key, waitMs) };
    });
    if (!registered) return err(unknownReview(reviewId));
    if (!registered.wait) return ok(registered.review);
    const submitted = await registered.wait;
    if (submitted) return ok(submitted);
    // Timed out: read again, in case it was submitted as the wait ended.
    const latest = await this.readOwn(caller.workspacePath, ref, reviewId);
    return ok(latest ?? registered.review);
  }

  /** Registers a waiter synchronously; resolves with the submitted review, or null on timeout. */
  private addWaiter(key: string, waitMs: number): Promise<ReviewRecord | null> {
    return new Promise<ReviewRecord | null>((resolve) => {
      const waiters = this.waiters.get(key) ?? new Set<(review: ReviewRecord) => void>();
      this.waiters.set(key, waiters);
      const done = (value: ReviewRecord | null) => {
        clearTimeout(timer);
        waiters.delete(onSubmit);
        if (waiters.size === 0 && this.waiters.get(key) === waiters) this.waiters.delete(key);
        resolve(value);
      };
      const onSubmit = (value: ReviewRecord) => done(value);
      const timer = setTimeout(() => done(null), waitMs);
      waiters.add(onSubmit);
    });
  }

  /**
   * The review as the window should see it: a `message-pending` delivery that no notice is
   * carrying any more (the app restarted, the brain window reloaded) or that is older than the
   * notice hub's wait counts as undelivered, so the board offers to send it again.
   */
  private withLiveDelivery(review: ReviewRecord): ReviewRecord {
    const delivery = review.delivery;
    if (delivery?.state !== 'message-pending') return review;
    const age = this.now().getTime() - Date.parse(delivery.at);
    const carried = this.inFlight.has(waiterKey(review.workspaceId, review.id));
    if (carried && !(age > this.staleDeliveryMs)) return review;
    return {
      ...review,
      delivery: { state: 'undelivered', at: delivery.at, detail: STALE_DELIVERY_DETAIL },
    };
  }

  private resolveWaiters(workspaceId: string, review: ReviewRecord): boolean {
    const waiters = this.waiters.get(waiterKey(workspaceId, review.id));
    if (!waiters || waiters.size === 0) return false;
    for (const resolve of [...waiters]) resolve(review);
    return true;
  }

  /**
   * Sends the feedback message and records how it went. Never throws.
   *
   * The review file lives in the agent's own workspace, so the agent can rewrite its
   * `conversationId`. The message therefore goes to the session that presented the review, as
   * recorded in memory by `present`. After a restart that record is gone and the stored scope is
   * used; the brain window's messenger then refuses to type into a conversation that does not
   * belong to `taskId` in the agent roster, so an edited file cannot reach another task's agent.
   */
  private deliver(workspacePath: string, ref: WorkspaceRef, review: ReviewRecord): void {
    const key = waiterKey(ref.workspaceId, review.id);
    const scope = this.presenters.get(key) ?? {
      conversationId: review.conversationId,
      taskId: review.taskId,
      projectId: review.projectId,
    };
    const text = formatFeedbackNotice(review, itemPaths(workspacePath, review));
    this.inFlight.add(key);
    void this.deps.notices
      .send({
        conversationId: scope.conversationId,
        projectId: scope.projectId,
        taskId: scope.taskId,
        kind: 'feedback',
        text,
      })
      .catch((error: unknown) => ({
        delivered: false,
        detail: error instanceof Error ? error.message : String(error),
      }))
      .then(async (report) => {
        await this.setDelivery(workspacePath, ref, review.id, {
          state: report.delivered ? 'message' : 'undelivered',
          ...(report.detail ? { detail: report.detail } : {}),
        });
      })
      .catch(() => undefined)
      .finally(() => {
        this.inFlight.delete(key);
      });
  }

  /** Writes a delivery state and emits `delivery`; the updated record, or null when gone. */
  private async setDelivery(
    workspacePath: string,
    ref: WorkspaceRef,
    reviewId: string,
    delivery: { state: 'message-pending' | 'message' | 'undelivered'; detail?: string }
  ): Promise<ReviewRecord | null> {
    const updated = await this.serialized(reviewId, async () => {
      const review = await this.readOwn(workspacePath, ref, reviewId);
      if (!review) return null;
      const next: ReviewRecord = {
        ...review,
        delivery: { ...delivery, at: this.now().toISOString() },
      };
      const written = await this.deps.store.writeReview(workspacePath, next);
      return written.success ? next : null;
    });
    if (updated) {
      this.deps.emitChange({ workspaceId: ref.workspaceId, reviewId, change: 'delivery' });
    }
    return updated;
  }

  private async detail(
    workspacePath: string,
    ref: WorkspaceRef,
    stored: ReviewRecord
  ): Promise<ReviewDetail> {
    const review = this.withLiveDelivery(stored);
    const chain: ReviewRecord[] = [review];
    const seen = new Set([review.id]);
    let parentId = review.parentReviewId;
    while (parentId && !seen.has(parentId) && chain.length < LINEAGE_MAX) {
      seen.add(parentId);
      const parent = await this.readOwn(workspacePath, ref, parentId);
      if (!parent) break;
      chain.unshift(parent);
      parentId = parent.parentReviewId;
    }
    const checks = await Promise.all(
      review.items.map(async (item) => {
        const resolved = await this.deps.access.resolveStored(ref, item.path);
        return resolved.success ? null : item.id;
      })
    );
    return {
      review,
      lineage: chain.map(summaryOf),
      missing: checks.filter((id): id is string => id !== null),
    };
  }

  /** The review when its id is well formed and it belongs to this workspace. */
  private async readOwn(
    workspacePath: string,
    ref: WorkspaceRef,
    reviewId: string
  ): Promise<ReviewRecord | null> {
    // Ids name files: anything but the generated form is never read.
    if (!isReviewId(reviewId)) return null;
    const review = await this.deps.store.readReview(workspacePath, reviewId);
    return review && this.belongs(review, ref) ? review : null;
  }

  private belongs(review: ReviewRecord, ref: WorkspaceRef): boolean {
    return review.projectId === ref.projectId && review.workspaceId === ref.workspaceId;
  }

  private serialized<T>(reviewId: string, work: () => Promise<T>): Promise<T> {
    const previous = this.chains.get(reviewId) ?? Promise.resolve();
    const run = previous.then(work, work);
    const settled = run.then(
      () => undefined,
      () => undefined
    );
    this.chains.set(reviewId, settled);
    void settled.then(() => {
      if (this.chains.get(reviewId) === settled) this.chains.delete(reviewId);
    });
    return run;
  }
}

function assetKindOf(kind: string): AssetKind | null {
  return kind === 'image' || kind === 'video' || kind === 'model' ? kind : null;
}

function waiterKey(workspaceId: string, reviewId: string): string {
  return `${workspaceId}\u0000${reviewId}`;
}

function alreadySubmitted(review: ReviewRecord): MediaError {
  return {
    code: 'already-submitted',
    message: `Feedback on the review "${review.title}" was already sent.`,
  };
}

function isSnapshotOf(reviewId: string, itemId: string, snapshot: string): boolean {
  const prefix = `${MEDIA_DIR}/views/${reviewId}/item-${itemId}-`;
  if (!snapshot.startsWith(prefix) || !snapshot.endsWith('.png')) return false;
  return /^\d{1,6}$/u.test(snapshot.slice(prefix.length, -'.png'.length));
}

/** Feedback names only items of the review and keeps within the schema's limits. */
function checkFeedback(
  review: ReviewRecord,
  feedback: ReviewFeedback
): Result<ReviewFeedback, MediaError> {
  const parsed = reviewFeedbackSchema.safeParse(feedback);
  if (!parsed.success) {
    return err({
      code: 'invalid-request',
      message:
        'The feedback is not valid: a comment may be too long, or an item may have too many pinned views.',
    });
  }
  const known = new Set(review.items.map((item) => item.id));
  const unknown = Object.keys(parsed.data.items).filter((id) => !known.has(id));
  if (unknown.length > 0) {
    return err({
      code: 'invalid-request',
      message: `The review "${review.title}" has no item ${unknown.join(', ')}.`,
    });
  }
  // A pinned view names a snapshot Maestro saved for that item: the agent is told to open it.
  for (const [itemId, entry] of Object.entries(parsed.data.items)) {
    const stray = entry.views?.find((view) => !isSnapshotOf(review.id, itemId, view.snapshot));
    if (stray) {
      return err({
        code: 'invalid-request',
        message: `A view pinned on item ${itemId} names ${stray.snapshot}, which is not a snapshot Maestro saved for it.`,
      });
    }
  }
  return ok(parsed.data);
}
