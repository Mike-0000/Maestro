import { observable, runInAction } from 'mobx';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ContentStatus } from '@core/features/editor/api/browser/open-file-store/open-file-store';
import '@emdash/ui/style.css';

/**
 * The editor's chrome against a fake open-file store. Monaco is not loaded here (the bootstrap
 * returns no instance), so the editor surface stays empty: these tests cover the toolbar, the
 * conflict banner and the status placeholders, which are what decide the store calls.
 */

type FakeEntry = {
  key: string;
  status: ContentStatus;
  dirty: boolean;
  conflicted: boolean;
  saving: boolean;
  readOnly: boolean;
  handleFor: () => undefined;
  gitStatus: () => undefined;
};

const mocks = vi.hoisted(() => ({
  entry: undefined as unknown as FakeEntry,
  save: vi.fn(),
  reloadFromDisk: vi.fn(),
  released: 0,
  disabledReason: null as string | null,
}));

vi.mock('@core/features/editor/api/browser/open-file-store/open-file-store', async (original) => {
  const actual = await original<Record<string, unknown>>();
  return {
    ...actual,
    openFileStore: {
      acquire: () => ({
        entry: mocks.entry,
        release: () => {
          mocks.released += 1;
        },
      }),
      peek: () => mocks.entry,
      save: mocks.save,
      reloadFromDisk: mocks.reloadFromDisk,
    },
  };
});

vi.mock('@core/features/files/api/browser/file-content', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  readImageFile: async () => ({
    success: true,
    data: {
      dataUrl: 'data:image/png;base64,iVBORw0KGgo=',
      mimeType: 'image/png',
      size: 8,
      truncated: false,
    },
  }),
}));

vi.mock('@core/features/editor/browser/monaco/monaco-bootstrap', () => ({
  monacoBootstrap: { getMonaco: () => undefined, setTheme: () => undefined },
}));

vi.mock('@core/primitives/theme/browser', () => ({
  useTheme: () => ({ effectiveTheme: 'dark' }),
}));

vi.mock('@core/manifests/browser/project-availability-ui', () => ({
  projectAvailabilityUi: { getLiveActionDisabledReason: () => mocks.disabledReason },
}));

vi.mock('./workspace-file-host', async (original) => {
  const actual = await original<Record<string, unknown>>();
  return {
    ...actual,
    resolveWorkspaceFileHost: () => ({ workspacePath: '/repo', sshConnectionId: undefined }),
  };
});

const { WorkspaceFileEditor } = await import('./workspace-file-editor');

beforeAll(() => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

function setEntry(patch: Partial<FakeEntry>) {
  runInAction(() => Object.assign(mocks.entry, patch));
}

function button(host: HTMLElement, label: string): HTMLButtonElement | undefined {
  return [...host.querySelectorAll('button')].find((b) => b.textContent === label);
}

describe('WorkspaceFileEditor', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    mocks.entry = observable.object<FakeEntry>(
      {
        key: 'file',
        status: { kind: 'ready' },
        dirty: false,
        conflicted: false,
        saving: false,
        readOnly: false,
        handleFor: () => undefined,
        gitStatus: () => undefined,
      },
      { handleFor: false, gitStatus: false, status: observable.ref }
    );
    mocks.save.mockReset();
    mocks.save.mockResolvedValue({ success: true, data: undefined });
    mocks.reloadFromDisk.mockReset();
    mocks.released = 0;
    mocks.disabledReason = null;
    host = document.createElement('div');
    host.style.height = '400px';
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
  });

  async function render(path = '/repo/config/.env.local') {
    await act(async () => {
      root.render(<WorkspaceFileEditor projectId="p1" workspaceId="ws1" taskId="t1" path={path} />);
    });
  }

  it('shows the path in the workspace and keeps Save off while the file is clean', async () => {
    await render();
    expect(host.textContent).toContain('config/.env.local');
    expect(button(host, 'Save')?.disabled).toBe(true);
    expect(button(host, 'Revert')).toBeUndefined();
  });

  it('saves edits through the store', async () => {
    await render();
    await act(async () => setEntry({ dirty: true }));
    expect(host.querySelector('[data-testid="file-state"]')?.textContent).toBe('Unsaved');
    const save = button(host, 'Save');
    expect(save?.disabled).toBe(false);
    await act(async () => save!.click());
    expect(mocks.save).toHaveBeenCalledWith(mocks.entry, {});
  });

  it('reverts edits by loading the file from disk', async () => {
    await render();
    await act(async () => setEntry({ dirty: true }));
    await act(async () => button(host, 'Revert')!.click());
    expect(mocks.reloadFromDisk).toHaveBeenCalledWith(mocks.entry);
  });

  it('shows the conflict banner and resolves it either way', async () => {
    await render();
    await act(async () => setEntry({ dirty: true, conflicted: true }));
    expect(host.textContent).toContain('File changed on disk');
    expect(button(host, 'Save')?.disabled).toBe(true);

    await act(async () => button(host, 'Keep my edits')!.click());
    expect(mocks.save).toHaveBeenCalledWith(mocks.entry, { overwrite: true });

    await act(async () => button(host, 'Load disk version')!.click());
    expect(mocks.reloadFromDisk).toHaveBeenCalledWith(mocks.entry);
  });

  it('turns Save off and says why when the project cannot take live actions', async () => {
    mocks.disabledReason = 'The host is offline.';
    await render();
    await act(async () => setEntry({ dirty: true }));
    expect(button(host, 'Save')?.disabled).toBe(true);
    expect(host.querySelector('[role="note"]')?.textContent).toBe('The host is offline.');
  });

  it('hides Save for a read-only file', async () => {
    await render();
    await act(async () => setEntry({ readOnly: true }));
    expect(button(host, 'Save')).toBeUndefined();
    expect(host.textContent).toContain('Read-only');
  });

  it('shows the store placeholder until the file exists, then the editor', async () => {
    await render();
    await act(async () => setEntry({ status: { kind: 'error', code: 'not-found' } }));
    expect(host.textContent).toContain('File not found');
    await act(async () => setEntry({ status: { kind: 'ready' } }));
    expect(host.textContent).not.toContain('File not found');
    const surface = host.querySelector<HTMLElement>(
      '[data-testid="workspace-file-editor-surface"]'
    );
    expect(surface?.style.visibility).toBe('visible');
    expect(surface?.classList.contains('nodrag')).toBe(true);
    expect(surface?.classList.contains('nowheel')).toBe(true);
  });

  it('releases its leases when it unmounts', async () => {
    await render();
    await act(async () => root.unmount());
    expect(mocks.released).toBe(2);
    root = createRoot(host);
  });

  it('offers no editor for a binary file', async () => {
    await render('/repo/assets/bundle.zip');
    expect(host.textContent).toContain('This file cannot be edited here');
    expect(host.querySelector('[data-testid="workspace-file-editor-surface"]')).toBeNull();
  });

  it('shows an image instead of an editor', async () => {
    await render('/repo/assets/logo.png');
    await vi.waitFor(() => expect(host.querySelector('img[alt="logo.png"]')).not.toBeNull());
    expect(host.textContent).not.toContain('This file cannot be edited here');
    expect(host.querySelector('[data-testid="workspace-file-editor-surface"]')).toBeNull();
  });
});
