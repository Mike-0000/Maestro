import { NodeResizer, useStore, type NodeProps } from '@xyflow/react';
import { BookOpenText, FilePen, Maximize2, X } from 'lucide-react';
import { observer } from 'mobx-react-lite';
import type { DocTileEntry } from '@core/features/canvas/api/browser/stores/canvas-store';
import { WorkspaceFileEditor } from '@core/features/editor/contributions/browser/workspace-file-editor/workspace-file-editor';
import { confirmCloseWorkspaceFile } from '@core/features/editor/contributions/browser/workspace-file-editor/workspace-file-host';
import { MarkdownDocView } from '@core/features/markdown-viewer/contributions/browser/markdown-doc-view';
import { cn } from '@core/primitives/styling/browser/cn';
import { BROWSER_TILE_HEADER, zoomBand } from '../../api/canvas-model';
import { minSizeOf } from '../../api/canvas-regions';
import { getCanvasStore } from '../../contributions/browser/app-stores';
import { RESIZE_HANDLE_CLASS, WINDOW_ACTIONS, WINDOW_FRAME, WINDOW_HEADER } from '../canvas-styles';
import { TileIconButton } from './tile-icon-button';

export type DocTileData = { tileId: string };

/**
 * A file as a window on the canvas, under a header that names the file and the task it came from:
 * a Markdown file in the read-only viewer, or (kind `file`) a text file in an editor the developer
 * can change and save. It moves, resizes, joins regions and goes on the stage like any other
 * window.
 */
export const DocTileNode = observer(function DocTileNode({ data, selected }: NodeProps) {
  const { tileId } = data as DocTileData;
  const store = getCanvasStore();
  const entry = store.docEntries.find((candidate) => candidate.tileId === tileId);
  // Zoom bands, not raw zoom, so panning does not re-render every window per frame. Far out, the
  // content is unreadable: the window shows its title instead.
  const band = useStore((state) => zoomBand(state.transform[2]));
  const glyph = band === 'glyph';
  if (!entry) return null;
  const focused = store.focusedTileId === tileId;
  const min = minSizeOf(tileId);
  const Icon = docIcon(entry);

  return (
    <div
      className={cn(WINDOW_FRAME, focused && 'border-ring')}
      onPointerDownCapture={() => store.focusTile(tileId)}
    >
      <NodeResizer
        isVisible={selected && !glyph}
        minWidth={min.w}
        minHeight={min.h}
        handleClassName={RESIZE_HANDLE_CLASS}
        onResizeEnd={(_event, params) =>
          store.resizeTile(tileId, { x: params.x, y: params.y, w: params.width, h: params.height })
        }
      />
      <DocTileHeader entry={entry} glyph={glyph} />
      {glyph ? (
        <div className="flex min-h-0 flex-1 items-center justify-center gap-4 px-6 text-3xl text-foreground-muted">
          <Icon className="size-10 shrink-0" />
          <span className="truncate">{entry.title}</span>
        </div>
      ) : entry.kind === 'file' ? (
        // Like the viewer's body: selecting, scrolling and the toolbar never drag or pan the board.
        <div className="nodrag nowheel relative min-h-0 flex-1 cursor-auto">
          <WorkspaceFileEditor
            key={`${entry.workspaceId}:${entry.path}`}
            projectId={entry.projectId}
            workspaceId={entry.workspaceId}
            taskId={entry.taskId}
            path={entry.path}
            // On the stage its pane takes the request; the board's window would steal the focus.
            reveal={store.isStaged(tileId) ? undefined : store.docReveals.get(entry.docId)}
            onRevealed={(id) => store.docRevealed(entry.docId, id)}
          />
          {band !== 'interactive' && (
            // Monaco cannot map the pointer under the board's scale: a click brings the window to
            // 100 % first, as an agent terminal does.
            <button
              type="button"
              aria-label="Edit this file"
              className="absolute inset-0 z-10 cursor-zoom-in bg-transparent"
              onClick={() => store.requestFocus(tileId)}
            />
          )}
        </div>
      ) : (
        // The document scrolls and its text selects: neither pans the board nor drags the window.
        <div className="nodrag nowheel min-h-0 flex-1 cursor-auto select-text">
          <MarkdownDocView key={`${entry.workspaceId}:${entry.path}`} doc={entry} />
        </div>
      )}
    </div>
  );
});

function docIcon(entry: Pick<DocTileEntry, 'kind'>) {
  return entry.kind === 'file' ? FilePen : BookOpenText;
}

/**
 * Closes a document window. An editor with unsaved edits asks first (save, discard, or keep the
 * window); everything else closes at once.
 */
export async function closeDocWindow(entry: DocTileEntry): Promise<void> {
  if (entry.kind === 'file' && !(await confirmCloseWorkspaceFile(entry))) return;
  getCanvasStore().closeDoc(entry.docId);
}

function DocTileHeader({ entry, glyph }: { entry: DocTileEntry; glyph: boolean }) {
  const store = getCanvasStore();
  const Icon = docIcon(entry);
  const editing = entry.kind === 'file';
  return (
    <div
      className={cn(WINDOW_HEADER, glyph ? 'h-16 gap-3 px-4' : 'pr-1.5 pl-3')}
      style={glyph ? undefined : { height: BROWSER_TILE_HEADER }}
    >
      <Icon className={cn('shrink-0 text-foreground-passive', glyph ? 'size-7' : 'size-3.5')} />
      <span
        className={cn(
          'min-w-0 truncate text-foreground',
          glyph ? 'text-2xl font-medium' : 'text-xs'
        )}
        title={entry.path}
      >
        {entry.title}
      </span>
      {!glyph && (
        <span className="min-w-0 truncate text-tiny text-foreground-passive">{entry.taskName}</span>
      )}
      <span className="flex-1" />
      {!glyph && (
        <span className={WINDOW_ACTIONS}>
          <TileIconButton
            label={editing ? 'Edit at full size' : 'Read at full size'}
            onClick={() => store.enterStage({ kind: 'solo', tileId: entry.tileId })}
          >
            <Maximize2 className="size-3.5" />
          </TileIconButton>
          <TileIconButton
            label={editing ? 'Close this file' : 'Close this document'}
            onClick={() => void closeDocWindow(entry)}
          >
            <X className="size-3.5" />
          </TileIconButton>
        </span>
      )}
    </div>
  );
}
