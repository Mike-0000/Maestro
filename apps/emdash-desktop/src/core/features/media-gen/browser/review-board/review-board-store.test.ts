import type { Result } from '@emdash/shared';
import type { UploadFileValue } from '@emdash/wire/rpc';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_MODEL_TOTAL_BYTES,
  type MediaError,
  type ReviewDetail,
  type ReviewFeedback,
  type ReviewItem,
  type ReviewRecord,
} from '../../api/types';
import type { CapturedView, ModelPosterRequest } from '../model-viewer/types';
import {
  DRAFT_SAVE_DELAY_MS,
  normalizePartUri,
  POSTER_AUTO_MAX_BYTES,
  ReviewBoardStore,
  type ReviewBoardClient,
} from './review-board-store';

const REF = { projectId: 'p1', workspaceId: 'ws1', reviewId: 'r2' };

function record(overrides: Partial<ReviewRecord> = {}): ReviewRecord {
  return {
    schemaVersion: 1,
    id: 'r2',
    title: 'Hero sprites',
    createdAt: '2026-12-18T10:00:00.000Z',
    conversationId: 'c1',
    taskId: 't1',
    projectId: 'p1',
    workspaceId: 'ws1',
    agentName: 'Claude',
    parentReviewId: 'r1',
    round: 2,
    items: [
      { id: 'a', path: '.maestro/media/a.png', kind: 'image', label: 'Idle' },
      { id: 'b', path: '.maestro/media/b.png', kind: 'image', label: 'Run' },
      { id: 'c', path: '.maestro/media/c.mp4', kind: 'video', label: 'Jump' },
    ],
    status: 'pending',
    ...overrides,
  };
}

function detail(overrides: Partial<ReviewRecord> = {}): ReviewDetail {
  return {
    review: record(overrides),
    lineage: [
      {
        id: 'r1',
        title: 'Hero sprites',
        round: 1,
        createdAt: '2026-12-18T09:00:00.000Z',
        status: 'submitted',
        itemCount: 2,
        liked: 1,
        disliked: 1,
      },
      {
        id: 'r2',
        title: 'Hero sprites',
        round: 2,
        createdAt: '2026-12-18T10:00:00.000Z',
        status: 'pending',
        itemCount: 3,
        parentReviewId: 'r1',
        liked: 0,
        disliked: 0,
      },
    ],
    missing: [],
  };
}

type ChangeListener = (event: {
  workspaceId: string;
  reviewId: string;
  change: 'presented' | 'draft' | 'submitted' | 'delivery';
}) => void;

type AssetDownload = {
  meta: { mimeType: string; size?: number };
  bytes(): Promise<Uint8Array>;
  cancel?(): void;
};

function fakeClient(initial: ReviewDetail = detail()) {
  let current = initial;
  let snapshots = 0;
  let listener: ChangeListener | undefined;
  const unsubscribe = vi.fn();
  const client = {
    getReview: vi.fn(async (input: { reviewId: string }) => {
      if (input.reviewId === 'r1') {
        const first = detail({
          id: 'r1',
          round: 1,
          status: 'submitted',
          items: current.review.items.slice(0, 2),
          feedback: {
            items: { a: { verdict: 'up', comment: 'Good' }, b: { verdict: 'down', comment: '' } },
            overall: 'Closer',
            submittedAt: '2026-12-18T09:30:00.000Z',
          },
        });
        return { success: true as const, data: first };
      }
      return { success: true as const, data: current };
    }),
    saveFeedbackDraft: vi.fn(async () => ({
      success: true as const,
      data: { saved: true as const },
    })),
    submitFeedback: vi.fn(async (input: { feedback: ReviewFeedback }) => {
      current = detail({
        status: 'submitted',
        feedback: { ...input.feedback, submittedAt: '2026-12-18T10:05:00.000Z' },
        delivery: { state: 'message', at: '2026-12-18T10:05:01.000Z' },
      });
      return { success: true as const, data: current };
    }),
    redeliverFeedback: vi.fn(async () => ({ success: true as const, data: current })),
    readAsset: vi.fn(async () => ({
      success: true as const,
      data: {
        meta: { mimeType: 'image/png' },
        bytes: async () => new Uint8Array([137, 80, 78, 71]),
      },
    })),
    readModelPart: vi.fn(
      async (): Promise<Result<AssetDownload, MediaError>> => ({
        success: true as const,
        data: {
          meta: { mimeType: 'application/octet-stream' },
          bytes: async () => new Uint8Array([1, 2, 3]),
        },
      })
    ),
    saveViewSnapshot: vi.fn(
      async (
        input: { itemId: string },
        _file: UploadFileValue
      ): Promise<Result<{ snapshot: string }, MediaError>> => {
        snapshots += 1;
        return {
          success: true as const,
          data: { snapshot: `.maestro/media/views/r2/item-${input.itemId}-${snapshots}.png` },
        };
      }
    ),
    reviewChanges: {
      subscribe: vi.fn(async (_key: undefined, options: { onEvent: ChangeListener }) => {
        listener = options.onEvent;
        return unsubscribe;
      }),
    },
  } satisfies ReviewBoardClient;
  return {
    client,
    unsubscribe,
    setCurrent: (next: ReviewDetail) => {
      current = next;
    },
    emit: (event: Parameters<ChangeListener>[0]) => listener?.(event),
  };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
  await vi.advanceTimersByTimeAsync(0);
}

describe('ReviewBoardStore', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function setup(initial?: ReviewDetail) {
    const fake = fakeClient(initial);
    let urlCount = 0;
    const revoke = vi.fn();
    const createObjectUrl = vi.fn((_blob: Blob) => `blob:${(urlCount += 1)}`);
    const renderModelPoster = vi.fn(
      async (_request: ModelPosterRequest) => new Blob([new Uint8Array([137, 80, 78, 71])])
    );
    const store = new ReviewBoardStore(REF, {
      getClient: async () => fake.client,
      createObjectUrl,
      revokeObjectUrl: revoke,
      renderModelPoster,
    });
    return { store, fake, revoke, createObjectUrl, renderModelPoster };
  }

  it('loads the review and its saved draft', async () => {
    const { store } = setup(
      detail({ draft: { items: { a: { verdict: 'up', comment: 'nice' } }, overall: '' } })
    );
    store.start();
    await settle();
    expect(store.load).toEqual({ status: 'ready' });
    expect(store.itemFeedback('a')).toEqual({ verdict: 'up', comment: 'nice' });
    expect(store.counts).toEqual({ liked: 1, disliked: 0, unrated: 2 });
    expect(store.status).toEqual({ kind: 'waiting' });
  });

  it('toggles a verdict, switches it and clears it when chosen again', async () => {
    const { store } = setup();
    store.start();
    await settle();

    expect(store.canSend).toBe(false);
    store.setVerdict('a', 'up');
    expect(store.itemFeedback('a').verdict).toBe('up');
    expect(store.canSend).toBe(true);

    store.setVerdict('a', 'down');
    expect(store.itemFeedback('a').verdict).toBe('down');
    expect(store.counts).toEqual({ liked: 0, disliked: 1, unrated: 2 });

    store.setVerdict('a', 'down');
    expect(store.itemFeedback('a').verdict).toBeNull();
    expect(store.counts).toEqual({ liked: 0, disliked: 0, unrated: 3 });
    expect(store.canSend).toBe(false);
  });

  it('counts likes and dislikes across items', async () => {
    const { store } = setup();
    store.start();
    await settle();
    store.setVerdict('a', 'up');
    store.setVerdict('b', 'up');
    store.setVerdict('c', 'down');
    expect(store.counts).toEqual({ liked: 2, disliked: 1, unrated: 0 });
  });

  it('enables sending on a comment alone', async () => {
    const { store } = setup();
    store.start();
    await settle();
    store.setOverall('   ');
    expect(store.canSend).toBe(false);
    store.setComment('b', 'Arms too long');
    expect(store.canSend).toBe(true);
  });

  it('saves the draft once, a moment after the last of several changes', async () => {
    const { store, fake } = setup();
    store.start();
    await settle();

    store.setVerdict('a', 'up');
    await vi.advanceTimersByTimeAsync(DRAFT_SAVE_DELAY_MS - 100);
    store.setComment('a', 'Keep');
    await vi.advanceTimersByTimeAsync(DRAFT_SAVE_DELAY_MS - 100);
    store.setOverall('Mostly there');
    expect(fake.client.saveFeedbackDraft).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(DRAFT_SAVE_DELAY_MS);
    expect(fake.client.saveFeedbackDraft).toHaveBeenCalledTimes(1);
    expect(fake.client.saveFeedbackDraft).toHaveBeenCalledWith({
      ...REF,
      feedback: { items: { a: { verdict: 'up', comment: 'Keep' } }, overall: 'Mostly there' },
    });
  });

  it('saves a pending draft when it is disposed', async () => {
    const { store, fake } = setup();
    store.start();
    await settle();
    store.setComment('c', 'Too fast');
    store.dispose();
    await settle();
    expect(fake.client.saveFeedbackDraft).toHaveBeenCalledTimes(1);
    expect(fake.unsubscribe).toHaveBeenCalled();
  });

  it('submits the feedback and turns read-only', async () => {
    const { store, fake } = setup();
    store.start();
    await settle();
    store.setVerdict('a', 'up');
    store.setOverall('Ship the first');

    const sent = await store.submit();
    expect(sent).toBe(true);
    expect(fake.client.submitFeedback).toHaveBeenCalledWith({
      ...REF,
      feedback: { items: { a: { verdict: 'up', comment: '' } }, overall: 'Ship the first' },
    });
    expect(store.readOnly).toBe(true);
    expect(store.canSend).toBe(false);
    expect(store.status.kind).toBe('sent');

    // Edits after sending are ignored, and the pending save never fires.
    store.setVerdict('b', 'down');
    expect(store.itemFeedback('b').verdict).toBeNull();
    await vi.advanceTimersByTimeAsync(DRAFT_SAVE_DELAY_MS * 2);
    expect(fake.client.saveFeedbackDraft).not.toHaveBeenCalled();
  });

  it('keeps the board editable and says why when sending fails', async () => {
    const { store, fake } = setup();
    fake.client.submitFeedback.mockResolvedValueOnce({
      success: false as const,
      error: { code: 'unknown-review', message: 'The review is gone.' },
    } as never);
    store.start();
    await settle();
    store.setVerdict('a', 'up');
    expect(await store.submit()).toBe(false);
    expect(store.actionError).toBe('The review is gone.');
    expect(store.readOnly).toBe(false);
  });

  it('reloads on a change event for its review only', async () => {
    const { store, fake } = setup();
    store.start();
    await settle();
    expect(fake.client.getReview).toHaveBeenCalledTimes(1);

    fake.emit({ workspaceId: 'ws1', reviewId: 'other', change: 'presented' });
    fake.emit({ workspaceId: 'ws2', reviewId: 'r2', change: 'submitted' });
    await settle();
    expect(fake.client.getReview).toHaveBeenCalledTimes(1);

    fake.setCurrent(
      detail({
        status: 'submitted',
        feedback: {
          items: {},
          overall: 'From another window',
          submittedAt: '2026-12-18T11:00:00Z',
        },
        delivery: { state: 'undelivered', at: '2026-12-18T11:00:01Z', detail: 'Agent closed' },
      })
    );
    fake.emit({ workspaceId: 'ws1', reviewId: 'r2', change: 'submitted' });
    await settle();
    expect(fake.client.getReview).toHaveBeenCalledTimes(2);
    expect(store.readOnly).toBe(true);
    expect(store.shownFeedback.overall).toBe('From another window');
    expect(store.status).toEqual({ kind: 'undelivered', detail: 'Agent closed' });
  });

  it('keeps unsaved typing when a reload arrives', async () => {
    const { store, fake } = setup();
    store.start();
    await settle();
    store.setComment('a', 'typing');
    fake.emit({ workspaceId: 'ws1', reviewId: 'r2', change: 'draft' });
    await settle();
    expect(store.itemFeedback('a').comment).toBe('typing');
  });

  it('shows an earlier round read-only and returns to the current one', async () => {
    const { store } = setup();
    store.start();
    await settle();
    store.viewRound('r1');
    expect(store.readOnly).toBe(true);
    await settle();
    expect(store.shown?.review.id).toBe('r1');
    expect(store.counts).toEqual({ liked: 1, disliked: 1, unrated: 0 });
    expect(store.itemFeedback('a')).toEqual({ verdict: 'up', comment: 'Good' });

    store.backToCurrent();
    expect(store.shown?.review.id).toBe('r2');
    expect(store.readOnly).toBe(false);
  });

  it('reads a media file once into an object URL and frees it on dispose', async () => {
    const { store, fake, revoke } = setup();
    store.start();
    await settle();
    store.loadAsset('.maestro/media/a.png');
    store.loadAsset('.maestro/media/a.png');
    await settle();
    expect(fake.client.readAsset).toHaveBeenCalledTimes(1);
    expect(store.asset('.maestro/media/a.png')).toEqual({
      status: 'ready',
      url: 'blob:1',
      mimeType: 'image/png',
    });
    store.dispose();
    expect(revoke).toHaveBeenCalledWith('blob:1');
  });

  it('revokes the earlier object URL when a file is read again', async () => {
    const { store, revoke } = setup();
    store.start();
    await settle();
    store.loadAsset('.maestro/media/a.png');
    await settle();
    expect(store.asset('.maestro/media/a.png')).toMatchObject({ url: 'blob:1' });

    store.reloadAsset('.maestro/media/a.png');
    expect(revoke).toHaveBeenCalledWith('blob:1');
    await settle();
    expect(store.asset('.maestro/media/a.png')).toMatchObject({ url: 'blob:2' });
    expect(revoke).toHaveBeenCalledTimes(1);

    // Dispose frees only what is still held.
    store.dispose();
    expect(revoke).toHaveBeenCalledTimes(2);
    expect(revoke).toHaveBeenLastCalledWith('blob:2');
  });

  it('retries a failed read once before showing the error', async () => {
    const { store, fake } = setup();
    fake.client.readAsset.mockResolvedValue({
      success: false as const,
      error: { code: 'unreadable', message: 'The file could not be read.' },
    } as never);
    store.start();
    await settle();
    store.loadAsset('.maestro/media/b.png');
    await settle();
    expect(fake.client.readAsset).toHaveBeenCalledTimes(2);
    expect(store.asset('.maestro/media/b.png')).toEqual({
      status: 'error',
      message: 'The file could not be read.',
    });
  });

  describe('3D models', () => {
    const SHIP: ReviewItem = {
      id: 'm',
      path: '.maestro/media/ship.gltf',
      kind: 'model',
      label: 'Ship',
      bytes: 2048,
    };
    const HUGE: ReviewItem = {
      id: 'h',
      path: '.maestro/media/city.glb',
      kind: 'model',
      label: 'City',
      bytes: POSTER_AUTO_MAX_BYTES + 1,
    };
    const withModels = (overrides: Partial<ReviewRecord> = {}) =>
      detail({ items: [...record().items, SHIP, HUGE], ...overrides });
    const capture = (x: number): CapturedView => ({
      png: new Blob([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], { type: 'image/png' }),
      camera: { position: [x, 2, 3], target: [0, 0.5, 0], fovDeg: 35 },
    });

    it('builds one model source per file read, resolving parts beside the model', async () => {
      const { store } = setup(withModels());
      store.start();
      await settle();
      expect(store.modelSource(SHIP)).toBeNull();
      store.loadAsset(SHIP.path);
      await settle();
      const source = store.modelSource(SHIP);
      expect(source).toMatchObject({ url: 'blob:1', format: 'gltf', name: 'ship.gltf', bytes: 4 });
      expect(store.modelSource(SHIP)).toBe(source);
      await expect(source?.resolvePart('buf.bin')).resolves.toBe('blob:2');
    });

    it('reads a model part once for concurrent callers, caches it and frees it on dispose', async () => {
      const { store, fake, revoke, createObjectUrl } = setup(withModels());
      store.start();
      await settle();
      const [first, second] = await Promise.all([
        store.modelPartUrl(SHIP.path, 'tex/a%20b.png'),
        store.modelPartUrl(SHIP.path, 'tex/a%20b.png'),
      ]);
      expect(first).toBe('blob:1');
      expect(second).toBe('blob:1');
      expect(await store.modelPartUrl(SHIP.path, 'tex/a%20b.png')).toBe('blob:1');
      expect(fake.client.readModelPart).toHaveBeenCalledTimes(1);
      expect(fake.client.readModelPart).toHaveBeenCalledWith({
        projectId: 'p1',
        workspaceId: 'ws1',
        model: SHIP.path,
        uri: 'tex/a%20b.png',
      });
      // The extension names the type when the main process says octet-stream.
      expect(createObjectUrl.mock.calls[0]?.[0].type).toBe('image/png');

      // Another model's file of the same name is its own read.
      expect(await store.modelPartUrl('.maestro/media/other.gltf', 'tex/a%20b.png')).toBe('blob:2');
      store.dispose();
      expect(revoke).toHaveBeenCalledWith('blob:1');
      expect(revoke).toHaveBeenCalledWith('blob:2');
    });

    it('rejects a part with the main process sentence and reads it again next time', async () => {
      const { store, fake } = setup(withModels());
      fake.client.readModelPart.mockResolvedValueOnce({
        success: false,
        error: { code: 'outside-roots', message: '../x.bin is outside the workspace.' },
      });
      store.start();
      await settle();
      await expect(store.modelPartUrl(SHIP.path, '../x.bin')).rejects.toThrow(
        '../x.bin is outside the workspace.'
      );
      await expect(store.modelPartUrl(SHIP.path, '../x.bin')).resolves.toBe('blob:1');
      expect(fake.client.readModelPart).toHaveBeenCalledTimes(2);
    });

    it('normalizes part URIs the way the main process resolves them', () => {
      expect(normalizePartUri('a.bin')).toBe('a.bin');
      expect(normalizePartUri('./a.bin')).toBe('a.bin');
      expect(normalizePartUri('a%2Ebin')).toBe('a.bin');
      expect(normalizePartUri('x/../a.bin')).toBe('a.bin');
      expect(normalizePartUri('tex//b%20c.png')).toBe('tex/b c.png');
      expect(normalizePartUri('../a.bin')).toBe('../a.bin');
      expect(normalizePartUri('x/../../a.bin')).toBe('../a.bin');
      // A backslash is a separator only on Windows, so it is not folded into one.
      expect(normalizePartUri('tex\\a.png')).not.toBe(normalizePartUri('tex/a.png'));
      expect(normalizePartUri('%E0%A4%A')).toBe('%E0%A4%A');
    });

    it('reads spellings of one part once', async () => {
      const { store, fake } = setup(withModels());
      store.start();
      await settle();
      const urls = await Promise.all(
        ['a.bin', './a.bin', 'a%2Ebin', 'x/../a.bin'].map((uri) =>
          store.modelPartUrl(SHIP.path, uri)
        )
      );
      expect(new Set(urls)).toEqual(new Set(['blob:1']));
      expect(fake.client.readModelPart).toHaveBeenCalledTimes(1);
      // What reaches the main process is the URI as written; it does its own resolving.
      expect(fake.client.readModelPart).toHaveBeenCalledWith(
        expect.objectContaining({ uri: 'a.bin' })
      );
    });

    it('checks a part against the model total before reading its bytes', async () => {
      const { store, fake } = setup(withModels());
      let finishFirst: (bytes: Uint8Array) => void = () => undefined;
      const bytes = vi.fn(
        () =>
          new Promise<Uint8Array>((resolve) => {
            finishFirst = resolve;
          })
      );
      const cancel = vi.fn();
      const half = Math.floor(MAX_MODEL_TOTAL_BYTES / 2) + 1;
      fake.client.readModelPart.mockImplementation(async () => ({
        success: true as const,
        data: { meta: { mimeType: 'application/octet-stream', size: half }, bytes, cancel },
      }));
      store.start();
      await settle();
      // The first half-gigabyte part is still reading: its announced size is already counted.
      const first = store.modelPartUrl(SHIP.path, 'one.bin');
      await settle();
      expect(bytes).toHaveBeenCalledTimes(1);
      await expect(store.modelPartUrl(SHIP.path, 'two.bin')).rejects.toThrow(
        /larger than 1\.0 GB/u
      );
      expect(bytes).toHaveBeenCalledTimes(1);
      expect(cancel).toHaveBeenCalledTimes(1);
      finishFirst(new Uint8Array(4));
      await expect(first).resolves.toBe('blob:1');

      // A part announced above the whole budget is refused outright, unread.
      fake.client.readModelPart.mockImplementationOnce(async () => ({
        success: true as const,
        data: {
          meta: { mimeType: 'application/octet-stream', size: MAX_MODEL_TOTAL_BYTES + 1 },
          bytes,
          cancel,
        },
      }));
      await expect(store.modelPartUrl(HUGE.path, 'big.bin')).rejects.toThrow(/1\.0 GB/u);
      expect(bytes).toHaveBeenCalledTimes(1);
    });

    it('frees a model part once nothing holds the model, and reads it again later', async () => {
      const { store, fake, revoke } = setup(withModels());
      store.start();
      await settle();
      const lightbox = store.holdModel(SHIP.path);
      const poster = store.holdModel(SHIP.path);
      expect(await store.modelPartUrl(SHIP.path, 'a.bin')).toBe('blob:1');
      poster();
      poster();
      expect(revoke).not.toHaveBeenCalled();
      lightbox();
      expect(revoke).toHaveBeenCalledWith('blob:1');
      expect(await store.modelPartUrl(SHIP.path, 'a.bin')).toBe('blob:2');
      expect(fake.client.readModelPart).toHaveBeenCalledTimes(2);
    });

    it("drops a poster's parts when it is drawn, unless the lightbox shows the model", async () => {
      const { store, revoke, renderModelPoster } = setup(withModels());
      renderModelPoster.mockImplementation(async ({ source }) => {
        await source.resolvePart('a.bin');
        return new Blob([new Uint8Array([137, 80, 78, 71])]);
      });
      store.start();
      await settle();
      store.loadPoster(SHIP);
      await settle();
      // blob:1 the model, blob:2 its part, blob:3 the poster.
      expect(store.poster(SHIP.path)).toEqual({ status: 'ready', url: 'blob:3' });
      expect(revoke).toHaveBeenCalledWith('blob:2');

      const other: ReviewItem = { ...SHIP, id: 'o', path: '.maestro/media/other.gltf' };
      const lightbox = store.holdModel(other.path);
      store.loadPoster(other);
      await settle();
      expect(store.poster(other.path)).toMatchObject({ status: 'ready' });
      expect(revoke).toHaveBeenCalledTimes(1);
      lightbox();
      expect(revoke).toHaveBeenCalledTimes(2);
    });

    it('gates the poster on the model with its parts when that size is known', async () => {
      const { store, fake } = setup(withModels());
      store.start();
      await settle();
      const heavy: ReviewItem = {
        ...SHIP,
        id: 'p',
        path: '.maestro/media/heavy.gltf',
        bytes: 1024,
        modelInfo: {
          format: 'gltf',
          triangles: 12,
          vertices: 24,
          meshes: 1,
          materials: 1,
          textures: 1,
          animations: [],
          variants: [],
          extensionsUsed: [],
          totalBytes: POSTER_AUTO_MAX_BYTES + 1,
        },
      };
      store.loadPoster(heavy);
      await settle();
      expect(store.poster(heavy.path)).toEqual({ status: 'skipped' });
      expect(fake.client.readAsset).not.toHaveBeenCalled();
    });

    it('draws a poster from the model file and frees it on dispose', async () => {
      const { store, renderModelPoster, revoke } = setup(withModels());
      store.start();
      await settle();
      store.loadPoster(SHIP);
      expect(store.poster(SHIP.path)).toEqual({ status: 'rendering' });
      await settle();
      expect(renderModelPoster).toHaveBeenCalledTimes(1);
      expect(renderModelPoster.mock.calls[0]?.[0]).toMatchObject({
        width: 960,
        height: 720,
        source: { url: 'blob:1', format: 'gltf' },
      });
      expect(store.poster(SHIP.path)).toEqual({ status: 'ready', url: 'blob:2' });

      store.loadPoster(SHIP);
      await settle();
      expect(renderModelPoster).toHaveBeenCalledTimes(1);
      store.dispose();
      expect(revoke).toHaveBeenCalledWith('blob:2');
      expect(store.poster(SHIP.path)).toBeUndefined();
    });

    it('skips the poster of a large model until asked, without reading the file', async () => {
      const { store, fake, renderModelPoster } = setup(withModels());
      store.start();
      await settle();
      store.loadPoster(HUGE);
      await settle();
      expect(store.poster(HUGE.path)).toEqual({ status: 'skipped' });
      expect(fake.client.readAsset).not.toHaveBeenCalled();
      expect(renderModelPoster).not.toHaveBeenCalled();

      store.loadPoster(HUGE, { force: true });
      await settle();
      expect(fake.client.readAsset).toHaveBeenCalledTimes(1);
      expect(store.poster(HUGE.path)).toMatchObject({ status: 'ready' });
    });

    it('shows why a poster failed and draws it again when asked', async () => {
      const { store, renderModelPoster } = setup(withModels());
      renderModelPoster.mockRejectedValueOnce(new Error('Rendering the preview took too long.'));
      store.start();
      await settle();
      store.loadPoster(SHIP);
      await settle();
      expect(store.poster(SHIP.path)).toEqual({
        status: 'error',
        message: 'Rendering the preview took too long.',
      });
      store.loadPoster(SHIP);
      await settle();
      expect(renderModelPoster).toHaveBeenCalledTimes(1);
      store.loadPoster(SHIP, { force: true });
      await settle();
      expect(store.poster(SHIP.path)).toMatchObject({ status: 'ready' });
    });

    it('pins views into the draft, saves it, and removes them', async () => {
      const { store, fake } = setup(withModels());
      store.start();
      await settle();
      expect(await store.pinView('m', capture(1))).toBeNull();
      expect(fake.client.saveViewSnapshot).toHaveBeenCalledWith(
        { ...REF, itemId: 'm' },
        expect.objectContaining({ name: 'view.png', mimeType: 'image/png', size: 8 })
      );
      expect(store.canSend).toBe(true);
      expect(await store.pinView('m', capture(2))).toBeNull();
      expect(store.itemViews('m')).toEqual([
        {
          snapshot: '.maestro/media/views/r2/item-m-1.png',
          position: [1, 2, 3],
          target: [0, 0.5, 0],
          fovDeg: 35,
        },
        {
          snapshot: '.maestro/media/views/r2/item-m-2.png',
          position: [2, 2, 3],
          target: [0, 0.5, 0],
          fovDeg: 35,
        },
      ]);

      // A verdict keeps the views.
      store.setVerdict('m', 'up');
      await vi.advanceTimersByTimeAsync(DRAFT_SAVE_DELAY_MS);
      expect(fake.client.saveFeedbackDraft).toHaveBeenCalledTimes(1);
      const saved = fake.client.saveFeedbackDraft.mock.calls[0] as unknown as [
        { feedback: ReviewFeedback },
      ];
      expect(saved[0].feedback.items.m?.views?.map((view) => view.position[0])).toEqual([1, 2]);
      expect(saved[0].feedback.items.m?.verdict).toBe('up');

      store.removeView('m', 0);
      expect(store.itemViews('m').map((view) => view.position[0])).toEqual([2]);
      store.setVerdict('m', 'up');
      store.removeView('m', 0);
      // Nothing left: the entry goes, as it does for a cleared verdict.
      expect(store.draft.items.m).toBeUndefined();
      expect(store.canSend).toBe(false);
    });

    it('refuses a view past the limit, on a sent review, and says why an upload failed', async () => {
      const views = Array.from({ length: 6 }, (_, index) => ({
        snapshot: `.maestro/media/views/r2/item-m-${index + 1}.png`,
        position: [index, 0, 0] as [number, number, number],
        target: [0, 0, 0] as [number, number, number],
        fovDeg: 35,
      }));
      const { store, fake } = setup(
        withModels({ draft: { items: { m: { verdict: null, comment: '', views } }, overall: '' } })
      );
      store.start();
      await settle();
      expect(store.itemViews('m')).toHaveLength(6);
      expect(await store.pinView('m', capture(1))).toMatch(/up to 6 pinned views/u);
      expect(fake.client.saveViewSnapshot).not.toHaveBeenCalled();

      store.removeView('m', 5);
      fake.client.saveViewSnapshot.mockResolvedValueOnce({
        success: false,
        error: { code: 'write-failed', message: 'The snapshot could not be written.' },
      });
      expect(await store.pinView('m', capture(1))).toBe('The snapshot could not be written.');
      expect(store.itemViews('m')).toHaveLength(5);

      expect(await store.submit()).toBe(true);
      expect(await store.pinView('m', capture(1))).toMatch(/can no longer be changed/u);
    });

    it('keeps pinned views through a draft reload and sends them with the feedback', async () => {
      const view = {
        snapshot: '.maestro/media/views/r2/item-m-1.png',
        position: [1, 2, 3] as [number, number, number],
        target: [0, 0, 0] as [number, number, number],
        fovDeg: 35,
      };
      const { store, fake } = setup(
        withModels({
          draft: { items: { m: { verdict: null, comment: 'Hull', views: [view] } }, overall: '' },
        })
      );
      store.start();
      await settle();
      expect(store.itemViews('m')).toEqual([view]);
      store.setComment('a', 'Fine');
      expect(await store.submit()).toBe(true);
      expect(fake.client.submitFeedback).toHaveBeenCalledWith({
        ...REF,
        feedback: {
          items: {
            m: { verdict: null, comment: 'Hull', views: [view] },
            a: { verdict: null, comment: 'Fine' },
          },
          overall: '',
        },
      });
      // What was sent shows read-only, views included.
      expect(store.itemViews('m')).toEqual([view]);
    });
  });
});
