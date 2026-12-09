import { StateGlyph } from '@emdash/ui/react/components';
import { Button } from '@emdash/ui/react/primitives';
import { motion } from 'framer-motion';
import { Check, CornerDownLeft, X } from 'lucide-react';
import { useEffect, useRef, useState, type Ref } from 'react';
import { cn } from '@core/primitives/styling/browser/cn';
import type { BoardCard } from '../../../api/chat-conductor/board';
import { BOARD_ENTER, trackSpot } from './board-kit';
import { InlineText } from './inline-text';
import { formatAge } from './vitals';

/**
 * The board's cards. A card draws itself from a handful of colours it holds as custom
 * properties (`cboard-card` in the app stylesheet, by `data-tone`): `paper` is the app's card,
 * and `ink` is its inverse, the page's ink as the sheet and its paper as the type. Ink is the
 * kit's "needs you" mark at the size of a card: the one thing on the board that waits on the
 * developer is filled, and everything else is outlined.
 */
type CardTone = 'ink' | 'paper';

/** The small mark that opens a card's first line, in the card's own colours. */
function CardMark({ kind }: { kind: 'asks' | 'warns' | 'settled' }) {
  if (kind === 'settled') {
    return (
      <span
        aria-hidden
        className="box-border block size-2 shrink-0 rounded-full border-[1.5px] border-(--card-passive)"
      />
    );
  }
  return (
    <span
      aria-hidden
      className={cn(
        'cboard-ping block size-2 shrink-0 rounded-full',
        kind === 'warns'
          ? 'bg-foreground-error text-foreground-error'
          : 'bg-(--card-fg) text-(--card-fg)'
      )}
    />
  );
}

function DismissButton({ onClick, className }: { onClick: () => void; className?: string }) {
  return (
    <button
      type="button"
      aria-label="Dismiss"
      title="Dismiss"
      onClick={onClick}
      className={cn(
        'flex size-6 items-center justify-center rounded-sm text-(--card-passive) opacity-60 transition-[opacity,background-color,color] duration-150 outline-none group-hover/card:opacity-100 hover:bg-(--card-well) hover:text-(--card-fg) focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring',
        className
      )}
    >
      <X aria-hidden className="size-3.5" />
    </button>
  );
}

/**
 * The developer's own words for a decision: one line, Enter sends. `collapsed` starts it as a
 * text action that opens the line, for a card that already has an answer.
 */
function ReplyField({
  placeholder,
  collapsed = false,
  onSend,
}: {
  placeholder: string;
  collapsed?: boolean;
  onSend: (text: string) => void;
}) {
  const [open, setOpen] = useState(!collapsed);
  const [text, setText] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  const opened = useRef(false);
  useEffect(() => {
    // Only a line the developer opened takes the focus; one that is there from the start waits.
    if (open && opened.current) inputRef.current?.focus();
  }, [open]);
  if (!open) {
    return (
      <Button
        type="button"
        variant="text"
        size="xs"
        className="self-start"
        onClick={() => {
          opened.current = true;
          setOpen(true);
        }}
      >
        Say more…
      </Button>
    );
  }
  return (
    <form
      className="flex h-9 min-w-0 items-center gap-1 rounded-lg border border-(--card-line) bg-(--card-field) pr-1 pl-3 transition-[border-color,box-shadow] duration-150 focus-within:border-(--card-fg) focus-within:ring-3 focus-within:ring-ring/30"
      onSubmit={(event) => {
        event.preventDefault();
        if (!text.trim()) return;
        onSend(text);
        setText('');
        if (collapsed) setOpen(false);
      }}
    >
      <input
        ref={inputRef}
        value={text}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Escape' && collapsed) setOpen(false);
        }}
        placeholder={placeholder}
        aria-label="Your answer"
        className="h-full min-w-0 flex-1 bg-transparent text-sm text-(--card-fg) outline-none placeholder:text-(--card-passive)"
      />
      <button
        type="submit"
        aria-label="Send answer"
        title="Send answer"
        disabled={!text.trim()}
        className="flex size-6 shrink-0 items-center justify-center rounded-sm text-(--card-muted) transition-[background-color,color,opacity] duration-150 outline-none hover:bg-(--card-well) hover:text-(--card-fg) focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-40"
      >
        <CornerDownLeft aria-hidden className="size-3.5" />
      </button>
    </form>
  );
}

/**
 * One answer to a decision, as a key to press: a whole row to hit, with a ring that fills under
 * the pointer the way the answer will be marked once it is given.
 */
function ChoiceKey({
  option,
  disabled,
  onPick,
}: {
  option: string;
  disabled: boolean;
  onPick: () => void;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onPick}
      className="cboard-key flex min-h-10 min-w-0 grow basis-[9.5rem] items-center gap-2.5 rounded-lg px-3.5 py-2 text-left text-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-(--card-bg) disabled:pointer-events-none"
    >
      <span aria-hidden className="cboard-key-mark" />
      <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{option}</span>
    </button>
  );
}

export interface NeedsYouCardProps {
  /** Set by the board's presence wrapper, which takes a leaving card out of the flow by it. */
  ref?: Ref<HTMLElement>;
  card: BoardCard;
  /** The first card on the board: the largest type, in ink while it waits. */
  hero: boolean;
  chatName: string | null;
  nowMs: number;
  /** The conductor can run a turn, so an answer has somewhere to go. */
  ready: boolean;
  /** The conductor is running a turn: an answered card shows it being picked up. */
  busy: boolean;
  /** The pointer is on this card's chat somewhere on the board. */
  hot: boolean;
  /** Changes when the board's arrangement does: cards glide to their new places only then. */
  layoutKey: string;
  className?: string;
  onAnswer: (answer: string) => void;
  onDismiss: () => void;
  onOpenChat: (() => void) | null;
  onHot: (on: boolean) => void;
}

/**
 * A card that waits on the developer. A decision is a small console: what is asked on one side,
 * the answers on the other as keys to press, and a line for an answer in their own words; in a
 * narrow card the keys go under the question. The first card on the board is the hero, set in
 * ink until it is answered. Once answered a card turns to paper, keeps the answer and shows the
 * conductor taking it on. An attention card is the same sheet with a hatched edge and nothing to
 * press.
 */
export function NeedsYouCard({
  ref,
  card,
  hero,
  chatName,
  nowMs,
  ready,
  busy,
  hot,
  layoutKey,
  className,
  onAnswer,
  onDismiss,
  onOpenChat,
  onHot,
}: NeedsYouCardProps) {
  const decision = card.kind === 'decision';
  const answered = Boolean(card.answer);
  const tone: CardTone = hero && !answered ? 'ink' : 'paper';
  const answers = decision && (answered || card.options.length > 0 || ready);
  // The key or the line the developer answers with goes away with the answer. The focus goes to
  // what they said, on the same card, instead of falling off the board.
  const answeredLine = useRef<HTMLParagraphElement>(null);
  const justAnswered = useRef(false);
  useEffect(() => {
    if (!justAnswered.current) return;
    justAnswered.current = false;
    answeredLine.current?.focus({ preventScroll: true });
  });
  const answer = (text: string) => {
    justAnswered.current = true;
    onAnswer(text);
  };
  return (
    <motion.article
      ref={ref}
      layout="position"
      layoutDependency={layoutKey}
      {...BOARD_ENTER}
      aria-label={`${decision ? 'Decision' : 'Attention'}: ${card.title}`}
      // Not a tab stop: the board sends the focus here when the card before it is dismissed.
      tabIndex={-1}
      data-board-card={card.key}
      data-tone={tone}
      data-hot={hot || undefined}
      data-answered={answered || undefined}
      onPointerMove={trackSpot}
      onPointerEnter={() => onHot(true)}
      onPointerLeave={() => onHot(false)}
      onFocus={() => onHot(true)}
      onBlur={() => onHot(false)}
      className={cn(
        'cboard-card cboard-spot group/card @container/card relative flex min-w-0 flex-col border shadow-sm outline-none focus-visible:ring-2 focus-visible:ring-ring',
        hero ? 'rounded-xl' : 'rounded-lg',
        className
      )}
    >
      {/* The beam goes round a few times and rests; a card the conductor put up again gets it again. */}
      {hero && !answered && <span key={card.updatedAt} aria-hidden className="cboard-beam" />}
      {!decision && (
        <span
          aria-hidden
          className="pointer-events-none absolute inset-0 overflow-hidden rounded-[inherit]"
        >
          <span className="cboard-hatch" />
        </span>
      )}
      <div
        className={cn(
          'relative grid flex-1 content-start gap-x-7 gap-y-5',
          // A card is as tall as what it says: the keys sit right under the question, or beside
          // it in a wide card, where they keep clear of the corner the dismiss button is in.
          hero ? 'p-5 @min-[34rem]/card:p-7 @min-[34rem]/card:pr-12' : 'p-4',
          !decision && (hero ? 'pl-7 @min-[34rem]/card:pl-9' : 'pl-6'),
          answers &&
            '@min-[34rem]/card:grid-cols-[minmax(0,1fr)_minmax(11rem,15rem)] @min-[34rem]/card:items-center'
        )}
      >
        <div className="min-w-0">
          <div className="flex min-w-0 items-center gap-2 pr-7 text-xs text-(--card-muted)">
            <CardMark kind={answered ? 'settled' : decision ? 'asks' : 'warns'} />
            <span className="shrink-0 font-medium text-(--card-fg)">
              {decision ? 'Decision' : 'Heads up'}
            </span>
            {chatName && (
              <>
                <span aria-hidden className="text-(--card-passive)">
                  ·
                </span>
                {onOpenChat ? (
                  <button
                    type="button"
                    onClick={onOpenChat}
                    title={`Open ${chatName}`}
                    className="min-w-0 truncate rounded-sm underline-offset-2 outline-none hover:text-(--card-fg) hover:underline focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    {chatName}
                  </button>
                ) : (
                  <span className="min-w-0 truncate">{chatName}</span>
                )}
              </>
            )}
            <span aria-hidden className="text-(--card-passive)">
              ·
            </span>
            <span className="shrink-0 text-(--card-passive) tabular-nums">
              {formatAge(card.updatedAt, nowMs)}
            </span>
          </div>
          <h3
            className={cn(
              'mt-2.5 text-pretty select-text',
              answered ? 'text-(--card-muted)' : 'text-(--card-fg)',
              hero ? 'cboard-question' : 'text-base font-semibold'
            )}
          >
            <InlineText text={card.title} />
          </h3>
          {card.body && (
            <p
              className={cn(
                'max-w-[68ch] text-pretty text-(--card-body) select-text',
                hero ? 'mt-2 text-base' : 'mt-1.5 text-sm'
              )}
            >
              <InlineText text={card.body} />
            </p>
          )}
        </div>
        {answers && (
          <div className="flex min-w-0 flex-col justify-center gap-2 @min-[34rem]/card:self-stretch @min-[34rem]/card:border-l @min-[34rem]/card:border-dashed @min-[34rem]/card:border-(--card-line) @min-[34rem]/card:pl-7">
            {answered ? (
              <>
                <p
                  ref={answeredLine}
                  tabIndex={-1}
                  className="flex min-w-0 items-start gap-2 rounded-sm text-sm text-(--card-muted) outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-(--card-bg)"
                >
                  <span
                    aria-hidden
                    className="mt-[0.2em] flex size-4 shrink-0 items-center justify-center rounded-full bg-(--card-fg) text-(--card-bg) motion-safe:animate-in motion-safe:duration-300 motion-safe:zoom-in-50"
                  >
                    <Check className="size-2.5" strokeWidth={3} />
                  </span>
                  <span className="min-w-0 [overflow-wrap:anywhere]">
                    You answered{' '}
                    <span className="font-medium text-(--card-fg)">“{card.answer}”</span>
                  </span>
                </p>
                <p className="flex items-center gap-2 pl-6 text-xs text-(--card-passive)">
                  {busy && <StateGlyph state="working" size="sm" />}
                  <span className={busy ? 'text-shimmer' : undefined}>The conductor is on it</span>
                </p>
                {ready && (
                  <div className="flex flex-col pl-6">
                    <ReplyField collapsed placeholder="Add to your answer" onSend={answer} />
                  </div>
                )}
              </>
            ) : (
              <>
                {card.options.length > 0 && (
                  <div className="flex flex-wrap gap-2">
                    {card.options.map((option) => (
                      <ChoiceKey
                        key={option}
                        option={option}
                        disabled={!ready}
                        onPick={() => answer(option)}
                      />
                    ))}
                  </div>
                )}
                {ready && (
                  <ReplyField
                    placeholder={card.options.length > 0 ? 'Or say it your way' : 'Your answer'}
                    onSend={answer}
                  />
                )}
              </>
            )}
          </div>
        )}
      </div>
      <DismissButton
        onClick={onDismiss}
        className={cn('absolute', hero ? 'top-3 right-3' : 'top-2.5 right-2.5')}
      />
    </motion.article>
  );
}

export interface UpdateNoteProps {
  ref?: Ref<HTMLElement>;
  card: BoardCard;
  chatName: string | null;
  nowMs: number;
  hot: boolean;
  layoutKey: string;
  className?: string;
  onDismiss: () => void;
  onHot: (on: boolean) => void;
}

/** A short note on where things stand: a small slip on the board, which the conductor removes. */
export function UpdateNote({
  ref,
  card,
  chatName,
  nowMs,
  hot,
  layoutKey,
  className,
  onDismiss,
  onHot,
}: UpdateNoteProps) {
  return (
    <motion.article
      ref={ref}
      layout="position"
      layoutDependency={layoutKey}
      {...BOARD_ENTER}
      aria-label={`Update: ${card.title}`}
      // Not a tab stop: the board sends the focus here when the card before it is dismissed.
      tabIndex={-1}
      data-board-card={card.key}
      data-tone="paper"
      data-hot={hot || undefined}
      onPointerMove={trackSpot}
      onPointerEnter={() => onHot(true)}
      onPointerLeave={() => onHot(false)}
      onFocus={() => onHot(true)}
      onBlur={() => onHot(false)}
      className={cn(
        'cboard-card cboard-spot group/card relative min-w-0 rounded-lg border px-3.5 py-3 shadow-sm outline-none focus-visible:ring-2 focus-visible:ring-ring',
        className
      )}
    >
      <div className="relative flex items-start gap-2.5 pr-6">
        <StateGlyph state="done" size="sm" className="mt-[0.3em] shrink-0" />
        <div className="min-w-0 flex-1">
          <p className="text-sm text-pretty text-foreground select-text">
            <InlineText text={card.title} />
          </p>
          {card.body && (
            <p className="mt-0.5 text-sm text-pretty text-foreground-muted select-text">
              <InlineText text={card.body} />
            </p>
          )}
          <p className="mt-1.5 truncate text-tiny text-foreground-passive tabular-nums">
            {chatName ? `${chatName} · ` : ''}
            {formatAge(card.updatedAt, nowMs)}
          </p>
        </div>
      </div>
      <DismissButton onClick={onDismiss} className="absolute top-1.5 right-1.5" />
    </motion.article>
  );
}
