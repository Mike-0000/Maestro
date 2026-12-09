import type { StateGlyphState } from '@emdash/ui/react/components';
import { cn } from '@core/primitives/styling/browser/cn';

export type BoardEmblemState = 'clear' | 'working' | 'asks' | 'loading';

/** How an agent's arc of the ring is inked, by its live mark. */
const ARC_TONE: Record<StateGlyphState, string> = {
  working: 'cboard-arc-live stroke-accent',
  'needs-you': 'stroke-foreground',
  error: 'stroke-foreground-error',
  unread: 'stroke-foreground/70',
  done: 'stroke-foreground/45',
  idle: 'stroke-foreground/20',
  'setting-up': 'stroke-foreground/20',
};

/** More agents than this and the ring is one line again: arcs that short say nothing. */
const MAX_ARCS = 12;
/** Degrees left open between two arcs. */
const ARC_GAP = 14;

/**
 * The mark of a board with nothing on it: a ring at the size of a headline with a tick in it.
 * The ring is made of the task's agents, one arc each in the tone of its live mark, and the arc
 * of an agent at work glows in the accent: the whole task at a glance, before a word is read.
 * Rings breathe out from it twice whenever the board's state or an agent's mark changes, and
 * then it is still: only work under way keeps moving. While the conductor itself works a dot
 * circles the ring. When the conductor waits on the developer with no card up, the tick gives
 * way to the filled "needs you" dot. Before the thread is read there is only the ring. Reduced
 * motion leaves it all still.
 */
export function BoardEmblem({
  state,
  marks = [],
  className,
}: {
  state: BoardEmblemState;
  /** The live mark of each of the task's agents, in the task's order. */
  marks?: readonly StateGlyphState[];
  className?: string;
}) {
  const working = state === 'working';
  const arcs = state !== 'loading' && marks.length > 1 && marks.length <= MAX_ARCS ? marks : null;
  const share = arcs ? 360 / arcs.length : 360;
  // The halos play a set number of times; a new key plays them again when something changed.
  const pulse = `${state}:${marks.join(',')}`;
  return (
    <span
      aria-hidden
      data-state={state}
      className={cn('relative flex size-36 shrink-0 items-center justify-center', className)}
    >
      {working && <span className="cboard-glow absolute -inset-8 rounded-full" />}
      <svg viewBox="0 0 128 128" fill="none" className="relative size-36 overflow-visible">
        <circle
          key={`halo-${pulse}`}
          className="cboard-halo stroke-foreground-passive"
          cx="64"
          cy="64"
          r="31"
        />
        <circle
          key={`halo-late-${pulse}`}
          className="cboard-halo stroke-foreground-passive [animation-delay:-2.6s]"
          cx="64"
          cy="64"
          r="31"
        />
        {arcs ? (
          arcs.map((mark, index) => (
            <circle
              key={index}
              className={cn('cboard-arc', ARC_TONE[mark])}
              cx="64"
              cy="64"
              r="31"
              pathLength={360}
              strokeWidth={2.5}
              strokeLinecap="round"
              strokeDasharray={`${share - ARC_GAP} ${360 - share + ARC_GAP}`}
              strokeDashoffset={-(index * share + ARC_GAP / 2)}
              transform="rotate(-90 64 64)"
              style={{ animationDelay: `${index * 90}ms` }}
            />
          ))
        ) : (
          <circle
            className={cn(
              'cboard-arc',
              marks.length === 1 && state !== 'loading'
                ? ARC_TONE[marks[0] ?? 'idle']
                : 'stroke-foreground/35'
            )}
            cx="64"
            cy="64"
            r="31"
            strokeWidth={marks.length === 1 ? 2.5 : 1.5}
          />
        )}
        {state === 'asks' && <circle cx="64" cy="64" r="8" className="fill-foreground" />}
        {(state === 'clear' || state === 'working') && (
          <path
            className="cboard-draw stroke-foreground [animation-delay:0.25s]"
            d="M51.5 64.9l8.7 8.4L76.9 54.9"
            pathLength={1}
            strokeWidth={2.25}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        )}
        {working && (
          <g className="cboard-orbit">
            <path
              d="M64 22A42 42 0 0 0 34.3 34.3"
              className="stroke-accent"
              strokeWidth={1.5}
              strokeLinecap="round"
              opacity={0.45}
            />
            <circle cx="64" cy="22" r="3" className="fill-accent" />
          </g>
        )}
      </svg>
    </span>
  );
}
