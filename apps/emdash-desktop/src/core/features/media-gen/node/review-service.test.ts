import path from 'node:path';
import { err, ok } from '@emdash/shared';
import { describe, expect, it, vi } from 'vitest';
import type { ReviewAck } from '../api/contract';
import { fileKindOfPath, type FileKind } from '../api/media-paths';
import { formatFeedbackNotice } from '../api/notice-format';
import type { GenerationRecord, ReviewRecord } from '../api/types';
import type { LocalCaller, MediaAccessPort, MediaStorePort, NoticePort } from './ports';
import type { ReviewChange } from './review-hub';
import { itemPaths, ReviewService, type ReviewServiceDeps } from './review-service';

const WORKSPACE = path.resolve('/repo');
const caller: LocalCaller = {
  conversationId: 'c1',
  projectId: 'p1',
  taskId: 't1',
  workspaceId: 'w1',
  name: 'Claude',
  workspacePath: WORKSPACE,
};
const ref = { projectId: 'p1', workspaceId: 'w1' };

const generation: GenerationRecord = {
  schemaVersion: 1,
  id: 'g-20261218-3fa9c1',
  kind: 'image',
  status: 'completed',
  createdAt: 'x',
  conversationId: 'c1',
  taskId: 't1',
  projectId: 'p1',
  request: { prompt: 'a fox logo', model: 'google/gemini', n: 2, references: [] },
  outputs: [
    { index: 1, status: 'ok', path: 'gen/g-1.png', seed: 41 },
    { index: 2, status: 'ok', path: 'gen/g-2.png', seed: 42 },
  ],
  costUsd: 0.08,
};

type Deferred = { resolve: (report: { delivered: boolean; detail?: string }) => void };

function setup(
  options: { ack?: ReviewAck; inspectModel?: ReviewServiceDeps['inspectModel'] } = {}
) {
  const reviews = new Map<string, ReviewRecord>();
  const changes: ReviewChange[] = [];
  const sends: Deferred[] = [];
  let hex = 0;
  let snapshots = 0;

  const access: MediaAccessPort = {
    localCaller: async () => ok(caller),
    workspacePath: async (target) =>
      target.workspaceId === 'w1' || target.workspaceId === 'w2'
        ? ok(WORKSPACE)
        : err({ code: 'unknown-workspace', message: 'No such workspace.' }),
    locate: async (_target, file, kinds: readonly FileKind[]) => {
      if (file.includes('outside')) {
        return err({ code: 'outside-roots', message: 'That file is outside your workspace.' });
      }
      const kind = fileKindOfPath(file);
      if (!kind || !kinds.includes(kind)) {
        return err({ code: 'not-media', message: 'That is not an image or video.' });
      }
      return ok({ path: path.join(WORKSPACE, file), stored: file, kind, size: 10 });
    },
    resolveStored: async (_target, stored) =>
      stored.includes('gone')
        ? err({ code: 'not-found', message: 'Missing.' })
        : ok({ path: path.join(WORKSPACE, stored), stored, kind: 'image', size: 1 }),
    locatePart: vi.fn<MediaAccessPort['locatePart']>(async (_target, _model, uri) =>
      uri.includes('missing')
        ? err({ code: 'not-found', message: `There is no file at ${uri}.` })
        : ok({ path: path.join(WORKSPACE, uri), stored: uri, kind: 'model-part', size: 1 })
    ),
    partLocator: async (target, model) =>
      model.includes('nomodel')
        ? err({ code: 'not-found', message: 'There is no model.' })
        : ok((uri: string) => access.locatePart(target, model, uri)),
  };
  const store: MediaStorePort = {
    ensureMediaDir: vi.fn(async () => ok(path.join(WORKSPACE, '.maestro', 'media'))),
    readGeneration: async () => null,
    generationForPath: async (_workspace, stored) => {
      const output = generation.outputs.find((entry) => entry.path === stored);
      return output ? { record: generation, index: output.index } : null;
    },
    readReview: async (_workspace, id) => structuredClone(reviews.get(id) ?? null),
    writeReview: vi.fn(async (_workspace, review: ReviewRecord) => {
      reviews.set(review.id, structuredClone(review));
      return ok(undefined);
    }),
    listReviews: async () => [...reviews.values()],
    writeViewSnapshot: vi.fn<MediaStorePort['writeViewSnapshot']>(
      async (_workspace, reviewId, itemId) => {
        snapshots += 1;
        return ok(`.maestro/media/views/${reviewId}/item-${itemId}-${snapshots}.png`);
      }
    ),
  };
  const present = vi.fn(
    async () => options.ack ?? { outcome: 'opened' as const, message: 'Opened the review.' }
  );
  const send = vi.fn<NoticePort['send']>(
    () =>
      new Promise((resolve) => {
        sends.push({ resolve });
      })
  );
  let nowMs = Date.parse('2026-12-18T10:00:00.000Z');
  /** A new service over the same files and ports: the app after a restart. */
  const makeService = () =>
    new ReviewService({
      access,
      store,
      hub: { present },
      notices: { send },
      emitChange: (change) => changes.push(change),
      now: () => new Date(nowMs),
      randomHex: () => (hex++).toString(16).padStart(6, '0'),
      ...(options.inspectModel ? { inspectModel: options.inspectModel } : {}),
    });
  const service = makeService();
  const advance = (ms: number) => {
    nowMs += ms;
  };
  return { service, makeService, advance, reviews, changes, sends, present, send, store, access };
}

async function presentTwo(service: ReviewService, parentReviewId?: string) {
  const result = await service.present(caller, {
    title: 'Logo options',
    items: [{ path: 'gen/g-1.png', label: 'A' }, { path: 'art/b.mp4' }],
    notes: 'Pick one.',
    ...(parentReviewId ? { parentReviewId } : {}),
  });
  if (!result.success) throw new Error(result.error.message);
  return result.data;
}

const feedback = {
  overall: 'A is close.',
  items: { '1': { verdict: 'up' as const, comment: 'Keep.' } },
};

describe('ReviewService.present', () => {
  it('stores the record, numbers items, fills generation details and asks the window', async () => {
    const { service, reviews, changes, present } = setup();
    const { review, ack } = await presentTwo(service);

    expect(review.id).toBe('r-20261218-000000');
    expect(review).toMatchObject({
      title: 'Logo options',
      notes: 'Pick one.',
      round: 1,
      status: 'pending',
      agentName: 'Claude',
      conversationId: 'c1',
      workspaceId: 'w1',
    });
    expect(review.items).toEqual([
      {
        id: '1',
        path: 'gen/g-1.png',
        kind: 'image',
        bytes: 10,
        label: 'A',
        generationId: 'g-20261218-3fa9c1',
        prompt: 'a fox logo',
        model: 'google/gemini',
        seed: 41,
      },
      { id: '2', path: 'art/b.mp4', kind: 'video', bytes: 10 },
    ]);
    expect(reviews.get(review.id)).toEqual(review);
    expect(changes).toEqual([{ workspaceId: 'w1', reviewId: review.id, change: 'presented' }]);
    expect(present).toHaveBeenCalledWith({
      conversationId: 'c1',
      review: {
        projectId: 'p1',
        workspaceId: 'w1',
        taskId: 't1',
        reviewId: review.id,
        title: 'Logo options',
      },
      round: 1,
      itemCount: 2,
    });
    expect(ack).toEqual({ outcome: 'opened', message: 'Opened the review.' });
  });

  it('links rounds: a child of round 1 is round 2 and shows the lineage', async () => {
    const { service } = setup();
    const first = await presentTwo(service);
    const second = await presentTwo(service, first.review.id);
    expect(second.review.round).toBe(2);
    expect(second.review.parentReviewId).toBe(first.review.id);

    const detail = await service.get(ref, second.review.id);
    expect(detail.success && detail.data.lineage.map((entry) => [entry.id, entry.round])).toEqual([
      [first.review.id, 1],
      [second.review.id, 2],
    ]);
  });

  it('refuses an unknown parent', async () => {
    const { service, reviews } = setup();
    const result = await service.present(caller, {
      title: 'T',
      items: [{ path: 'a.png' }],
      parentReviewId: 'r-20261218-ffffff',
    });
    expect(result.success).toBe(false);
    expect(!result.success && result.error.code).toBe('unknown-review');
    expect(reviews.size).toBe(0);
  });

  it('refuses the whole call for one bad path and stores nothing', async () => {
    const { service, reviews, present, changes } = setup();
    const result = await service.present(caller, {
      title: 'T',
      items: [{ path: 'a.png' }, { path: '../outside/b.png' }],
    });
    expect(result.success).toBe(false);
    expect(!result.success && result.error.code).toBe('outside-roots');
    expect(!result.success && result.error.message).toContain('Item 2 (../outside/b.png)');
    expect(reviews.size).toBe(0);
    expect(present).not.toHaveBeenCalled();
    expect(changes).toEqual([]);
  });
});

describe('ReviewService feedback flow', () => {
  it('gives submitted feedback to a waiting media_get_feedback call and sends no notice', async () => {
    const { service, send, reviews } = setup();
    const { review } = await presentTwo(service);
    const waiting = service.feedback(caller, review.id, 30_000);
    await new Promise((resolve) => setTimeout(resolve, 0));

    const submitted = await service.submit(ref, review.id, feedback);
    expect(submitted.success).toBe(true);
    const result = await waiting;
    expect(result.success && result.data.status).toBe('submitted');
    expect(result.success && result.data.feedback?.overall).toBe('A is close.');
    expect(reviews.get(review.id)?.delivery?.state).toBe('tool');
    expect(send).not.toHaveBeenCalled();
  });

  it('without a waiter sends one notice with the formatted feedback and records delivery', async () => {
    const { service, send, sends, reviews, changes } = setup();
    const { review } = await presentTwo(service);
    const submitted = await service.submit(ref, review.id, feedback);
    expect(submitted.success && submitted.data.review.delivery?.state).toBe('message-pending');
    expect(submitted.success && submitted.data.review.draft).toBeUndefined();

    expect(send).toHaveBeenCalledTimes(1);
    const stored = reviews.get(review.id);
    if (!stored) throw new Error('not stored');
    expect(send.mock.calls[0]?.[0]).toEqual({
      conversationId: 'c1',
      projectId: 'p1',
      taskId: 't1',
      kind: 'feedback',
      text: formatFeedbackNotice(stored, itemPaths(WORKSPACE, stored)),
    });

    sends[0]?.resolve({ delivered: true });
    await vi.waitFor(() => expect(reviews.get(review.id)?.delivery?.state).toBe('message'));
    expect(changes.map((change) => change.change)).toEqual(['presented', 'submitted', 'delivery']);
  });

  it('records an undelivered notice and sends again on redeliver', async () => {
    const { service, send, sends, reviews } = setup();
    const { review } = await presentTwo(service);
    await service.submit(ref, review.id, feedback);
    sends[0]?.resolve({ delivered: false, detail: 'No Maestro window delivered it.' });
    await vi.waitFor(() => expect(reviews.get(review.id)?.delivery?.state).toBe('undelivered'));
    expect(reviews.get(review.id)?.delivery?.detail).toBe('No Maestro window delivered it.');

    const again = await service.redeliver(ref, review.id);
    expect(again.success && again.data.review.delivery?.state).toBe('message-pending');
    expect(send).toHaveBeenCalledTimes(2);
    // A second redeliver while one is on its way does not type it twice.
    await service.redeliver(ref, review.id);
    expect(send).toHaveBeenCalledTimes(2);
    sends[1]?.resolve({ delivered: true });
    await vi.waitFor(() => expect(reviews.get(review.id)?.delivery?.state).toBe('message'));
  });

  it('treats a rejected send as undelivered', async () => {
    const { service, send, reviews } = setup();
    send.mockRejectedValueOnce(new Error('stream closed'));
    const { review } = await presentTwo(service);
    await service.submit(ref, review.id, feedback);
    await vi.waitFor(() => expect(reviews.get(review.id)?.delivery?.state).toBe('undelivered'));
    expect(reviews.get(review.id)?.delivery?.detail).toBe('stream closed');
  });

  it('refuses a second submit, unknown items and redelivering pending reviews', async () => {
    const { service } = setup();
    const { review } = await presentTwo(service);
    const unknownItem = await service.submit(ref, review.id, {
      overall: '',
      items: { '9': { verdict: 'up', comment: '' } },
    });
    expect(!unknownItem.success && unknownItem.error.code).toBe('invalid-request');
    const early = await service.redeliver(ref, review.id);
    expect(!early.success && early.error.code).toBe('invalid-request');

    await service.submit(ref, review.id, feedback);
    const twice = await service.submit(ref, review.id, feedback);
    expect(!twice.success && twice.error.code).toBe('already-submitted');
    const draft = await service.saveDraft(ref, review.id, feedback);
    expect(!draft.success && draft.error.code).toBe('already-submitted');
  });

  it('saves drafts and clears them on submit', async () => {
    const { service, reviews, changes } = setup();
    const { review } = await presentTwo(service);
    const saved = await service.saveDraft(ref, review.id, feedback);
    expect(saved).toEqual(ok({ saved: true }));
    expect(reviews.get(review.id)?.draft).toEqual(feedback);
    expect(changes.at(-1)?.change).toBe('draft');
    await service.submit(ref, review.id, feedback);
    expect(reviews.get(review.id)?.draft).toBeUndefined();
  });

  it('returns feedback at once when submitted, and times out to pending', async () => {
    const { service } = setup();
    const { review } = await presentTwo(service);
    const pending = await service.feedback(caller, review.id, 20);
    expect(pending.success && pending.data.status).toBe('pending');
    const now = await service.feedback(caller, review.id, 0);
    expect(now.success && now.data.status).toBe('pending');

    await service.submit(ref, review.id, feedback);
    const started = Date.now();
    const done = await service.feedback(caller, review.id, 30_000);
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(done.success && done.data.status).toBe('submitted');
  });
});

describe('ReviewService ownership and reads', () => {
  it('keeps a review to its workspace and refuses malformed ids', async () => {
    const { service } = setup();
    const { review } = await presentTwo(service);
    const other = await service.get({ projectId: 'p1', workspaceId: 'w2' }, review.id);
    expect(!other.success && other.error.code).toBe('unknown-review');
    const traversal = await service.get(ref, '../../secrets');
    expect(!traversal.success && traversal.error.code).toBe('unknown-review');
    const foreign = await service.feedback({ ...caller, workspaceId: 'w2' }, review.id, 0);
    expect(!foreign.success && foreign.error.code).toBe('unknown-review');
    const listed = await service.list({ projectId: 'p1', workspaceId: 'w2' });
    expect(listed).toEqual(ok([]));
  });

  it('lists summaries with verdict counts and reports missing files', async () => {
    const { service, reviews } = setup();
    const { review } = await presentTwo(service);
    await service.saveDraft(ref, review.id, {
      overall: '',
      items: { '1': { verdict: 'up', comment: '' }, '2': { verdict: 'down', comment: '' } },
    });
    const listed = await service.list(ref);
    expect(listed.success && listed.data).toEqual([
      {
        id: review.id,
        title: 'Logo options',
        round: 1,
        createdAt: '2026-12-18T10:00:00.000Z',
        status: 'pending',
        itemCount: 2,
        liked: 1,
        disliked: 1,
      },
    ]);

    const stored = reviews.get(review.id);
    if (!stored) throw new Error('not stored');
    reviews.set(review.id, {
      ...stored,
      items: stored.items.map((item) =>
        item.id === '2' ? { ...item, path: 'art/gone.mp4' } : item
      ),
    });
    const detail = await service.get(ref, review.id);
    expect(detail.success && detail.data.missing).toEqual(['2']);
  });
});

describe('ReviewService review fixes', () => {
  it('shows a pending message as undelivered after a restart, and redeliver sends it', async () => {
    const { service, makeService, send, reviews } = setup();
    const { review } = await presentTwo(service);
    await service.submit(ref, review.id, feedback);
    expect(reviews.get(review.id)?.delivery?.state).toBe('message-pending');

    const restarted = makeService();
    const detail = await restarted.get(ref, review.id);
    expect(detail.success && detail.data.review.delivery?.state).toBe('undelivered');
    expect(detail.success && detail.data.review.delivery?.detail).toContain('lost track');

    const again = await restarted.redeliver(ref, review.id);
    expect(again.success && again.data.review.delivery?.state).toBe('message-pending');
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('shows a pending message older than the hub wait as undelivered', async () => {
    const { service, advance, send } = setup();
    const { review } = await presentTwo(service);
    await service.submit(ref, review.id, feedback);
    const fresh = await service.get(ref, review.id);
    expect(fresh.success && fresh.data.review.delivery?.state).toBe('message-pending');
    await service.redeliver(ref, review.id);
    expect(send).toHaveBeenCalledTimes(1);

    advance(27 * 60_000);
    const stale = await service.get(ref, review.id);
    expect(stale.success && stale.data.review.delivery?.state).toBe('undelivered');
    await service.redeliver(ref, review.id);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('a feedback call registering as the developer submits gets it, with no message', async () => {
    const { service, send, reviews } = setup();
    const { review } = await presentTwo(service);
    const waiting = service.feedback(caller, review.id, 30_000);
    const submitted = service.submit(ref, review.id, feedback);
    const [result] = await Promise.all([waiting, submitted]);
    expect(result.success && result.data.status).toBe('submitted');
    expect(reviews.get(review.id)?.delivery?.state).toBe('tool');
    expect(send).not.toHaveBeenCalled();
  });

  it('a feedback call right after a submit returns the feedback at once', async () => {
    const { service } = setup();
    const { review } = await presentTwo(service);
    const submitted = service.submit(ref, review.id, feedback);
    const started = Date.now();
    const result = await service.feedback(caller, review.id, 30_000);
    await submitted;
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(result.success && result.data.status).toBe('submitted');
  });

  it('types feedback into the presenting session, not the conversation in the file', async () => {
    const { service, makeService, send, reviews } = setup();
    const { review } = await presentTwo(service);
    const stored = reviews.get(review.id);
    if (!stored) throw new Error('not stored');
    reviews.set(review.id, { ...stored, conversationId: 'someone-else', taskId: 'other-task' });

    await service.submit(ref, review.id, feedback);
    expect(send.mock.calls[0]?.[0]).toMatchObject({ conversationId: 'c1', taskId: 't1' });

    // After a restart only the stored scope is known; the messenger checks it against the roster.
    await makeService().redeliver(ref, review.id);
    expect(send.mock.calls[1]?.[0]).toMatchObject({
      conversationId: 'someone-else',
      taskId: 'other-task',
    });
  });
});

describe('ReviewService and 3D models', () => {
  const modelInfo = {
    format: 'glb' as const,
    triangles: 12,
    vertices: 24,
    meshes: 1,
    materials: 1,
    textures: 0,
    animations: [],
    variants: [],
    extensionsUsed: [],
  };
  const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
  const view = (n: number) => ({
    snapshot: `.maestro/media/views/r-20261218-000000/item-1-${n}.png`,
    position: [1.23456, 0.5, 3] as [number, number, number],
    target: [0, 0.5, 0] as [number, number, number],
    fovDeg: 35,
  });

  async function presentModel(service: ReviewService) {
    const result = await service.present(caller, {
      title: 'Chair',
      items: [{ path: 'models/chair.glb' }, { path: 'art/ref.png' }],
    });
    if (!result.success) throw new Error(result.error.message);
    return result.data.review;
  }

  it('presents a model with its size and model info, resolving parts beside it', async () => {
    const inspect = vi.fn<NonNullable<ReviewServiceDeps['inspectModel']>>(
      async (_located, part) => {
        const located = await part('chair.bin');
        return located.success ? ok({ modelInfo }) : located;
      }
    );
    const { service, access } = setup({ inspectModel: inspect });
    const review = await presentModel(service);
    expect(review.items[0]).toEqual({
      id: '1',
      path: 'models/chair.glb',
      kind: 'model',
      bytes: 10,
      modelInfo,
    });
    expect(review.items[1]).toMatchObject({ kind: 'image', bytes: 10 });
    expect(inspect).toHaveBeenCalledTimes(1);
    expect(access.locatePart).toHaveBeenCalledWith(ref, 'models/chair.glb', 'chair.bin');
  });

  it('refuses a model whose part locator cannot be made, before inspecting it', async () => {
    const inspect = vi.fn<NonNullable<ReviewServiceDeps['inspectModel']>>(async () => ok({}));
    const { service, reviews } = setup({ inspectModel: inspect });
    const result = await service.present(caller, {
      title: 'T',
      items: [{ path: 'models/nomodel.glb' }],
    });
    expect(!result.success && result.error.message).toBe(
      'Item 1 (models/nomodel.glb): There is no model. Nothing was presented.'
    );
    expect(inspect).not.toHaveBeenCalled();
    expect(reviews.size).toBe(0);
  });

  it('presents a model without model info when it was not inspected deeply', async () => {
    const { service } = setup({ inspectModel: async () => ok({}) });
    const review = await presentModel(service);
    expect(review.items[0]).toEqual({
      id: '1',
      path: 'models/chair.glb',
      kind: 'model',
      bytes: 10,
    });
  });

  it('refuses the whole call when a model fails inspection, and stores nothing', async () => {
    const { service, reviews, present } = setup({
      inspectModel: async () =>
        err({
          code: 'not-found',
          message: 'tex/gone.png, which this model refers to: There is no file at x.',
        }),
    });
    const result = await service.present(caller, {
      title: 'Chair',
      items: [{ path: 'art/ref.png' }, { path: 'models/chair.gltf' }],
    });
    expect(!result.success && result.error).toEqual({
      code: 'not-found',
      message:
        'Item 2 (models/chair.gltf): tex/gone.png, which this model refers to: There is no file at x. Nothing was presented.',
    });
    expect(reviews.size).toBe(0);
    expect(present).not.toHaveBeenCalled();
  });

  it('refuses a model part as a review item', async () => {
    const { service } = setup();
    const result = await service.present(caller, {
      title: 'T',
      items: [{ path: 'models/chair.bin' }],
    });
    expect(!result.success && result.error.code).toBe('not-media');
  });

  it('saves view snapshots of a pending review item', async () => {
    const { service, store } = setup({ inspectModel: async () => ok({}) });
    const review = await presentModel(service);
    const first = await service.saveViewSnapshot(ref, review.id, '1', PNG_BYTES);
    expect(first.success && first.data.snapshot).toBe(
      `.maestro/media/views/${review.id}/item-1-1.png`
    );
    expect(store.writeViewSnapshot).toHaveBeenCalledWith(WORKSPACE, review.id, '1', PNG_BYTES);
  });

  it('refuses snapshots that are not PNG, of unknown items, and of submitted reviews', async () => {
    const { service, store } = setup({ inspectModel: async () => ok({}) });
    const review = await presentModel(service);
    const notPng = await service.saveViewSnapshot(ref, review.id, '1', new Uint8Array(16));
    expect(!notPng.success && notPng.error.code).toBe('invalid-request');
    const unknownItem = await service.saveViewSnapshot(ref, review.id, '9', PNG_BYTES);
    expect(!unknownItem.success && unknownItem.error.code).toBe('invalid-request');
    const unknownReview = await service.saveViewSnapshot(ref, 'r-20261218-ffffff', '1', PNG_BYTES);
    expect(!unknownReview.success && unknownReview.error.code).toBe('unknown-review');
    await service.submit(ref, review.id, { overall: '', items: {} });
    const late = await service.saveViewSnapshot(ref, review.id, '1', PNG_BYTES);
    expect(!late.success && late.error.code).toBe('already-submitted');
    expect(store.writeViewSnapshot).not.toHaveBeenCalled();
  });

  it('carries pinned views through the draft, the submit, the notice and the paths', async () => {
    const { service, reviews, send } = setup({ inspectModel: async () => ok({}) });
    const review = await presentModel(service);
    const withViews = {
      overall: '',
      items: { '1': { verdict: 'down' as const, comment: 'Seam.', views: [view(1), view(2)] } },
    };
    expect((await service.saveDraft(ref, review.id, withViews)).success).toBe(true);
    expect(reviews.get(review.id)?.draft?.items['1']?.views).toEqual([view(1), view(2)]);

    const submitted = await service.submit(ref, review.id, withViews);
    expect(submitted.success && submitted.data.review.feedback?.items['1']?.views).toHaveLength(2);
    const stored = reviews.get(review.id);
    if (!stored) throw new Error('not stored');
    const text = send.mock.calls[0]?.[0].text ?? '';
    expect(text).toContain(
      `   View 1: ${view(1).snapshot}; camera (1.235, 0.5, 3) looking at (0, 0.5, 0), 35° fov (glTF, Y up); Blender (Z up): (1.235, -3, 0.5) looking at (0, 0, 0.5).`
    );
    expect(itemPaths(WORKSPACE, stored)[view(2).snapshot]).toBe(
      path.join(WORKSPACE, '.maestro', 'media', 'views', review.id, 'item-1-2.png')
    );
  });

  it('refuses a pinned view that names a file Maestro did not save for that item', async () => {
    const { service } = setup({ inspectModel: async () => ok({}) });
    const review = await presentModel(service);
    for (const snapshot of [
      '../../etc/passwd',
      `.maestro/media/views/${review.id}/item-2-1.png`,
      `.maestro/media/views/r-20261218-ffffff/item-1-1.png`,
      `.maestro/media/views/${review.id}/item-1-1.png/../../x.png`,
    ]) {
      const result = await service.saveDraft(ref, review.id, {
        overall: '',
        items: { '1': { verdict: null, comment: '', views: [{ ...view(1), snapshot }] } },
      });
      expect([snapshot, !result.success && result.error.code]).toEqual([
        snapshot,
        'invalid-request',
      ]);
    }
    const tooMany = await service.saveDraft(ref, review.id, {
      overall: '',
      items: {
        '1': { verdict: null, comment: '', views: [1, 2, 3, 4, 5, 6, 7].map((n) => view(n)) },
      },
    });
    expect(!tooMany.success && tooMany.error.code).toBe('invalid-request');
  });
});
