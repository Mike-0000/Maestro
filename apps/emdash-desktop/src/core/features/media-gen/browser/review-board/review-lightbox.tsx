import { Button, Dialog, Kbd, Toggle } from '@emdash/ui/react/primitives';
import { ChevronLeft, ChevronRight, X } from 'lucide-react';
import { observer } from 'mobx-react-lite';
import { useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { cn } from '@core/primitives/styling/browser/cn';
import type { ReviewItem } from '../../api/types';
import { MediaAsset, type ImageZoom, type VideoPlayerHandle } from './media-asset';
import type { ReviewBoardStore } from './review-board-store';
import { ItemComment, ItemDetails, itemTitle, VerdictButtons } from './review-tile';

type ReviewLightboxProps = {
  store: ReviewBoardStore;
  items: readonly ReviewItem[];
  /** The item shown, or null when the lightbox is closed. */
  index: number | null;
  onIndexChange: (index: number) => void;
  onClose: () => void;
};

/**
 * One item at full size over the window: the media on a sunken stage with previous and next
 * buttons at its edges, and the item's caption, verdict and comment beside it (below it in a
 * narrow window). Left and right arrows move between items, `,` and `.` step a video a frame,
 * Esc closes. The kit dialog traps focus and returns it to the tile on close.
 */
export const ReviewLightbox = observer(function ReviewLightbox({
  store,
  items,
  index,
  onIndexChange,
  onClose,
}: ReviewLightboxProps) {
  const open = index !== null && index >= 0 && index < items.length;
  const item = open ? items[index] : undefined;
  return (
    <Dialog.Root open={open} onOpenChange={(next) => !next && onClose()}>
      {item && index !== null ? (
        <LightboxContent
          store={store}
          items={items}
          item={item}
          index={index}
          onIndexChange={onIndexChange}
        />
      ) : null}
    </Dialog.Root>
  );
});

const LightboxContent = observer(function LightboxContent({
  store,
  items,
  item,
  index,
  onIndexChange,
}: {
  store: ReviewBoardStore;
  items: readonly ReviewItem[];
  item: ReviewItem;
  index: number;
  onIndexChange: (index: number) => void;
}) {
  const stageRef = useRef<HTMLDivElement>(null);
  const playerRef = useRef<VideoPlayerHandle>(null);
  const [zoom, setZoom] = useState<ImageZoom>('fit');
  const title = itemTitle(item, index);
  const count = items.length;
  const isVideo = item.kind === 'video';
  const hasPrevious = index > 0;
  const hasNext = index < count - 1;

  const move = (delta: -1 | 1) => {
    const next = index + delta;
    if (next < 0 || next >= count) return;
    onIndexChange(next);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const target = event.target;
    // Typing a comment and scrubbing a video keep their own keys.
    if (target instanceof HTMLTextAreaElement || target instanceof HTMLInputElement) return;
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault();
      move(event.key === 'ArrowLeft' ? -1 : 1);
    } else if (isVideo && (event.key === ',' || event.key === '.')) {
      event.preventDefault();
      playerRef.current?.stepFrame(event.key === '.' ? 1 : -1);
    }
  };

  return (
    <Dialog.Content
      size="full"
      aria-label={`${title}, ${index + 1} of ${count}`}
      initialFocus={stageRef}
      onKeyDown={onKeyDown}
      className="@container/lightbox"
    >
      <header className="flex h-11 shrink-0 items-center gap-3 pr-2 pl-4">
        <Dialog.Title className="min-w-0 truncate text-sm font-semibold text-foreground">
          {title}
        </Dialog.Title>
        <span className="shrink-0 text-tiny text-foreground-passive tabular-nums">
          {index + 1} of {count}
        </span>
        <div className="flex-1" />
        {!isVideo && !store.isMissing(item.id) ? (
          <Toggle
            size="xs"
            pressed={zoom === 'actual'}
            onPressedChange={(pressed) => setZoom(pressed ? 'actual' : 'fit')}
            aria-label="Actual size"
            title={zoom === 'actual' ? 'Fit to the window' : 'Show at 100%'}
            className="px-2 text-xs tabular-nums data-[pressed]:bg-surface-selected data-[pressed]:text-foreground"
          >
            100%
          </Toggle>
        ) : null}
        <Dialog.Close
          render={<Button variant="ghost" size="sm" icon aria-label="Close" title="Close (Esc)" />}
        >
          <X className="size-4" aria-hidden />
        </Dialog.Close>
      </header>

      <div className="flex min-h-0 flex-1 flex-col @[52rem]/lightbox:flex-row">
        <div
          ref={stageRef}
          tabIndex={-1}
          aria-label="Media"
          className="relative min-h-0 flex-1 bg-surface-sunken outline-none"
        >
          <MediaAsset
            key={item.id}
            store={store}
            item={item}
            variant="stage"
            zoom={zoom}
            playerRef={playerRef}
          />
          {count > 1 ? (
            <>
              <StageArrow
                side="left"
                label="Previous item"
                disabled={!hasPrevious}
                onClick={() => move(-1)}
              >
                <ChevronLeft className="size-4" aria-hidden />
              </StageArrow>
              <StageArrow
                side="right"
                label="Next item"
                disabled={!hasNext}
                onClick={() => move(1)}
              >
                <ChevronRight className="size-4" aria-hidden />
              </StageArrow>
            </>
          ) : null}
        </div>

        <aside
          aria-label="Feedback on this item"
          className="flex max-h-[40%] shrink-0 flex-col gap-3 overflow-y-auto px-4 pt-3 pb-4 @[52rem]/lightbox:max-h-none @[52rem]/lightbox:w-80 @[52rem]/lightbox:pt-1"
        >
          <div className="flex items-start gap-2">
            <div className="min-w-0 flex-1">
              {item.caption ? (
                <p className="text-sm whitespace-pre-wrap text-foreground-body">{item.caption}</p>
              ) : (
                <p className="text-sm text-foreground-passive">No caption</p>
              )}
            </div>
            <div className="-mr-1 flex shrink-0 items-center gap-0.5">
              <VerdictButtons store={store} itemId={item.id} title={title} size="sm" />
              <ItemDetails item={item} title={title} alwaysVisible />
            </div>
          </div>
          <ItemComment store={store} itemId={item.id} title={title} className="min-h-16" />
          <KeyHints video={isVideo} multiple={count > 1} />
        </aside>
      </div>
    </Dialog.Content>
  );
});

function StageArrow({
  side,
  label,
  disabled,
  onClick,
  children,
}: {
  side: 'left' | 'right';
  label: string;
  disabled: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <Button
      variant="ghost"
      size="sm"
      icon
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        // Above a video's control bar, so the two never overlap.
        'absolute top-1/2 -translate-y-1/2 rounded-full bg-surface-elevated/85 shadow-sm hover:bg-surface-elevated disabled:opacity-0',
        side === 'left' ? 'left-3' : 'right-3'
      )}
    >
      {children}
    </Button>
  );
}

function KeyHints({ video, multiple }: { video: boolean; multiple: boolean }) {
  return (
    <p className="mt-auto hidden flex-wrap items-center gap-x-3 gap-y-1 text-tiny text-foreground-passive @[52rem]/lightbox:flex">
      {multiple ? (
        <span className="inline-flex items-center gap-1">
          <Kbd>←</Kbd>
          <Kbd>→</Kbd> items
        </span>
      ) : null}
      {video ? (
        <span className="inline-flex items-center gap-1">
          <Kbd>,</Kbd>
          <Kbd>.</Kbd> frame
        </span>
      ) : null}
      <span className="inline-flex items-center gap-1">
        <Kbd>Esc</Kbd> close
      </span>
    </p>
  );
}
