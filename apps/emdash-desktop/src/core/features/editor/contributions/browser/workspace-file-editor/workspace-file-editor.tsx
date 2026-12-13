import { EmptyState } from '@emdash/ui/react/components';
import { Button } from '@emdash/ui/react/primitives';
import { autorun } from 'mobx';
import { observer } from 'mobx-react-lite';
import type * as monacoNS from 'monaco-editor';
import { useEffect, useRef, useState } from 'react';
import { encodeFacetUri } from '@core/features/editor/api/browser/facet-binder/facet-uri';
import { openFileStore } from '@core/features/editor/api/browser/open-file-store/open-file-store';
import { FileTabResource } from '@core/features/editor/api/browser/task-editor/stores/file-tab-resource';
import { installMonacoFacetBinder } from '@core/features/editor/browser/monaco/install-monaco-facet-binder';
import { monacoBootstrap } from '@core/features/editor/browser/monaco/monaco-bootstrap';
import {
  addMonacoKeyboardShortcuts,
  configureMonacoEditor,
} from '@core/features/editor/browser/monaco/monaco-config';
import { registerActiveCodeEditor } from '@core/features/editor/browser/renderers/activeCodeEditor';
import { DEFAULT_EDITOR_OPTIONS } from '@core/features/editor/browser/renderers/utils';
import { FILE_CONTENT_TYPES } from '@core/features/editor/browser/task-editor/file-content-types';
import { FileStatusPlaceholder } from '@core/features/editor/browser/task-editor/file-status-placeholder';
import { openWithOS } from '@core/features/workbench/api/browser/open-with-os';
import { relativeToWorkspace } from '@core/features/workspaces/api/browser/workspace-path';
import { projectAvailabilityUi } from '@core/manifests/browser/project-availability-ui';
import { isClientMode } from '@core/primitives/client-mode/browser/client-mode';
import { cn } from '@core/primitives/styling/browser/cn';
import { useTheme } from '@core/primitives/theme/browser';
import {
  WorkspaceFileConflictBanner,
  WorkspaceFileNote,
  WorkspaceFileToolbar,
} from './workspace-file-chrome';
import {
  resolveWorkspaceFileHost,
  saveWorkspaceFile,
  workspaceFileRef,
  type WorkspaceFileHost,
} from './workspace-file-host';
import { fileNameOf, workspaceFileToolbarState } from './workspace-file-state';

const BUFFER = { kind: 'buffer' } as const;

export type WorkspaceFileEditorProps = {
  projectId: string;
  workspaceId: string;
  /** The task owning the workspace: finds the workspace's host when no task view has it open. */
  taskId?: string;
  /** Absolute native path of the file. */
  path: string;
  /** 1-based line to put the cursor on once the file loads. */
  line?: number;
  autoFocus?: boolean;
  /**
   * A one-off request to focus the editor and, with `line`, move the cursor there. A new `id`
   * repeats it even for the same line. `onRevealed` reports it applied, so its owner can drop it.
   */
  reveal?: { readonly id: number; readonly line?: number };
  onRevealed?: (id: number) => void;
  /** Called whenever the file gains or loses unsaved edits. */
  onDirtyChange?: (dirty: boolean) => void;
  className?: string;
};

/**
 * A text file from a workspace in its own Monaco editor, outside the task view's panes: the canvas
 * document window and its stage pane mount it. Content comes from the app-global open-file store,
 * so the same file open in a task's file tab edits the same model, and saves, conflicts and
 * reloads behave as they do there. Works on local and SSH workspaces.
 */
export const WorkspaceFileEditor = observer(function WorkspaceFileEditor(
  props: WorkspaceFileEditorProps
) {
  const { projectId, workspaceId, taskId, path } = props;
  const host = resolveWorkspaceFileHost({ projectId, workspaceId, taskId });
  if (!host) {
    return (
      <EmptyState
        bare
        tone="loading"
        label="Waiting for the workspace…"
        className={props.className}
      />
    );
  }
  // A new identity (another file or host) is a new session: remount rather than re-point.
  return (
    <WorkspaceFileSession
      key={`${host.sshConnectionId ?? 'local'}:${path}`}
      {...props}
      host={host}
    />
  );
});

/**
 * Holds the file's store leases for as long as the editor shows it, as a file tab does. Created in
 * an effect so a remount (or a strict-mode double run) never keeps a released resource.
 */
function useFileResource(
  path: string,
  sshConnectionId: string | undefined
): FileTabResource | null {
  const [resource, setResource] = useState<FileTabResource | null>(null);
  useEffect(() => {
    const next = new FileTabResource({ path }, { ref: workspaceFileRef(path, sshConnectionId) });
    setResource(next);
    return () => {
      next.dispose();
      setResource(null);
    };
  }, [path, sshConnectionId]);
  return resource;
}

const WorkspaceFileSession = observer(function WorkspaceFileSession({
  projectId,
  path,
  line,
  autoFocus,
  reveal,
  onRevealed,
  onDirtyChange,
  className,
  host,
}: WorkspaceFileEditorProps & { host: WorkspaceFileHost }) {
  const resource = useFileResource(path, host.sshConnectionId);
  const entry = resource?.entry;
  const status = resource?.contentStatus ?? { kind: 'loading' };
  const ready = status.kind === 'ready';
  const dirty = entry?.dirty ?? false;
  const liveActionDisabledReason = projectAvailabilityUi.getLiveActionDisabledReason(projectId);
  const [resolving, setResolving] = useState(false);

  const state = workspaceFileToolbarState(
    {
      ready,
      dirty,
      saving: entry?.saving ?? false,
      readOnly: entry?.readOnly ?? false,
      conflicted: entry?.conflicted ?? false,
    },
    liveActionDisabledReason
  );

  // Read by Monaco's Mod+S, which is bound once when the editor is created.
  const saveRef = useRef<() => void>(() => undefined);
  saveRef.current = () => {
    if (!entry || !state.canSave) return;
    void saveWorkspaceFile(entry, path);
  };

  const onDirtyChangeRef = useRef(onDirtyChange);
  onDirtyChangeRef.current = onDirtyChange;
  useEffect(() => {
    onDirtyChangeRef.current?.(dirty);
  }, [dirty]);

  const resolveConflict = async (keepMine: boolean) => {
    if (!entry) return;
    if (!keepMine) {
      openFileStore.reloadFromDisk(entry);
      return;
    }
    setResolving(true);
    try {
      await saveWorkspaceFile(entry, path, { overwrite: true });
    } finally {
      setResolving(false);
    }
  };

  const displayPath = relativeToWorkspace(host.workspacePath, path);
  const editable = resource?.usesOpenFileStore ?? true;
  const showEditor = editable && ready;

  return (
    <div className={cn('flex h-full min-h-0 w-full flex-col overflow-hidden', className)}>
      <WorkspaceFileToolbar
        displayPath={displayPath}
        fullPath={path}
        dirty={dirty}
        readOnly={entry?.readOnly ?? false}
        state={state}
        onSave={() => saveRef.current()}
        onRevert={() => {
          if (entry) openFileStore.reloadFromDisk(entry);
        }}
      />
      {liveActionDisabledReason && ready && (
        <WorkspaceFileNote>{liveActionDisabledReason}</WorkspaceFileNote>
      )}
      {ready && entry?.conflicted && (
        <WorkspaceFileConflictBanner
          busy={resolving || entry.saving}
          onKeepMine={() => void resolveConflict(true)}
          onLoadDisk={() => void resolveConflict(false)}
        />
      )}
      <div className="relative min-h-0 flex-1">
        {editable && resource && (
          <MonacoSurface
            resource={resource}
            line={line}
            autoFocus={autoFocus}
            reveal={reveal}
            onRevealed={onRevealed}
            visible={showEditor}
            onSave={() => saveRef.current()}
          />
        )}
        {!resource ? (
          <div className="absolute inset-0">
            <EmptyState bare tone="loading" delayMs={0} label="Loading file…" />
          </div>
        ) : !editable && resource.fileKind === 'image' && ImagePreview ? (
          <div className="absolute inset-0">
            <ImagePreview tab={resource} />
          </div>
        ) : !editable ? (
          <div className="absolute inset-0">
            <NotEditable resource={resource} />
          </div>
        ) : !ready && liveActionDisabledReason ? (
          <div className="absolute inset-0">
            <EmptyState bare label="File unavailable" description={liveActionDisabledReason} />
          </div>
        ) : !ready ? (
          <div className="absolute inset-0">
            <FileStatusPlaceholder resource={resource} />
          </div>
        ) : null}
      </div>
    </div>
  );
});

/** An image has no text to edit: it is shown as the task view's file tab shows it. */
const ImagePreview = FILE_CONTENT_TYPES.image.Preview;

/** Archives and the like have no text to edit: say so and offer the OS app. */
function NotEditable({ resource }: { resource: FileTabResource }) {
  const action =
    resource.ref?.host.type === 'local' && !isClientMode() ? (
      <Button
        variant="text"
        onClick={() => {
          if (resource.ref) void openWithOS(resource.ref);
        }}
      >
        Open in default app
      </Button>
    ) : undefined;
  return (
    <EmptyState
      bare
      label="This file cannot be edited here"
      description={fileNameOf(resource.path)}
      action={action}
    />
  );
}

/**
 * The editor's own Monaco instance. Models belong to the facet binder, so this editor and any task
 * file tab showing the file share one model (one buffer, one undo stack). The host keeps the
 * board's pointer gestures out (`nodrag nowheel`): inside the editor, drag selects and the wheel
 * scrolls.
 */
const MonacoSurface = observer(function MonacoSurface({
  resource,
  line,
  autoFocus,
  reveal,
  onRevealed,
  visible,
  onSave,
}: {
  resource: FileTabResource;
  line: number | undefined;
  autoFocus: boolean | undefined;
  reveal: WorkspaceFileEditorProps['reveal'];
  onRevealed: WorkspaceFileEditorProps['onRevealed'];
  visible: boolean;
  onSave: () => void;
}) {
  const { effectiveTheme } = useTheme();
  const hostRef = useRef<HTMLDivElement | null>(null);
  const editorRef = useRef<monacoNS.editor.IStandaloneCodeEditor | null>(null);
  const attachedUriRef = useRef<string | undefined>(undefined);
  const onSaveRef = useRef(onSave);
  onSaveRef.current = onSave;
  // Consumed by the first attach after the line (or focus request) arrives.
  const pendingLineRef = useRef<number | undefined>(reveal?.line ?? line);
  const pendingFocusRef = useRef(Boolean(autoFocus || reveal));
  const pending: PendingReveal = {
    line: pendingLineRef,
    focus: pendingFocusRef,
    request: useRef<number | undefined>(reveal?.id),
    onRevealed: useRef(onRevealed),
  };
  pending.onRevealed.current = onRevealed;

  useEffect(() => {
    monacoBootstrap.setTheme(effectiveTheme);
  }, [effectiveTheme]);

  useEffect(() => {
    const m = monacoBootstrap.getMonaco();
    const host = hostRef.current;
    if (!m || !host) return;
    const binder = installMonacoFacetBinder();
    const editor = m.editor.create(host, {
      ...DEFAULT_EDITOR_OPTIONS,
      // A window is narrow: the minimap would take a fifth of it.
      minimap: { enabled: false },
      automaticLayout: true,
    });
    editorRef.current = editor;
    configureMonacoEditor(editor);
    const cleanupActive = registerActiveCodeEditor(editor);
    addMonacoKeyboardShortcuts(editor, m, { onSave: () => onSaveRef.current() });

    const stopAttaching = autorun(() => {
      // The buffer handle appears once the store has content and is replaced on re-key.
      const handle = resource.ref ? resource.entry?.handleFor(BUFFER) : undefined;
      const uri = resource.ref && handle ? encodeFacetUri(resource.ref, BUFFER) : undefined;
      if (!uri) {
        binder.detach(editor, attachedUriRef.current);
        attachedUriRef.current = undefined;
        return;
      }
      if (uri === attachedUriRef.current) return;
      binder.attach(editor, uri, attachedUriRef.current);
      attachedUriRef.current = uri;
      revealPending(editor, pending);
    });

    return () => {
      stopAttaching();
      cleanupActive();
      // Saves the view state before disposal, as the task view's editor does.
      binder.detach(editor, attachedUriRef.current);
      attachedUriRef.current = undefined;
      editor.dispose();
      editorRef.current = null;
    };
    // oxlint-disable-next-line react/exhaustive-deps
  }, []);

  // A later line request (the agent points at another line of the same file) moves the cursor.
  useEffect(() => {
    if (line === undefined) return;
    pendingLineRef.current = line;
    const editor = editorRef.current;
    if (editor && attachedUriRef.current) revealPending(editor, pending);
    // oxlint-disable-next-line react/exhaustive-deps
  }, [line]);

  // Each new reveal request (an agent opened the file again) focuses, and moves to its line.
  useEffect(() => {
    if (!reveal) return;
    if (reveal.line !== undefined) pendingLineRef.current = reveal.line;
    pendingFocusRef.current = true;
    pending.request.current = reveal.id;
    const editor = editorRef.current;
    if (editor && attachedUriRef.current) revealPending(editor, pending);
    // oxlint-disable-next-line react/exhaustive-deps
  }, [reveal?.id]);

  useEffect(() => {
    if (!autoFocus) return;
    const editor = editorRef.current;
    if (editor && attachedUriRef.current) editor.focus();
    else pendingFocusRef.current = true;
  }, [autoFocus]);

  return (
    <div
      ref={hostRef}
      data-testid="workspace-file-editor-surface"
      className="nodrag nowheel absolute inset-0 cursor-auto"
      style={{ visibility: visible ? 'visible' : 'hidden' }}
    />
  );
});

type PendingReveal = {
  readonly line: { current: number | undefined };
  readonly focus: { current: boolean };
  /** The reveal request whose line and focus are pending, reported once applied. */
  readonly request: { current: number | undefined };
  readonly onRevealed: { current: ((id: number) => void) | undefined };
};

function revealPending(
  editor: monacoNS.editor.IStandaloneCodeEditor,
  { line: lineRef, focus: focusRef, request, onRevealed }: PendingReveal
): void {
  const line = lineRef.current;
  if (line !== undefined) {
    lineRef.current = undefined;
    const lineNumber = Math.min(
      Math.max(1, Math.trunc(line)),
      editor.getModel()?.getLineCount() ?? 1
    );
    editor.setPosition({ lineNumber, column: 1 });
    editor.revealLineInCenter(lineNumber);
  }
  if (focusRef.current) {
    focusRef.current = false;
    editor.focus();
  }
  const id = request.current;
  if (id !== undefined) {
    request.current = undefined;
    onRevealed.current?.(id);
  }
}
