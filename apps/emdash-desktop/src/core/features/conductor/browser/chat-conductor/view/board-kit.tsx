import { StateGlyph, type StateGlyphState } from '@emdash/ui/react/components';
import type { Transition } from 'framer-motion';
import { useLayoutEffect, useState, type CSSProperties, type PointerEvent } from 'react';
import { cn } from '@core/primitives/styling/browser/cn';

/**
 * Small pieces the board's parts share. Their looks that need keyframes or a mask live in the
 * app stylesheet under "Conductor board" (`cboard-*`).
 */

/** How things on the board move into place: quick, with a little give, and no bounce to wait out. */
export const BOARD_SPRING: Transition = { type: 'spring', stiffness: 420, damping: 36, mass: 0.9 };

/** A card arriving on the board and leaving it. */
export const BOARD_ENTER = {
  initial: { opacity: 0, y: 14, scale: 0.97 },
  animate: { opacity: 1, y: 0, scale: 1 },
  exit: { opacity: 0, scale: 0.95, transition: { duration: 0.16, ease: 'easeIn' } },
  transition: BOARD_SPRING,
} as const;

/** Moves a card's light to the pointer: `cboard-spot` reads the two custom properties. */
export function trackSpot(event: PointerEvent<HTMLElement>): void {
  const element = event.currentTarget;
  const rect = element.getBoundingClientRect();
  element.style.setProperty('--spot-x', `${Math.round(event.clientX - rect.left)}px`);
  element.style.setProperty('--spot-y', `${Math.round(event.clientY - rect.top)}px`);
}

/**
 * Tells the canvas's light where the pointer is, so the dots of the grid come up around it. The
 * two properties go on the light itself (`cboard-grid-light`), which has nothing under it.
 */
export function trackCanvas(event: PointerEvent<HTMLElement>, light: HTMLElement | null): void {
  if (!light) return;
  const rect = event.currentTarget.getBoundingClientRect();
  light.style.setProperty('--cboard-x', `${Math.round(event.clientX - rect.left)}px`);
  light.style.setProperty('--cboard-y', `${Math.round(event.clientY - rect.top)}px`);
}

/**
 * Whether an element is at least `minPx` wide, kept current as it resizes. It re-renders only
 * when the answer changes, so a pane being dragged does not redraw the board on every pixel.
 * Before the element is measured it answers `fallback`.
 */
export function useWidthAtLeast(
  element: HTMLElement | null,
  minPx: number,
  fallback = true
): boolean {
  const [wide, setWide] = useState(fallback);
  useLayoutEffect(() => {
    if (!element) return;
    setWide(element.getBoundingClientRect().width >= minPx);
    const observer = new ResizeObserver((entries) => {
      const entry = entries.at(-1);
      if (entry) setWide(entry.contentRect.width >= minPx);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [element, minPx]);
  return wide;
}

const PING_TONE: Partial<Record<StateGlyphState, string>> = {
  'needs-you': 'text-foreground',
  error: 'text-foreground-error',
  working: 'text-accent',
};

/**
 * The kit's state mark, with a ring that leaves it and fades when it comes to ask for the
 * developer: a few times, then the mark waits still. The ring is drawn round the 8px mark inside
 * the 12px slot, in the mark's own colour.
 */
export function PingGlyph({
  state,
  ping,
  className,
}: {
  state: StateGlyphState;
  ping: boolean;
  className?: string;
}) {
  return (
    <span
      // A new state is a new mark: its ring goes out again.
      key={ping ? state : 'still'}
      className={cn(
        'inline-flex shrink-0',
        ping && 'cboard-ping',
        ping && PING_TONE[state],
        className
      )}
      style={ping ? ({ '--cboard-ping-inset': '2px' } as CSSProperties) : undefined}
    >
      <StateGlyph state={state} size="sm" />
    </span>
  );
}
