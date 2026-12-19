import { FactGrid } from '@emdash/ui/react/patterns';
import { Button, Popover, Textarea, Toggle, toast } from '@emdash/ui/react/primitives';
import { Info, Maximize2, ThumbsDown, ThumbsUp } from 'lucide-react';
import { observer } from 'mobx-react-lite';
import { formatBytes } from '@core/primitives/formatting/browser/formatBytes';
import { cn } from '@core/primitives/styling/browser/cn';
import type { ReviewItem } from '../../api/types';
import { MediaAsset } from './media-asset';
import { modelFacts } from './model-preview';
import { ITEM_COMMENT_MAX, type ReviewBoardStore, type Verdict } from './review-board-store';

/** How the board lays its tiles out: one item large, two side by side, or a grid. */
export type TileLayout = 'single' | 'pair' | 'grid';

/** The words an item goes by: its label, else its file name. */
export function itemTitle(item: ReviewItem, index: number): string {
  if (item.label?.trim()) return item.label.trim();
  const name = item.path.split(/[\\/]/u).pop();
  return name || `Item ${index + 1}`;
}

type ReviewTileProps = {
  store: ReviewBoardStore;
  item: ReviewItem;
  index: number;
  layout: TileLayout;
  onOpen: (index: number) => void;
};

/**
 * One item of a review board: the media, its label and caption, the verdict pair and a comment.
 * The feedback controls stay quiet (passive glyphs, a borderless comment line) so a board that is
 * only being looked at reads as a gallery; they come up to full strength on hover and focus.
 */
export const ReviewTile = observer(function ReviewTile({
  store,
  item,
  index,
  layout,
  onOpen,
}: ReviewTileProps) {
  const title = itemTitle(item, index);
  const single = layout === 'single';
  const isVideo = item.kind === 'video';
  const isModel = item.kind === 'model';
  const missing = store.isMissing(item.id);

  return (
    <article
      aria-label={title}
      data-review-item={item.id}
      className="group/tile flex min-w-0 flex-col overflow-hidden rounded-lg bg-surface-emphasis"
    >
      {/* Overflow clipped: an aspect-ratio box otherwise grows to fit a tall image. */}
      <div className={cn('relative', single ? undefined : 'aspect-[4/3] min-h-0 overflow-hidden')}>
        {isModel && !missing ? (
          <>
            <MediaAsset store={store} item={item} variant={single ? 'single' : 'tile'} lazy />
            {/* Over the preview rather than around it: the preview has buttons of its own. */}
            <button
              type="button"
              aria-label={`Open ${title} large`}
              onClick={() => onOpen(index)}
              className="absolute inset-0 cursor-zoom-in outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
            />
          </>
        ) : isVideo && !missing ? (
          <>
            <MediaAsset store={store} item={item} variant={single ? 'single' : 'tile'} lazy />
            <Button
              variant="ghost"
              size="xs"
              icon
              aria-label={`Open ${title} large`}
              title="Open large"
              onClick={() => onOpen(index)}
              className="absolute top-1.5 right-1.5 bg-surface-elevated/85 opacity-0 transition-opacity group-hover/tile:opacity-100 hover:bg-surface-elevated focus-visible:opacity-100"
            >
              <Maximize2 className="size-3.5" />
            </Button>
          </>
        ) : (
          <button
            type="button"
            aria-label={`Open ${title} large`}
            onClick={() => onOpen(index)}
            className={cn(
              'block w-full cursor-zoom-in outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset',
              single ? undefined : 'h-full'
            )}
          >
            <MediaAsset store={store} item={item} variant={single ? 'single' : 'tile'} lazy />
          </button>
        )}
      </div>

      <div
        className={cn('flex flex-col gap-1.5', single ? 'px-4 pt-3 pb-3' : 'px-3 pt-2.5 pb-2.5')}
      >
        <div className="flex items-start gap-2">
          <div className="min-w-0 flex-1 pt-0.5">
            <h3 className="truncate text-sm font-medium text-foreground" title={title}>
              {title}
            </h3>
            {item.caption ? (
              <p
                className={cn(
                  'text-xs text-foreground-muted',
                  single ? 'whitespace-pre-wrap' : 'line-clamp-2'
                )}
                title={single ? undefined : item.caption}
              >
                {item.caption}
              </p>
            ) : null}
          </div>
          <div className="-mr-1 flex shrink-0 items-center gap-0.5">
            <VerdictButtons store={store} itemId={item.id} title={title} />
            <ItemDetails item={item} title={title} />
          </div>
        </div>
        <ItemComment store={store} itemId={item.id} title={title} />
      </div>
    </article>
  );
});

const VERDICTS: readonly { value: Verdict; label: string; Icon: typeof ThumbsUp }[] = [
  { value: 'up', label: 'Like', Icon: ThumbsUp },
  { value: 'down', label: 'Dislike', Icon: ThumbsDown },
];

/**
 * The thumbs pair: mutually exclusive toggles, pressing the chosen one again clears it. A chosen
 * verdict fills its glyph and sits on the selected surface; colour stays neutral (house rule:
 * no green and red for state). Read-only boards keep the marks without the buttons.
 */
export const VerdictButtons = observer(function VerdictButtons({
  store,
  itemId,
  title,
  size = 'xs',
}: {
  store: ReviewBoardStore;
  itemId: string;
  title: string;
  size?: 'xs' | 'sm';
}) {
  const { verdict } = store.itemFeedback(itemId);
  const iconClass = size === 'sm' ? 'size-4' : 'size-3.5';

  if (store.readOnly) {
    const chosen = VERDICTS.find((entry) => entry.value === verdict);
    if (!chosen) return null;
    return (
      <span
        className="flex h-6 items-center px-1.5 text-foreground"
        title={chosen.value === 'up' ? 'Liked' : 'Disliked'}
      >
        <chosen.Icon className={iconClass} fill="currentColor" aria-hidden />
        <span className="sr-only">{chosen.value === 'up' ? 'Liked' : 'Disliked'}</span>
      </span>
    );
  }

  return (
    <div role="group" aria-label={`Verdict on ${title}`} className="flex items-center gap-0.5">
      {VERDICTS.map(({ value, label, Icon }) => {
        const pressed = verdict === value;
        return (
          <Toggle
            key={value}
            size={size}
            icon
            pressed={pressed}
            onPressedChange={() => store.setVerdict(itemId, value)}
            aria-label={`${label} ${title}`}
            title={label}
            className={cn(
              pressed && 'bg-surface-selected text-foreground hover:bg-surface-selected'
            )}
          >
            <Icon className={iconClass} fill={pressed ? 'currentColor' : 'none'} aria-hidden />
          </Toggle>
        );
      })}
    </div>
  );
});

/**
 * The comment on one item: a borderless line that grows with its text and shows its field
 * surface only on hover and focus. Read-only boards show the comment as text, or nothing.
 */
export const ItemComment = observer(function ItemComment({
  store,
  itemId,
  title,
  className,
}: {
  store: ReviewBoardStore;
  itemId: string;
  title: string;
  className?: string;
}) {
  const { comment } = store.itemFeedback(itemId);
  if (store.readOnly) {
    if (!comment) return null;
    return (
      <p
        className={cn(
          'border-l-2 border-border pl-2 text-sm whitespace-pre-wrap text-foreground-body',
          className
        )}
      >
        {comment}
      </p>
    );
  }
  return (
    <Textarea
      bare
      size="sm"
      rows={1}
      value={comment}
      maxLength={ITEM_COMMENT_MAX}
      placeholder="Add a comment"
      aria-label={`Comment on ${title}`}
      onChange={(event) => store.setComment(itemId, event.currentTarget.value)}
      className={cn(
        '-mx-1.5 max-h-40 min-h-7 resize-none rounded-md px-1.5 py-1 text-sm transition-colors',
        'hover:bg-surface-hover focus-visible:bg-surface focus-visible:ring-1 focus-visible:ring-ring',
        className
      )}
    />
  );
});

function count(value: number): string {
  return value.toLocaleString();
}

/** What the main process found in a 3D model when it was presented. */
function ModelFacts({ item }: { item: ReviewItem }) {
  const info = item.modelInfo;
  if (!info) {
    return <FactGrid.Row label="Format">{modelFacts(item)}</FactGrid.Row>;
  }
  return (
    <>
      <FactGrid.Row label="Format">{info.format === 'gltf' ? 'glTF' : 'GLB'}</FactGrid.Row>
      <FactGrid.Row label="Triangles">
        <span className="tabular-nums">{count(info.triangles)}</span>
      </FactGrid.Row>
      <FactGrid.Row label="Vertices">
        <span className="tabular-nums">{count(info.vertices)}</span>
      </FactGrid.Row>
      <FactGrid.Row label="Materials">
        <span className="tabular-nums">{count(info.materials)}</span>
      </FactGrid.Row>
      <FactGrid.Row label="Textures">
        <span className="tabular-nums">{count(info.textures)}</span>
      </FactGrid.Row>
      {info.animations.length > 0 ? (
        <FactGrid.Row label="Animations">{info.animations.join(', ')}</FactGrid.Row>
      ) : null}
      {info.variants.length > 0 ? (
        <FactGrid.Row label="Variants">{info.variants.join(', ')}</FactGrid.Row>
      ) : null}
    </>
  );
}

/** The item's provenance behind an info button: prompt, model, seed and the file path. */
export function ItemDetails({
  item,
  title,
  alwaysVisible = false,
}: {
  item: ReviewItem;
  title: string;
  alwaysVisible?: boolean;
}) {
  const copyPath = () => {
    void navigator.clipboard
      .writeText(item.path)
      .then(() => toast('Path copied'))
      .catch(() => toast.error('The path could not be copied'));
  };
  return (
    <Popover.Root>
      <Popover.Trigger
        render={
          <Button
            variant="ghost"
            size="xs"
            icon
            aria-label={`Details of ${title}`}
            title="Details"
            className={cn(
              !alwaysVisible &&
                'opacity-0 transition-opacity group-hover/tile:opacity-100 focus-visible:opacity-100 data-[popup-open]:opacity-100'
            )}
          />
        }
      >
        <Info className="size-3.5" aria-hidden />
      </Popover.Trigger>
      <Popover.Content align="end" className="flex w-80 flex-col gap-3 p-3">
        <FactGrid stackBelow="never" labelWidth={item.kind === 'model' ? '5rem' : '4rem'}>
          {item.prompt ? (
            <FactGrid.Row label="Prompt">
              <span className="block max-h-40 overflow-y-auto whitespace-pre-wrap">
                {item.prompt}
              </span>
            </FactGrid.Row>
          ) : null}
          {item.model ? <FactGrid.Row label="Model">{item.model}</FactGrid.Row> : null}
          {item.seed !== undefined ? (
            <FactGrid.Row label="Seed">
              <span className="tabular-nums">{item.seed}</span>
            </FactGrid.Row>
          ) : null}
          {item.kind === 'model' ? <ModelFacts item={item} /> : null}
          {item.bytes !== undefined ? (
            <FactGrid.Row label="Size">
              <span className="tabular-nums">{formatBytes(item.bytes)}</span>
            </FactGrid.Row>
          ) : null}
          <FactGrid.Row label="File">
            <span className="font-mono text-xs break-all">{item.path}</span>
          </FactGrid.Row>
        </FactGrid>
        <div className="flex justify-end">
          <Button variant="text" size="xs" onClick={copyPath}>
            Copy path
          </Button>
        </div>
      </Popover.Content>
    </Popover.Root>
  );
}
