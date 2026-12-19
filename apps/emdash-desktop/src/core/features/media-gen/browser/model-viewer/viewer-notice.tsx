import { Spinner } from '@emdash/ui/react/primitives';
import { useEffect, useState, type ReactNode } from 'react';
import { formatBytes } from '@core/primitives/formatting/browser/formatBytes';
import { cn } from '@core/primitives/styling/browser/cn';
import type { ViewerStatus } from './types';

type LoadingPhase = Extract<ViewerStatus, { kind: 'loading' }>['phase'];

const PHASES: readonly { phase: LoadingPhase; text: string }[] = [
  { phase: 'reading', text: 'Reading the file' },
  { phase: 'decoding', text: 'Decoding meshes and textures' },
  { phase: 'uploading', text: 'Sending it to the graphics card' },
];

/** Shows something only after a short wait, so a fast load never flashes a spinner. */
export function useDelayedFlag(active: boolean, delayMs = 400): boolean {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    if (!active) {
      setVisible(false);
      return;
    }
    const timer = setTimeout(() => setVisible(true), delayMs);
    return () => clearTimeout(timer);
  }, [active, delayMs]);
  return visible;
}

/**
 * A small card in the middle of the stage for anything that replaces the model: an error, a lost
 * graphics context, or WebGL failing to start. The same quiet language as the board's
 * `MediaNotice` (passive glyph, muted title, detail under it, text actions), lifted onto the
 * elevated surface because it sits over the viewport rather than replacing a tile.
 */
export function ViewerNotice({
  icon,
  title,
  detail,
  actions,
  className,
}: {
  icon: ReactNode;
  title: string;
  detail?: string;
  actions?: ReactNode;
  className?: string;
}) {
  return (
    <div
      role="alert"
      className={cn(
        'surface-elevated flex w-full max-w-sm flex-col items-center gap-1.5 rounded-lg border border-border-subtle bg-surface/95 px-5 py-4 text-center shadow-sm',
        className
      )}
    >
      <span className="text-foreground-passive">{icon}</span>
      <span className="text-sm text-foreground">{title}</span>
      {detail ? (
        <span className="line-clamp-4 max-w-full text-xs break-words text-foreground-muted">
          {detail}
        </span>
      ) : null}
      {actions ? (
        <div className="mt-1.5 flex flex-wrap items-center justify-center gap-x-5 gap-y-1">
          {actions}
        </div>
      ) : null}
    </div>
  );
}

/**
 * The loading state: which of the three phases the engine is in, the file name and its size.
 * Large files take seconds in each phase, so the steps show that something is moving even
 * without a byte count from the engine.
 */
export function ViewerLoading({
  phase,
  name,
  bytes,
}: {
  phase: LoadingPhase;
  name: string;
  bytes: number;
}) {
  const current = Math.max(
    0,
    PHASES.findIndex((entry) => entry.phase === phase)
  );
  const text = PHASES[current]?.text ?? 'Loading';
  return (
    <div
      role="status"
      aria-live="polite"
      className="surface-elevated flex w-full max-w-xs flex-col items-center gap-2.5 rounded-lg border border-border-subtle bg-surface/95 px-5 py-4 text-center shadow-sm"
    >
      <Spinner size="sm" aria-hidden />
      <div className="flex max-w-full min-w-0 flex-col items-center gap-0.5">
        <span className="text-sm text-foreground">{text}</span>
        <span className="flex max-w-full min-w-0 items-baseline gap-1.5 text-tiny text-foreground-passive">
          <span className="truncate font-mono">{name}</span>
          {bytes > 0 ? <span className="shrink-0 tabular-nums">{formatBytes(bytes)}</span> : null}
        </span>
      </div>
      <div
        className="flex items-center gap-1"
        aria-label={`Step ${current + 1} of ${PHASES.length}`}
        role="img"
      >
        {PHASES.map((entry, index) => (
          <span
            key={entry.phase}
            className={cn(
              'h-1 w-6 rounded-full',
              index < current && 'bg-foreground-muted',
              index === current && 'bg-foreground-muted motion-safe:animate-pulse',
              index > current && 'bg-border'
            )}
          />
        ))}
      </div>
    </div>
  );
}
