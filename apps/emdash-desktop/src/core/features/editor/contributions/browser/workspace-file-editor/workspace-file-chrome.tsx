import { Alert, Button } from '@emdash/ui/react/primitives';
import { Lock } from 'lucide-react';
import { CompactedPathLabel } from '@core/features/editor/browser/task-editor/compacted-path-label';
import type { WorkspaceFileToolbarState } from './workspace-file-state';

const SAVE_SHORTCUT =
  typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘S' : 'Ctrl+S';

/**
 * The quiet strip over a workspace file editor, the same rhythm as the task view's file toolbar:
 * the path as a passive caption (middle-shortened so the name always shows, the full path on
 * hover), the file's state as a small mark and one word, then Revert and Save on the right. No
 * rule under it; the editor starts on the same paper.
 */
export function WorkspaceFileToolbar({
  displayPath,
  fullPath,
  dirty,
  readOnly,
  state,
  onSave,
  onRevert,
}: {
  displayPath: string;
  fullPath: string;
  dirty: boolean;
  readOnly: boolean;
  state: WorkspaceFileToolbarState;
  onSave: () => void;
  onRevert: () => void;
}) {
  const saveTitle = state.saveDisabledReason ?? `Save (${SAVE_SHORTCUT})`;
  return (
    <div className="flex h-8 shrink-0 items-center gap-2 pr-1.5 pl-3">
      <span className="min-w-0 flex-1 text-xs text-foreground-passive">
        <CompactedPathLabel path={displayPath} title={fullPath} />
      </span>
      {state.caption && (
        <span
          className="flex shrink-0 items-center gap-1.5 text-tiny text-foreground-passive"
          data-testid="file-state"
        >
          {readOnly ? (
            <Lock className="size-3" aria-hidden />
          ) : dirty ? (
            <span className="size-1.5 rounded-full bg-foreground" aria-hidden />
          ) : null}
          {state.caption}
        </span>
      )}
      {state.canRevert && (
        <Button
          type="button"
          variant="ghost"
          size="xs"
          onClick={onRevert}
          title="Discard your edits and load the file from disk"
        >
          Revert
        </Button>
      )}
      {!readOnly && (
        // Disabled buttons swallow hover, so the reason sits on a wrapper.
        <span title={saveTitle} className="shrink-0">
          <Button
            type="button"
            variant="primary"
            size="xs"
            disabled={!state.canSave}
            onClick={onSave}
          >
            Save
          </Button>
        </span>
      )}
    </div>
  );
}

/**
 * Shown while the file changed on disk under unsaved edits (a save met a newer version, or the
 * store flagged it): a neutral notice whose glyph carries the warning, and the two ways out.
 */
export function WorkspaceFileConflictBanner({
  busy,
  onKeepMine,
  onLoadDisk,
}: {
  busy: boolean;
  onKeepMine: () => void;
  onLoadDisk: () => void;
}) {
  return (
    <div className="shrink-0 px-3 pb-2">
      <Alert.Root status="warning">
        <Alert.Title>File changed on disk</Alert.Title>
        <Alert.Description>
          Someone else wrote this file while you had unsaved edits. Keep yours (overwriting the
          file), or load the version on disk.
        </Alert.Description>
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <Button type="button" variant="secondary" size="xs" disabled={busy} onClick={onKeepMine}>
            Keep my edits
          </Button>
          <Button type="button" variant="ghost" size="xs" disabled={busy} onClick={onLoadDisk}>
            Load disk version
          </Button>
        </div>
      </Alert.Root>
    </div>
  );
}

/** Why live actions are off for the project (the host is offline, …), under the toolbar. */
export function WorkspaceFileNote({ children }: { children: string }) {
  return (
    <div
      className="shrink-0 px-3 pb-2 text-xs text-foreground-muted focus-visible:ring-1 focus-visible:ring-ring focus-visible:outline-none focus-visible:ring-inset"
      tabIndex={0}
      role="note"
    >
      {children}
    </div>
  );
}
