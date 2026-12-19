import { Button, Spinner, Tooltip } from '@emdash/ui/react/primitives';
import { Camera, ImageOff, X } from 'lucide-react';
import { observer } from 'mobx-react-lite';
import { useEffect, useState, type RefObject } from 'react';
import { MAX_VIEWS_PER_ITEM, type ViewPin } from '../../api/types';
import type { ModelViewerHandle } from '../model-viewer/types';
import type { ReviewBoardStore } from './review-board-store';

type PinnedViewsProps = {
  store: ReviewBoardStore;
  itemId: string;
  /** The item's title, for the accessible names of its views. */
  title: string;
  viewerRef: RefObject<ModelViewerHandle | null>;
};

/**
 * Camera views of a 3D model the developer pinned to their feedback, under the item's comment in
 * the lightbox: "Pin this view" saves a snapshot of the viewer with the camera's position, and
 * each pinned view shows as a thumbnail that can be removed. The agent receives the snapshot
 * path and the camera in glTF and Blender coordinates. Read-only boards show the views alone.
 */
export const PinnedViews = observer(function PinnedViews({
  store,
  itemId,
  title,
  viewerRef,
}: PinnedViewsProps) {
  const views = store.itemViews(itemId);
  const readOnly = store.readOnly;
  const [capturing, setCapturing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const saving = capturing || store.pinningItem === itemId;
  const atLimit = views.length >= MAX_VIEWS_PER_ITEM;

  if (readOnly && views.length === 0) return null;

  const pin = async () => {
    const viewer = viewerRef.current;
    if (!viewer) {
      setError('The 3D viewer is still opening. Try again in a moment.');
      return;
    }
    setError(null);
    setCapturing(true);
    try {
      const capture = await viewer.captureView();
      setError(await store.pinView(itemId, capture));
    } catch (failure: unknown) {
      setError(
        failure instanceof Error && failure.message
          ? failure.message
          : 'The view could not be captured.'
      );
    } finally {
      setCapturing(false);
    }
  };

  return (
    <section aria-label={`Pinned views of ${title}`} className="flex flex-col gap-2">
      {readOnly ? (
        <span className="text-xs text-foreground-muted">Pinned views</span>
      ) : (
        <div className="flex items-center gap-2">
          <Tooltip.Root>
            <Tooltip.Trigger
              render={
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={saving || atLimit}
                  onClick={() => void pin()}
                />
              }
            >
              {saving ? (
                <Spinner size="sm" aria-hidden />
              ) : (
                <Camera className="size-3.5" aria-hidden />
              )}
              {saving ? 'Pinning…' : 'Pin this view'}
            </Tooltip.Trigger>
            <Tooltip.Content className="max-w-64">
              Saves a snapshot and the camera position into your feedback, so the agent can see what
              you mean
            </Tooltip.Content>
          </Tooltip.Root>
          {views.length > 0 ? (
            <span className="text-tiny text-foreground-passive tabular-nums">
              {views.length} of {MAX_VIEWS_PER_ITEM}
            </span>
          ) : null}
        </div>
      )}
      {error ? (
        <p role="alert" className="text-xs text-foreground-error">
          {error}
        </p>
      ) : null}
      {views.length > 0 ? (
        <ul className="grid grid-cols-3 gap-2">
          {views.map((view, index) => (
            <ViewChip
              key={view.snapshot}
              store={store}
              view={view}
              index={index}
              onRemove={readOnly ? undefined : () => store.removeView(itemId, index)}
            />
          ))}
        </ul>
      ) : null}
    </section>
  );
});

const ViewChip = observer(function ViewChip({
  store,
  view,
  index,
  onRemove,
}: {
  store: ReviewBoardStore;
  view: ViewPin;
  index: number;
  onRemove?: () => void;
}) {
  const state = store.asset(view.snapshot);
  const name = `View ${index + 1}`;

  useEffect(() => {
    store.loadAsset(view.snapshot);
  }, [store, view.snapshot]);

  return (
    <li className="group/view relative flex min-w-0 flex-col gap-1" data-pinned-view={index}>
      <div className="flex aspect-[4/3] items-center justify-center overflow-hidden rounded-md bg-surface-sunken">
        {state?.status === 'ready' ? (
          <img
            src={state.url}
            alt={name}
            draggable={false}
            className="size-full object-cover select-none"
          />
        ) : state?.status === 'error' ? (
          <ImageOff className="size-4 text-foreground-passive" aria-label={state.message} />
        ) : (
          <Spinner size="sm" aria-label="Loading" />
        )}
      </div>
      <span className="truncate text-tiny text-foreground-passive" title={view.snapshot}>
        {name}
      </span>
      {onRemove ? (
        <Button
          variant="ghost"
          size="xs"
          icon
          aria-label={`Remove ${name.toLowerCase()}`}
          title="Remove"
          onClick={onRemove}
          className="absolute top-1 right-1 size-5 rounded-full bg-surface-elevated/85 opacity-0 shadow-sm transition-opacity group-hover/view:opacity-100 hover:bg-surface-elevated focus-visible:opacity-100"
        >
          <X className="size-3" aria-hidden />
        </Button>
      ) : null}
    </li>
  );
});
