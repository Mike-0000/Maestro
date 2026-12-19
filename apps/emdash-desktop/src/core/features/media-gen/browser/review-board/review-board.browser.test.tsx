import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { defineCommand } from '@core/primitives/commands/api';
import { defineViewScope } from '@core/primitives/view-scopes/api';
import { scopes } from '@core/primitives/view-scopes/browser';
import type { ReviewDetail, ReviewFeedback, ReviewItem, ReviewRecord } from '../../api/types';
import type { ModelViewerProps } from '../model-viewer/types';
import { ReviewBoard } from './review-board';
import '@emdash/ui/style.css';

// A 1x1 transparent PNG.
const PNG_BYTES = Uint8Array.from(
  atob(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='
  ),
  (char) => char.charCodeAt(0)
);

const REF = { projectId: 'p1', workspaceId: 'ws1', reviewId: 'r1' };

const BEHIND_COMMAND = defineCommand({
  id: 'test.behindLightbox',
  title: 'Behind the lightbox',
  category: 'Test',
});
const BEHIND_SCOPE = defineViewScope({
  id: 'test.behind',
  params: z.object({}),
  commands: [BEHIND_COMMAND] as const,
  activation: 'logical',
});

function review(overrides: Partial<ReviewRecord> = {}): ReviewRecord {
  return {
    schemaVersion: 1,
    id: 'r1',
    title: 'Hero sprites',
    notes: 'Three takes on the idle pose.',
    createdAt: '2026-12-18T10:00:00.000Z',
    conversationId: 'c1',
    taskId: 't1',
    projectId: 'p1',
    workspaceId: 'ws1',
    agentName: 'Claude',
    round: 1,
    items: [
      { id: 'a', path: '.maestro/media/idle.png', kind: 'image', label: 'Idle' },
      { id: 'b', path: '.maestro/media/run.png', kind: 'image', label: 'Run', caption: 'Faster' },
      { id: 'c', path: '.maestro/media/jump.mp4', kind: 'video', label: 'Jump' },
    ],
    status: 'pending',
    ...overrides,
  };
}

function detail(overrides: Partial<ReviewRecord> = {}): ReviewDetail {
  return { review: review(overrides), lineage: [], missing: [] };
}

const mocks = vi.hoisted(() => ({
  current: null as ReviewDetail | null,
  getReview: vi.fn(),
  saveFeedbackDraft: vi.fn(),
  submitFeedback: vi.fn(),
  redeliverFeedback: vi.fn(),
  readAsset: vi.fn(),
  readModelPart: vi.fn(),
  saveViewSnapshot: vi.fn(),
  subscribe: vi.fn(),
  renderModelPoster: vi.fn(),
  frame: vi.fn(),
  /** Set when the board first imports the lazy 3D modules. */
  viewerImported: false,
  posterImported: false,
}));

vi.mock('../../api/browser/client', () => ({
  getMediaGenClient: async () => ({
    getReview: mocks.getReview,
    saveFeedbackDraft: mocks.saveFeedbackDraft,
    submitFeedback: mocks.submitFeedback,
    redeliverFeedback: mocks.redeliverFeedback,
    readAsset: mocks.readAsset,
    readModelPart: mocks.readModelPart,
    saveViewSnapshot: mocks.saveViewSnapshot,
    reviewChanges: { subscribe: mocks.subscribe },
  }),
}));

// The real viewer and poster renderer need WebGL and three.js; the board only needs their seams.
vi.mock('../model-viewer/poster', () => {
  mocks.posterImported = true;
  return { renderModelPoster: mocks.renderModelPoster };
});

vi.mock('../model-viewer/model-viewer', async () => {
  const { useImperativeHandle } = await import('react');
  mocks.viewerImported = true;
  function StubViewer({ source, label, ref }: ModelViewerProps) {
    useImperativeHandle(ref, () => ({
      captureView: async () => ({
        png: new Blob([PNG_BYTES], { type: 'image/png' }),
        camera: { position: [1, 2, 3], target: [0, 0.5, 0], fovDeg: 35 },
      }),
      frame: mocks.frame,
      resetView: () => undefined,
    }));
    return <div data-testid="stub-viewer" data-url={source.url} aria-label={label} />;
  }
  return { default: StubViewer };
});

beforeAll(() => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

function button(label: string, scope: ParentNode = document): HTMLButtonElement {
  const found = scope.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
  if (!found) throw new Error(`No button labelled ${label}`);
  return found;
}

function buttonByText(text: string, scope: ParentNode = document): HTMLButtonElement | undefined {
  return [...scope.querySelectorAll<HTMLButtonElement>('button')].find(
    (candidate) => candidate.textContent?.trim() === text
  );
}

function dialog(): HTMLElement | null {
  return document.querySelector<HTMLElement>('[role="dialog"]');
}

/** A short WebM the browser can decode, recorded from a canvas. */
async function recordClip(): Promise<Uint8Array> {
  const canvas = document.createElement('canvas');
  canvas.width = 64;
  canvas.height = 48;
  const context = canvas.getContext('2d')!;
  const recorder = new MediaRecorder(canvas.captureStream(30), { mimeType: 'video/webm' });
  const chunks: Blob[] = [];
  recorder.ondataavailable = (event) => chunks.push(event.data);
  const stopped = new Promise((resolve) => (recorder.onstop = resolve));
  recorder.start();
  const start = performance.now();
  await new Promise<void>((resolve) => {
    const draw = () => {
      context.fillStyle = `hsl(${(performance.now() - start) / 2} 50% 50%)`;
      context.fillRect(0, 0, 64, 48);
      if (performance.now() - start < 300) requestAnimationFrame(draw);
      else resolve();
    };
    draw();
  });
  recorder.stop();
  await stopped;
  return new Uint8Array(await new Blob(chunks, { type: 'video/webm' }).arrayBuffer());
}

function press(target: Element, key: string) {
  target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
}

describe('ReviewBoard', () => {
  let host: HTMLDivElement;
  let root: Root;

  const mount = async () => {
    await act(async () => {
      root.render(<ReviewBoard reviewRef={REF} />);
    });
    await vi.waitFor(() =>
      expect(host.querySelectorAll('[data-review-item]').length).toBeGreaterThan(0)
    );
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.current = detail();
    mocks.getReview.mockImplementation(async () => ({ success: true, data: mocks.current }));
    mocks.saveFeedbackDraft.mockResolvedValue({ success: true, data: { saved: true } });
    mocks.submitFeedback.mockImplementation(async (input: { feedback: ReviewFeedback }) => {
      mocks.current = detail({
        status: 'submitted',
        feedback: { ...input.feedback, submittedAt: '2026-12-18T10:05:00.000Z' },
        delivery: { state: 'message', at: '2026-12-18T10:05:01.000Z' },
      });
      return { success: true, data: mocks.current };
    });
    mocks.readAsset.mockImplementation(async (input: { path: string }) => {
      const video = input.path.endsWith('.mp4');
      return {
        success: true,
        data: {
          meta: { name: input.path, mimeType: video ? 'video/mp4' : 'image/png' },
          bytes: async () => (video ? new Uint8Array([0, 0, 0, 24]) : PNG_BYTES),
        },
      };
    });
    mocks.subscribe.mockResolvedValue(() => undefined);
    mocks.renderModelPoster.mockImplementation(
      async () => new Blob([PNG_BYTES], { type: 'image/png' })
    );
    let snapshots = 0;
    mocks.saveViewSnapshot.mockImplementation(async (input: { itemId: string }) => {
      snapshots += 1;
      return {
        success: true,
        data: { snapshot: `.maestro/media/views/r1/item-${input.itemId}-${snapshots}.png` },
      };
    });
    host = document.createElement('div');
    host.style.height = '800px';
    host.style.width = '1000px';
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
  });

  it('renders a tile per item with its media read through the client', async () => {
    await mount();
    expect(host.querySelectorAll('[data-review-item]').length).toBe(3);
    expect(host.querySelector('h2')?.textContent).toBe('Hero sprites');
    expect(host.textContent).toContain('Three takes on the idle pose.');
    await vi.waitFor(() => expect(host.querySelectorAll('img[src^="blob:"]').length).toBe(2));
    await vi.waitFor(() => expect(host.querySelector('video[src^="blob:"]')).not.toBeNull());
    expect(mocks.readAsset).toHaveBeenCalledWith({
      projectId: 'p1',
      workspaceId: 'ws1',
      path: '.maestro/media/idle.png',
    });
    // The video carries its own controls.
    expect(button('Play', host)).toBeTruthy();
    expect(button('Next frame', host)).toBeTruthy();
    expect(button('Loop', host).getAttribute('aria-pressed')).toBe('true');
  });

  it('presses a verdict and enables sending', async () => {
    await mount();
    const send = buttonByText('Send feedback', host);
    expect(send?.disabled).toBe(true);

    const like = button('Like Idle', host);
    expect(like.getAttribute('aria-pressed')).toBe('false');
    await act(async () => like.click());
    expect(button('Like Idle', host).getAttribute('aria-pressed')).toBe('true');
    expect(buttonByText('Send feedback', host)?.disabled).toBe(false);
    expect(host.textContent).toContain('1 liked · 2 not rated');

    // Dislike replaces the like; pressing it again clears it.
    await act(async () => button('Dislike Idle', host).click());
    expect(button('Like Idle', host).getAttribute('aria-pressed')).toBe('false');
    expect(button('Dislike Idle', host).getAttribute('aria-pressed')).toBe('true');
    await act(async () => button('Dislike Idle', host).click());
    expect(button('Dislike Idle', host).getAttribute('aria-pressed')).toBe('false');
    expect(buttonByText('Send feedback', host)?.disabled).toBe(true);
  });

  it('opens the lightbox, moves with the arrow keys and closes on Escape', async () => {
    // A pane-like scope behind the board, with a shortcut of its own (as Mod+1 or Mod+W are).
    const behindExecute = vi.fn();
    const behind = scopes.instantiate(BEHIND_SCOPE(), {
      impl: { [BEHIND_COMMAND.id]: () => ({ execute: behindExecute }) },
    });
    scopes.activate(behind);
    expect(scopes.resolveKeybinding(new Set([BEHIND_COMMAND.id])).kind).toBe('winner');
    behindExecute.mockClear();
    await mount();
    await act(async () => button('Open Idle large').click());
    await vi.waitFor(() => expect(dialog()).not.toBeNull());
    expect(dialog()?.getAttribute('aria-label')).toBe('Idle, 1 of 3');
    // The lightbox captures app shortcuts (tab and pane commands do not reach the tab behind
    // it), while Escape stays with the dialog itself.
    expect(scopes.activePath[0]?.def.id).toBe('modal');
    expect(scopes.resolveKeybinding(new Set(['modal.close', BEHIND_COMMAND.id]))).toEqual({
      kind: 'none',
    });
    expect(behindExecute).not.toHaveBeenCalled();

    await act(async () => press(dialog()!, 'ArrowRight'));
    expect(dialog()?.getAttribute('aria-label')).toBe('Run, 2 of 3');
    expect(dialog()?.textContent).toContain('Faster');

    await act(async () => press(dialog()!, 'ArrowLeft'));
    expect(dialog()?.getAttribute('aria-label')).toBe('Idle, 1 of 3');

    // A verdict given in the lightbox is the tile's verdict.
    await act(async () => button('Like Idle', dialog()!).click());
    expect(button('Like Idle', host).getAttribute('aria-pressed')).toBe('true');

    await act(async () => press(document.activeElement ?? dialog()!, 'Escape'));
    await vi.waitFor(() => expect(dialog()).toBeNull());
    expect(scopes.activePath.some((handle) => handle.def.id === 'modal')).toBe(false);
    expect(scopes.resolveKeybinding(new Set([BEHIND_COMMAND.id])).kind).toBe('winner');
    behind.dispose();
  });

  it('sends the feedback and makes the board read-only', async () => {
    await mount();
    await act(async () => button('Like Run', host).click());
    const comment = host.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Comment on Run"]'
    );
    expect(comment).not.toBeNull();

    await act(async () => buttonByText('Send feedback', host)?.click());
    await vi.waitFor(() => expect(mocks.submitFeedback).toHaveBeenCalledTimes(1));
    expect(mocks.submitFeedback).toHaveBeenCalledWith({
      ...REF,
      feedback: { items: { b: { verdict: 'up', comment: '' } }, overall: '' },
    });

    await vi.waitFor(() => expect(host.textContent).toContain('Sent to Claude'));
    expect(host.querySelectorAll('textarea:not([readonly])').length).toBe(0);
    expect(host.querySelector('button[aria-label^="Like "]')).toBeNull();
    expect(buttonByText('Send feedback', host)).toBeUndefined();
  });

  it('shows one item large, and a missing file as a placeholder that still takes a comment', async () => {
    mocks.current = {
      ...detail({
        items: [{ id: 'gone', path: '.maestro/media/gone.png', kind: 'image', label: 'Gone' }],
      }),
      missing: ['gone'],
    };
    await mount();
    expect(host.querySelector('[data-media-state="missing"]')).not.toBeNull();
    expect(host.textContent).toContain('File not found');
    expect(mocks.readAsset).not.toHaveBeenCalled();
    expect(host.querySelector('textarea[aria-label="Comment on Gone"]')).not.toBeNull();
  });

  it('pauses a playing tile video when the lightbox opens', async () => {
    const clip = await recordClip();
    mocks.readAsset.mockImplementation(async (input: { path: string }) => {
      const video = input.path.endsWith('.mp4');
      return {
        success: true,
        data: {
          meta: { name: input.path, mimeType: video ? 'video/webm' : 'image/png' },
          bytes: async () => (video ? clip : PNG_BYTES),
        },
      };
    });
    await mount();
    await vi.waitFor(() => expect(host.querySelector('video[src^="blob:"]')).not.toBeNull());
    const tileVideo = host.querySelector<HTMLVideoElement>('video')!;
    const pause = vi.spyOn(tileVideo, 'pause');

    await act(async () => button('Open Idle large').click());
    await vi.waitFor(() => expect(dialog()).not.toBeNull());
    expect(pause).toHaveBeenCalled();
  });

  it('says when the review cannot be read', async () => {
    mocks.getReview.mockResolvedValue({
      success: false,
      error: { code: 'unknown-review', message: 'No review with that id.' },
    });
    await act(async () => {
      root.render(<ReviewBoard reviewRef={REF} />);
    });
    await vi.waitFor(() => expect(host.textContent).toContain('This review cannot be shown'));
    expect(host.textContent).toContain('No review with that id.');
  });

  describe('3D models', () => {
    const SHIP: ReviewItem = {
      id: 'm',
      path: '.maestro/media/ship.glb',
      kind: 'model',
      label: 'Ship',
      bytes: 4096,
      modelInfo: {
        format: 'glb',
        triangles: 12,
        vertices: 24,
        meshes: 1,
        materials: 1,
        textures: 0,
        animations: [],
        variants: [],
        extensionsUsed: [],
      },
    };
    const CITY: ReviewItem = {
      id: 'h',
      path: '.maestro/media/city.glb',
      kind: 'model',
      label: 'City',
      bytes: 70 * 1024 * 1024,
    };
    const IDLE: ReviewItem = {
      id: 'a',
      path: '.maestro/media/idle.png',
      kind: 'image',
      label: 'Idle',
    };

    function tile(id: string): HTMLElement {
      const found = host.querySelector<HTMLElement>(`[data-review-item="${id}"]`);
      if (!found) throw new Error(`No tile ${id}`);
      return found;
    }

    // Runs first among the model tests: the lazy modules are imported once per test file.
    it('shows posters on the board and loads the viewer only when a model is opened', async () => {
      mocks.current = detail({ items: [IDLE, SHIP, CITY] });
      await mount();
      await vi.waitFor(() => expect(tile('m').querySelector('img[src^="blob:"]')).not.toBeNull());
      expect(mocks.posterImported).toBe(true);
      expect(mocks.renderModelPoster).toHaveBeenCalledTimes(1);
      expect(mocks.renderModelPoster.mock.calls[0]?.[0]).toMatchObject({
        source: { format: 'glb', name: 'ship.glb' },
      });
      expect(tile('m').textContent).toContain('3D');

      // A model over the automatic limit waits, unread, behind "Render preview".
      expect(tile('h').textContent).toContain('3D model');
      expect(tile('h').textContent).toContain('70.0 MB');
      expect(mocks.readAsset).not.toHaveBeenCalledWith(
        expect.objectContaining({ path: CITY.path })
      );
      expect(mocks.viewerImported).toBe(false);

      await act(async () => buttonByText('Render preview', tile('h'))?.click());
      await vi.waitFor(() => expect(tile('h').querySelector('img[src^="blob:"]')).not.toBeNull());
      expect(mocks.renderModelPoster).toHaveBeenCalledTimes(2);
      expect(mocks.viewerImported).toBe(false);

      await act(async () => button('Open Ship large').click());
      await vi.waitFor(() =>
        expect(dialog()?.querySelector('[data-testid="stub-viewer"]')).not.toBeNull()
      );
      expect(mocks.viewerImported).toBe(true);
      expect(dialog()?.getAttribute('aria-label')).toBe('Ship, 2 of 3');
      // Zoom belongs to pictures; the viewer zooms itself.
      expect(dialog()?.querySelector('button[aria-label="Actual size"]')).toBeNull();

      // F frames the model from anywhere in the lightbox; arrows still move between items.
      await act(async () => press(dialog()!, 'f'));
      expect(mocks.frame).toHaveBeenCalledTimes(1);
      await act(async () => press(dialog()!, 'ArrowLeft'));
      expect(dialog()?.getAttribute('aria-label')).toBe('Idle, 1 of 3');
    });

    it('shows why a poster could not be drawn', async () => {
      mocks.renderModelPoster.mockRejectedValue(new Error('Rendering the preview took too long.'));
      mocks.current = detail({ items: [IDLE, SHIP] });
      await mount();
      await vi.waitFor(() =>
        expect(tile('m').textContent).toContain('Rendering the preview took too long.')
      );
      expect(tile('m').textContent).toContain('GLB · 12 triangles · 1 material');
      expect(buttonByText('Try again', tile('m'))).toBeTruthy();
    });

    it('pins views from the lightbox, removes one, and sends the rest with the feedback', async () => {
      mocks.current = detail({ items: [SHIP] });
      await mount();
      await act(async () => button('Open Ship large').click());
      await vi.waitFor(() =>
        expect(dialog()?.querySelector('[data-testid="stub-viewer"]')).not.toBeNull()
      );

      const pin = async () => {
        await act(async () => buttonByText('Pin this view', dialog()!)?.click());
      };
      await pin();
      await vi.waitFor(() =>
        expect(dialog()?.querySelectorAll('[data-pinned-view]').length).toBe(1)
      );
      expect(mocks.saveViewSnapshot).toHaveBeenCalledWith(
        { ...REF, itemId: 'm' },
        expect.objectContaining({ name: 'view.png', mimeType: 'image/png' })
      );
      // The chip shows the snapshot, read like any workspace image.
      await vi.waitFor(() =>
        expect(dialog()?.querySelector('[data-pinned-view="0"] img[src^="blob:"]')).not.toBeNull()
      );
      expect(mocks.readAsset).toHaveBeenCalledWith(
        expect.objectContaining({ path: '.maestro/media/views/r1/item-m-1.png' })
      );

      await vi.waitFor(() =>
        expect(buttonByText('Pin this view', dialog()!)?.disabled).toBe(false)
      );
      await pin();
      await vi.waitFor(() =>
        expect(dialog()?.querySelectorAll('[data-pinned-view]').length).toBe(2)
      );
      await act(async () => button('Remove view 1', dialog()!).click());
      expect(dialog()?.querySelectorAll('[data-pinned-view]').length).toBe(1);

      await act(async () => press(document.activeElement ?? dialog()!, 'Escape'));
      await vi.waitFor(() => expect(dialog()).toBeNull());
      expect(buttonByText('Send feedback', host)?.disabled).toBe(false);
      await act(async () => buttonByText('Send feedback', host)?.click());
      await vi.waitFor(() => expect(mocks.submitFeedback).toHaveBeenCalledTimes(1));
      expect(mocks.submitFeedback).toHaveBeenCalledWith({
        ...REF,
        feedback: {
          items: {
            m: {
              verdict: null,
              comment: '',
              views: [
                {
                  snapshot: '.maestro/media/views/r1/item-m-2.png',
                  position: [1, 2, 3],
                  target: [0, 0.5, 0],
                  fovDeg: 35,
                },
              ],
            },
          },
          overall: '',
        },
      });
    });
  });
});
