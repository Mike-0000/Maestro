/** The slice of an open-file entry the editor's toolbar reads. */
export type WorkspaceFileFlags = {
  readonly ready: boolean;
  readonly dirty: boolean;
  readonly saving: boolean;
  readonly readOnly: boolean;
  readonly conflicted: boolean;
};

export type WorkspaceFileToolbarState = {
  /** Save (button and Mod+S) does something right now. */
  readonly canSave: boolean;
  /** Discarding the edits is offered. */
  readonly canRevert: boolean;
  /** Why saving is off while there are edits, for the button's tooltip. */
  readonly saveDisabledReason: string | null;
  /** One short caption for the file's state, or null when there is nothing to say. */
  readonly caption: string | null;
};

/**
 * What the toolbar of a workspace file editor offers. Saving needs loaded, edited, writable content
 * on a project whose live actions are on, and no save already under way; a conflict is resolved
 * from its banner, so the plain Save stays off while one is open.
 */
export function workspaceFileToolbarState(
  flags: WorkspaceFileFlags,
  liveActionDisabledReason: string | null | undefined
): WorkspaceFileToolbarState {
  const { ready, dirty, saving, readOnly, conflicted } = flags;
  const saveDisabledReason = !ready
    ? null
    : liveActionDisabledReason
      ? liveActionDisabledReason
      : readOnly
        ? 'This file is read-only'
        : conflicted
          ? 'The file changed on disk: choose a version first'
          : null;
  const canSave =
    ready && dirty && !saving && !readOnly && !conflicted && !liveActionDisabledReason;
  const caption = !ready
    ? null
    : saving
      ? 'Saving…'
      : readOnly
        ? 'Read-only'
        : dirty
          ? 'Unsaved'
          : null;
  return {
    canSave,
    canRevert: ready && dirty && !saving && !readOnly,
    saveDisabledReason: dirty ? saveDisabledReason : null,
    caption,
  };
}

/** The file's name: the last segment of either separator style. */
export function fileNameOf(path: string): string {
  return path.split(/[\\/]/).pop() || path;
}
