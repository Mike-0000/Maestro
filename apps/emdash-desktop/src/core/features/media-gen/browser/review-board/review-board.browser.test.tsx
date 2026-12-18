import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReviewDetail, ReviewFeedback, ReviewRecord } from '../../api/types';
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
  subscribe: vi.fn(),
}));

vi.mock('../../api/browser/client', () => ({
  getMediaGenClient: async () => ({
    getReview: mocks.getReview,
    saveFeedbackDraft: mocks.saveFeedbackDraft,
    submitFeedback: mocks.submitFeedback,
    redeliverFeedback: mocks.redeliverFeedback,
    readAsset: mocks.readAsset,
    reviewChanges: { subscribe: mocks.subscribe },
  }),
}));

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
    await mount();
    await act(async () => button('Open Idle large').click());
    await vi.waitFor(() => expect(dialog()).not.toBeNull());
    expect(dialog()?.getAttribute('aria-label')).toBe('Idle, 1 of 3');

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
});
