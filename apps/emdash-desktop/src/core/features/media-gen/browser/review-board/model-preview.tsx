import { Badge, Button, Spinner } from '@emdash/ui/react/primitives';
import { Box } from 'lucide-react';
import { observer } from 'mobx-react-lite';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { formatBytes } from '@core/primitives/formatting/browser/formatBytes';
import { cn } from '@core/primitives/styling/browser/cn';
import type { ReviewItem } from '../../api/types';
import type { ReviewBoardStore } from './review-board-store';

function plural(count: number, one: string, many: string): string {
  return `${count.toLocaleString()} ${count === 1 ? one : many}`;
}

/** "GLB · 84,312 triangles · 5 materials · 3 animations", from what the main process found. */
export function modelFacts(item: ReviewItem): string {
  const info = item.modelInfo;
  const format = (info?.format ?? (item.path.toLowerCase().endsWith('.gltf') ? 'gltf' : 'glb'))
    .toUpperCase()
    .replace('GLTF', 'glTF');
  if (!info) return format;
  const parts = [
    format,
    plural(info.triangles, 'triangle', 'triangles'),
    plural(info.materials, 'material', 'materials'),
  ];
  if (info.animations.length > 0)
    parts.push(plural(info.animations.length, 'animation', 'animations'));
  return parts.join(' · ');
}

type ModelPreviewProps = {
  store: ReviewBoardStore;
  item: ReviewItem;
  /** `tile`: the tile's fixed box. `single`: the only item of a board, in a taller box. */
  variant: 'tile' | 'single';
  className?: string;
};

/**
 * A 3D model on the board: a still poster drawn once the tile scrolls into view, else a card
 * with the model's facts. Large models wait for "Render preview". The interactive viewer lives
 * only in the lightbox, so a board of models never holds more than one live 3D view.
 *
 * Controls here sit above the tile's open-large button (`relative z-10`), which covers the tile.
 */
export const ModelPreview = observer(function ModelPreview({
  store,
  item,
  variant,
  className,
}: ModelPreviewProps) {
  const boxRef = useRef<HTMLDivElement>(null);
  const poster = store.poster(item.path);
  const [broken, setBroken] = useState<string | null>(null);

  useEffect(() => {
    const box = boxRef.current;
    if (!box || typeof IntersectionObserver === 'undefined') {
      store.loadPoster(item);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          store.loadPoster(item);
          observer.disconnect();
        }
      },
      { rootMargin: '200px' }
    );
    observer.observe(box);
    return () => observer.disconnect();
  }, [store, item]);

  const title = item.label ?? item.caption ?? 'A 3D model';
  const showPoster = poster?.status === 'ready' && broken !== poster.url;

  let status: ReactNode = null;
  if (poster?.status === 'rendering') {
    status = <Spinner size="sm" aria-label="Drawing a preview" className="mt-1" />;
  } else if (poster?.status === 'skipped') {
    status = (
      <Button
        variant="text"
        size="xs"
        className="relative z-10 mt-1"
        onClick={() => store.loadPoster(item, { force: true })}
      >
        Render preview
      </Button>
    );
  } else if (poster?.status === 'error') {
    status = (
      <>
        <span className="line-clamp-2 max-w-full font-mono text-tiny break-all text-foreground-passive">
          {poster.message}
        </span>
        <Button
          variant="text"
          size="xs"
          className="relative z-10"
          onClick={() => store.loadPoster(item, { force: true })}
        >
          Try again
        </Button>
      </>
    );
  }

  return (
    <div
      ref={boxRef}
      className={cn(
        'relative size-full min-h-0 min-w-0 bg-surface-sunken',
        variant === 'single' && 'min-h-40',
        className
      )}
      data-poster-state={poster?.status ?? 'idle'}
    >
      {showPoster ? (
        <img
          src={poster.url}
          alt={title}
          draggable={false}
          onError={() => setBroken(poster.url)}
          className="size-full object-contain select-none"
        />
      ) : (
        <div className="flex size-full flex-col items-center justify-center gap-1.5 p-4 text-center">
          <Box className="size-6 text-foreground-passive" aria-hidden />
          <span className="text-sm text-foreground-muted">3D model</span>
          <span className="max-w-full truncate text-tiny text-foreground-passive tabular-nums">
            {modelFacts(item)}
            {item.bytes !== undefined ? ` · ${formatBytes(item.bytes)}` : null}
          </span>
          {status}
        </div>
      )}
      <Badge className="pointer-events-none absolute top-1.5 left-1.5 bg-surface-elevated/85 shadow-sm">
        3D
      </Badge>
    </div>
  );
});
