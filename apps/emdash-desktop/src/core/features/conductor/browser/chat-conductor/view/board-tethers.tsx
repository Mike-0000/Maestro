import { useLayoutEffect, useState } from 'react';

/** A card that waits on the developer, and the chat it is about. */
export type TetherLink = { cardKey: string; chatId: string };

type Tether = TetherLink & { d: string; x1: number; y1: number; x2: number; y2: number };

/** The curve from a card's foot down to its chat's note; null when the note is not below it. */
function tetherBetween(card: DOMRect, tile: DOMRect, origin: DOMRect, nth: number) {
  const inset = Math.min(16, tile.width / 4);
  // Lines to one note land side by side, towards its right, clear of the bar it stands on.
  const x2 = Math.max(tile.left + inset, tile.left + tile.width * 0.78 - nth * 10) - origin.left;
  const x1 = Math.min(Math.max(x2, card.left - origin.left + 28), card.right - origin.left - 28);
  const y1 = card.bottom - origin.top;
  const y2 = tile.top - origin.top;
  if (y2 - y1 < 12) return null;
  const pull = Math.max(20, (y2 - y1) * 0.5);
  const round = (value: number) => Math.round(value * 2) / 2;
  return {
    d: `M${round(x1)} ${round(y1)}C${round(x1)} ${round(y1 + pull)} ${round(x2)} ${round(y2 - pull)} ${round(x2)} ${round(y2)}`,
    x1: round(x1),
    y1: round(y1),
    x2: round(x2),
    y2: round(y2),
  };
}

function sameTethers(a: readonly Tether[], b: readonly Tether[]): boolean {
  return (
    a.length === b.length &&
    a.every((tether, index) => tether.cardKey === b[index]?.cardKey && tether.d === b[index]?.d)
  );
}

export interface BoardTethersProps {
  /** The canvas: the cards and notes are looked up in it and measured against it. */
  container: HTMLElement | null;
  /** The part of the canvas that scrolls, with the cards in it. */
  viewport: HTMLElement | null;
  links: readonly TetherLink[];
  /** The chat the pointer is on: its lines come forward. */
  hotChat: string | null;
  /** Changes when the board's arrangement does; the lines follow it to its new places. */
  layoutKey: string;
}

/**
 * A card whose foot is this near the stage's lower edge is fading out there, and so is a note
 * this near the foot of the band it scrolls in: no line from the one or to the other.
 */
const FADE_PX = 12;
/** How long the board takes to settle into a new arrangement; the lines follow it that long. */
const GLIDE_MS = 950;

/**
 * The thin lines that tie a card on the stage to the note of the chat it is about, so the board
 * reads as one picture: this decision is about that work, there. They are solid hairlines, so
 * they read as a wire across the board rather than one of the dashed bars or dotted staves they
 * cross; they run behind the cards and notes and come forward with their card and note under
 * the pointer. They are measured from the layout: frame by frame while the board moves into a
 * new arrangement, and again whenever it resizes or anything in it scrolls. A card that has
 * scrolled out of sight has no line, and neither has a note scrolled out of the score's band
 * (which the panel marks with `data-board-band`).
 */
export function BoardTethers({
  container,
  viewport,
  links,
  hotChat,
  layoutKey,
}: BoardTethersProps) {
  const [tethers, setTethers] = useState<readonly Tether[]>([]);
  const linksKey = links.map((link) => `${link.cardKey}>${link.chatId}`).join(',');

  useLayoutEffect(() => {
    if (!container || !viewport) return;
    const measure = () => {
      const origin = container.getBoundingClientRect();
      const sight = viewport.getBoundingClientRect();
      const perTile = new Map<string, number>();
      const next: Tether[] = [];
      for (const link of links) {
        const card = container.querySelector(`[data-board-card="${CSS.escape(link.cardKey)}"]`);
        const tile = container.querySelector(`[data-board-tile="${CSS.escape(link.chatId)}"]`);
        if (!card || !tile) continue;
        const from = card.getBoundingClientRect();
        if (from.bottom < sight.top + FADE_PX || from.bottom > sight.bottom - FADE_PX) continue;
        const to = tile.getBoundingClientRect();
        const band = tile.closest('[data-board-band]')?.getBoundingClientRect();
        if (band && (to.top < band.top || to.top > band.bottom - FADE_PX)) continue;
        const nth = perTile.get(link.chatId) ?? 0;
        const curve = tetherBetween(from, to, origin, nth);
        if (!curve) continue;
        perTile.set(link.chatId, nth + 1);
        next.push({ ...link, ...curve });
      }
      setTethers((current) => (sameTethers(current, next) ? current : next));
    };
    // Cards and notes glide to their places when the arrangement changes, and the lines go with
    // them frame by frame until all have arrived. Nothing is cleared first: a line with no
    // reason to move (an agent changing state under it) stays as it is instead of blinking.
    let frame = 0;
    let glide = 0;
    const until = performance.now() + GLIDE_MS;
    const step = () => {
      measure();
      glide = performance.now() < until ? window.requestAnimationFrame(step) : 0;
    };
    step();
    // From then on they follow the board as it resizes and as the stage or the band scrolls. A
    // scroll does not bubble, so it is caught on its way down to whichever of the two it is.
    const follow = () => {
      if (frame !== 0) return;
      frame = window.requestAnimationFrame(() => {
        frame = 0;
        measure();
      });
    };
    const observer = new ResizeObserver(follow);
    observer.observe(container);
    observer.observe(viewport);
    container.addEventListener('scroll', follow, { passive: true, capture: true });
    return () => {
      window.cancelAnimationFrame(frame);
      window.cancelAnimationFrame(glide);
      observer.disconnect();
      container.removeEventListener('scroll', follow, { capture: true });
    };
    // `links` is read through its key: the array is rebuilt on every render.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [container, viewport, linksKey, layoutKey]);

  if (tethers.length === 0) return null;
  return (
    <svg
      aria-hidden
      className="pointer-events-none absolute inset-0 -z-1 size-full overflow-visible"
      fill="none"
    >
      {tethers.map((tether) => (
        <g
          key={`${tether.cardKey}>${tether.chatId}`}
          data-hot={hotChat === tether.chatId || undefined}
          className="cboard-tether text-foreground/35 transition-colors duration-200 data-[hot]:text-foreground"
        >
          <path d={tether.d} stroke="currentColor" strokeWidth={1} strokeLinecap="round" />
          <circle cx={tether.x1} cy={tether.y1} r={2.5} fill="currentColor" />
          <circle cx={tether.x2} cy={tether.y2} r={2.5} fill="currentColor" />
        </g>
      ))}
    </svg>
  );
}
