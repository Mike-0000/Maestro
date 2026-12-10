import { Markdown } from '@emdash/ui/react/components';
import { Button } from '@emdash/ui/react/primitives';
import { AnimatePresence, motion, MotionConfig } from 'framer-motion';
import { X } from 'lucide-react';
import { observer } from 'mobx-react-lite';
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { settingsViewDef } from '@core/features/settings/contributions/views';
import { useMarkdownLinkOpener } from '@core/primitives/external-links/browser';
import { getNavigation } from '@core/primitives/navigation/browser/navigation-selectors';
import { cn } from '@core/primitives/styling/browser/cn';
import { sortedBoardNotes } from '../../api/chat-conductor/board';
import { useHudClearance } from '../hud/hud-clearance';
import { withoutImages } from './safe-markdown';
import type { ChatConductorSession } from './session';
import { NeedsYouCard, UpdateNote } from './view/board-cards';
import { BoardEmblem } from './view/board-emblem';
import { BOARD_SPRING, trackCanvas, useWidthAtLeast } from './view/board-kit';
import { BoardNotes } from './view/board-notes';
import { BoardScore } from './view/board-score';
import { BoardTethers } from './view/board-tethers';
import { buildBoardView, latestExchange, quietLine, type BoardRow } from './view/board-view';
import { composerPlaceholder } from './view/composer-placeholder';
import { ConductorComposer } from './view/conductor-composer';
import { ConductorStateGlyph } from './view/status-strip';
import { useNow } from './view/use-now';

const GUTTER = '[scrollbar-gutter:stable_both-edges]';
/** The board's column: the stage and the band under it share its width and its margins. */
const COLUMN = 'mx-auto w-full max-w-[78rem] px-[clamp(1rem,3.5%,2.5rem)]';

/** From this board width up, the score is ruled: a stave for every chat across the four bars. */
const RULED_MIN_PX = 860;

// The stage is a grid of twelve parts. In a narrow pane every card takes the row. Where there is
// room the hero (the first card that waits on the developer, or the clear board's emblem) stands
// on the left, and what else is up (the other cards that wait, then the notes) runs down a rail
// beside it. The rail holds a few; past that the rest tile the full width under both, so a busy
// board grows as a board and not as one long column. The hero is as tall as what it says, and
// the rail as tall as its cards: neither is stretched to match the other.
const HERO_ALONE = 'col-span-12';
const HERO_BESIDE =
  'col-span-12 @min-[52rem]/stage:col-span-7 @min-[52rem]/stage:[grid-row:span_var(--cboard-rail)] @min-[66rem]/stage:col-span-8';
const RAIL =
  'col-span-12 @min-[34rem]/stage:col-span-6 @min-[52rem]/stage:col-span-5 @min-[52rem]/stage:col-start-8 @min-[66rem]/stage:col-span-4 @min-[66rem]/stage:col-start-9';
const BELOW = 'col-span-12 @min-[34rem]/stage:col-span-6 @min-[66rem]/stage:col-span-4';
/** How many cards the rail holds beside the hero. */
const RAIL_HOLDS = 3;

/** The board coming up when the tab opens: one short rise, the line a beat after the stage. */
const INTRO = { duration: 0.4, ease: [0.22, 1, 0.36, 1] } as const;
/** The deck, the clear board or the notes leaving: quick, so what replaces them is not waited on. */
const SWAP_OUT = { duration: 0.14 } as const;

/** The chat the pointer is on, and the card that said so (null when it is on the chat's tile). */
type HotSpot = { chatId: string; cardKey: string | null };

function openConductorSettings(): void {
  getNavigation().navigate(settingsViewDef({ tab: 'chorus' }));
}

/**
 * A zone of the stage whose cards come and go. It is a region for assistive technology and lays
 * out nothing itself: its cards are cells of the stage's own grid. It stays until its last card
 * has finished leaving.
 */
function Zone({ label, count, children }: { label: string; count: number; children: ReactNode }) {
  const [present, setPresent] = useState(count > 0);
  if (count > 0 && !present) setPresent(true);
  if (!present) return null;
  return (
    <section aria-label={label} className="contents">
      <AnimatePresence
        mode="popLayout"
        initial={false}
        onExitComplete={() => {
          if (count === 0) setPresent(false);
        }}
      >
        {children}
      </AnimatePresence>
    </section>
  );
}

/** How tall the answer stands before it is opened up: a few paragraphs, not the whole board. */
const ANSWER_FOLDED = 'min(13rem, 30vh)';
/** Opened up: most of the pane, still leaving the composer and a strip of the board in view. */
const ANSWER_OPEN = 'min(44rem, 62vh)';

/** True while the element's content is taller than the element itself. */
function useOverflowing(element: HTMLElement | null): boolean {
  const [overflowing, setOverflowing] = useState(false);
  useEffect(() => {
    if (!element) return;
    const measure = () => setOverflowing(element.scrollHeight > element.clientHeight + 2);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    for (const child of Array.from(element.children)) observer.observe(child);
    return () => observer.disconnect();
  }, [element]);
  return overflowing;
}

/**
 * The developer's last message and the conductor's answer, over the composer for a while. A long
 * answer shows its start with a fade and opens up to most of the pane, scrolling inside, so it
 * can be read in full without leaving the board.
 */
const LatestExchange = observer(function LatestExchange({
  session,
  nowMs,
  onShowThread,
}: {
  session: ChatConductorSession;
  nowMs: number;
  onShowThread: () => void;
}) {
  const openLink = useMarkdownLinkOpener();
  const [hidden, setHidden] = useState<string | null>(null);
  const [openFor, setOpenFor] = useState<string | null>(null);
  const [answerBox, setAnswerBox] = useState<HTMLDivElement | null>(null);
  const overflowing = useOverflowing(answerBox);
  const exchange = latestExchange(session.entries, nowMs);
  if (!exchange || hidden === exchange.developer.id) return null;
  const last = exchange.replies.at(-1);
  // Opened for one answer only: the next one starts folded again.
  const open = last !== undefined && openFor === last.id;
  const canOpen = open || overflowing;
  return (
    <section
      aria-label="Your last message"
      className="mb-2 rounded-lg border border-border-subtle bg-surface-emphasis px-4 py-3 shadow-sm motion-safe:animate-in motion-safe:duration-300 motion-safe:fade-in motion-safe:slide-in-from-bottom-2"
    >
      <div className="flex items-start gap-2">
        <p
          className={cn(
            'min-w-0 flex-1 text-xs text-foreground-muted',
            open ? 'line-clamp-4 whitespace-pre-wrap' : 'truncate'
          )}
        >
          <span className="text-foreground-passive">You: </span>
          {exchange.developer.text}
        </p>
        <Button type="button" variant="text" size="xs" onClick={onShowThread}>
          Open chat
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="xs"
          icon
          aria-label="Hide"
          title="Hide"
          onClick={() => setHidden(exchange.developer.id)}
          className="-mt-0.5 -mr-1.5 shrink-0"
        >
          <X aria-hidden />
        </Button>
      </div>
      {last ? (
        <>
          <div
            ref={setAnswerBox}
            data-testid="conductor-answer"
            tabIndex={canOpen ? 0 : undefined}
            className={cn(
              'mt-2 overflow-y-auto text-sm leading-relaxed select-text focus-visible:outline-none motion-safe:transition-[max-height] motion-safe:duration-300 motion-safe:ease-out',
              last.kind === 'error' ? 'text-foreground-warning' : 'text-foreground-body'
            )}
            style={{
              maxHeight: open ? ANSWER_OPEN : ANSWER_FOLDED,
              // Folded with more below: the text fades out instead of stopping mid-line.
              maskImage:
                !open && overflowing
                  ? 'linear-gradient(to bottom, black calc(100% - 3rem), transparent)'
                  : undefined,
            }}
          >
            <div className="pr-1 pb-1">
              <Markdown content={withoutImages(last.text)} onOpenLink={openLink} />
            </div>
          </div>
          {canOpen && (
            <div className="mt-1.5 flex justify-center">
              <Button
                type="button"
                variant="text"
                size="xs"
                aria-expanded={open}
                onClick={() => {
                  setOpenFor(open ? null : last.id);
                  answerBox?.scrollTo({ top: 0 });
                }}
              >
                {open ? 'Show less' : 'Read the whole answer'}
              </Button>
            </div>
          )}
        </>
      ) : session.busy ? (
        <div className="mt-2 flex items-center gap-2 text-xs text-foreground-muted">
          <ConductorStateGlyph glyph="working" />
          <span className="text-shimmer">{session.activity ?? 'Working…'}</span>
        </div>
      ) : null}
    </section>
  );
});

export interface ConductorBoardPanelProps {
  session: ChatConductorSession;
  /** Chat conductors can run a turn. */
  ready: boolean;
  /** The setting is on; with `ready` false, a key is what is missing. */
  enabled: boolean;
  autoFocus: boolean;
  onFocus?: () => void;
  /** The task's chats, with their live state. */
  rows: readonly BoardRow[];
  /** The workspace's diff totals, shown with the work; nothing when it is clean. */
  diffStat?: ReactNode;
  /** Shows a chat's own tab (its agent). */
  onOpenChat: (chatId: string) => void;
  /** Switches the Conductor tab to the chat with the conductor. */
  onShowThread: () => void;
}

/**
 * A task's board: a canvas in two parts, over the composer.
 *
 * The stage holds what the conductor put up for the developer. The first card that waits on them
 * is the hero: a console set in ink (the kit's filled "needs you" mark, at the size of a card)
 * with its answers as keys to press. Beside it runs a rail with the other cards that wait and the
 * conductor's short notes. With nothing waiting the stage is one emblem (a ring made of the
 * task's agents) and one line.
 *
 * Under it is the score: a stave for every chat, ruled through the four bars work moves across
 * on its way out, with the work as a note on the bar it has reached. In a wide pane the score is
 * a band that stays put at the foot of the canvas, so where the work stands is in sight however
 * many cards are up, and the stage scrolls over it; in a narrow pane every chat is a tile with a
 * small stave of its own, after the stage in one column. While no work stands on any bar there
 * is no score at all: the chats wait on one dotted line at the foot.
 *
 * The conductor puts cards up and takes them down; the developer answers and dismisses. Cards
 * and notes move to their places rather than jump, the hero is tied to the note of the chat it
 * is about by a hairline, and a card and its chat light up together under the pointer.
 */
export const ConductorBoardPanel = observer(function ConductorBoardPanel({
  session,
  ready,
  enabled,
  autoFocus,
  onFocus,
  rows,
  diffStat,
  onOpenChat,
  onShowThread,
}: ConductorBoardPanelProps) {
  const [panel, setPanel] = useState<HTMLDivElement | null>(null);
  const [canvas, setCanvas] = useState<HTMLDivElement | null>(null);
  const [stage, setStage] = useState<HTMLDivElement | null>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const lightRef = useRef<HTMLDivElement>(null);
  const [hotSpot, setHotSpot] = useState<HotSpot | null>(null);
  const { board, busy, loaded, draft, images, status } = session;
  const view = buildBoardView(board, rows);
  // Notes are read at leisure, not waited on: a board with only notes is still clear.
  const notes = sortedBoardNotes(board.notes);
  // A card taken down under the pointer never sees the pointer leave: what it lit goes out
  // with it, instead of staying lit until the pointer finds something else.
  const hotChat =
    hotSpot !== null &&
    rows.some((row) => row.chatId === hotSpot.chatId) &&
    (hotSpot.cardKey === null ||
      view.needsYou.some((card) => card.key === hotSpot.cardKey) ||
      view.updates.some((card) => card.key === hotSpot.cardKey))
      ? hotSpot.chatId
      : null;
  const nowMs = useNow(15_000);
  const hudClearance = useHudClearance(panel);
  const ruled = useWidthAtLeast(panel, RULED_MIN_PX);
  const canSend = ready && loaded && (draft.trim().length > 0 || images.length > 0);
  const chatName = (chatId: string | null) =>
    chatId ? (rows.find((row) => row.chatId === chatId)?.name ?? null) : null;
  // The conductor waits on an answer it asked for in the thread only: the board must not say
  // that nothing needs the developer.
  const asksInThread = view.clear && loaded && status?.state === 'needs_you';
  const exchange = latestExchange(session.entries, nowMs);
  // What runs down the rail beside the hero: the other cards that wait, then the notes.
  const railCount = Math.max(0, view.needsYou.length - 1) + view.updates.length;
  const heroCell = railCount > 0 ? HERO_BESIDE : HERO_ALONE;
  const railRows = Math.min(RAIL_HOLDS, Math.max(1, railCount));
  // The hero spans the rail's rows. While everything beside it is on the rail, it also spans one
  // spare row after them: when the hero is the taller, that row takes up the difference, and the
  // rail's cards keep their even spacing instead of being spread out to the hero's height.
  const spareRow = railCount > 0 && railCount <= RAIL_HOLDS;
  /** The cell of the nth thing after the hero: on the rail, or under it once the rail is full. */
  const cellAfterHero = (nth: number) => (nth < RAIL_HOLDS ? RAIL : BELOW);
  // Things glide to a new place when the board's arrangement changes, not when the pane resizes.
  const layoutKey = [
    view.needsYou.map((card) => `${card.key}${card.answer ? '!' : ''}`).join(','),
    view.updates.map((card) => card.key).join(','),
    notes.map((note) => note.key).join(','),
    view.rows.map((row) => `${row.chatId}@${row.lane}`).join(','),
    ruled ? 'ruled' : 'tiles',
  ].join('|');

  // The hero is tied to the note of the chat it is about by a line, where the score is a band
  // under the stage; in a narrow pane the two are a long scroll apart and the line would be
  // noise. Cards on the rail light their chat up under the pointer instead: a line from there
  // would have to cross the board.
  const tethers = ruled
    ? view.needsYou
        .slice(0, 1)
        .flatMap((card) =>
          card.chatId !== null && rows.some((row) => row.chatId === card.chatId)
            ? [{ cardKey: card.key, chatId: card.chatId }]
            : []
        )
    : [];

  const score = view.rows.length > 0 && (
    <BoardScore
      lanes={view.lanes}
      rows={view.rows}
      ruled={ruled}
      hotChat={hotChat}
      diffStat={diffStat}
      onHot={(chatId) => setHotSpot(chatId ? { chatId, cardKey: null } : null)}
      onOpenChat={onOpenChat}
    />
  );

  useEffect(() => {
    if (autoFocus) composerRef.current?.focus({ preventScroll: true });
  }, [autoFocus, loaded, ready]);

  const send = () => {
    if (!canSend) return;
    session.send(draft, images);
    session.setDraft('');
    session.clearImages();
  };
  const hot = (chatId: string | null, cardKey: string) => (on: boolean) => {
    if (chatId) setHotSpot(on ? { chatId, cardKey } : null);
  };
  /**
   * Takes a card down. If the focus was on it (its dismiss button was pressed), the focus moves
   * to the card after it, or the one before, or the composer once the board is empty, instead
   * of falling off the board with the card.
   */
  const dismiss = (key: string) => {
    const cards = [...view.needsYou, ...view.updates];
    const at = cards.findIndex((card) => card.key === key);
    const heir = cards[at + 1] ?? cards[at - 1];
    const find = (cardKey: string) =>
      panel?.querySelector<HTMLElement>(`[data-board-card="${CSS.escape(cardKey)}"]`) ?? null;
    const held = find(key)?.contains(document.activeElement) ?? false;
    session.dismissCard(key);
    if (!held) return;
    const next = (heir && find(heir.key)) ?? composerRef.current;
    next?.focus({ preventScroll: true });
    // A composer that is switched off cannot take it: the board itself does.
    if (document.activeElement !== next) panel?.focus({ preventScroll: true });
  };
  /** Where the focus goes when the last note it was on is done: the composer, or the board. */
  const focusComposer = () => {
    composerRef.current?.focus({ preventScroll: true });
    if (document.activeElement !== composerRef.current) panel?.focus({ preventScroll: true });
  };

  return (
    <MotionConfig reducedMotion="user" transition={BOARD_SPRING}>
      <div
        ref={setPanel}
        // Not a tab stop: the last place the focus can go when a dismissed card held it.
        tabIndex={-1}
        className="@container/board flex h-full min-h-0 flex-col outline-none"
        onFocus={onFocus}
        data-testid="conductor-board"
      >
        <div
          ref={setCanvas}
          className="cboard-grid flex min-h-0 flex-1 flex-col"
          onPointerMove={(event) => trackCanvas(event, lightRef.current)}
        >
          <div ref={lightRef} aria-hidden className="cboard-grid-light" />
          <BoardTethers
            container={canvas}
            viewport={stage}
            links={tethers}
            hotChat={hotChat}
            layoutKey={layoutKey}
          />
          <motion.div
            ref={setStage}
            layoutScroll
            className={cn('cboard-stage min-h-0 flex-1 overflow-y-auto', GUTTER)}
          >
            <div className={cn(COLUMN, 'flex min-h-full flex-col pt-4 pb-6')}>
              {/* A clear board is centred in the room it has; cards start at the top. */}
              <div
                className={cn(
                  '@container/stage flex flex-col',
                  view.clear ? 'my-auto gap-12' : 'gap-9'
                )}
              >
                <motion.div
                  initial={{ opacity: 0, y: 10 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={INTRO}
                  className="cboard-cells relative grid grid-cols-12 items-start gap-3"
                  data-spare={spareRow || undefined}
                  style={
                    {
                      '--cboard-rail-rows': railRows,
                      '--cboard-rail': railRows + (spareRow ? 1 : 0),
                    } as CSSProperties
                  }
                >
                  {/* The clear board and the first card swap in one step: one fades over the other. */}
                  <AnimatePresence mode="popLayout" initial={false}>
                    {view.clear && (
                      <motion.div
                        key="clear"
                        role="status"
                        className={cn(
                          heroCell,
                          'flex min-w-0 flex-col items-center self-center text-center'
                        )}
                        initial={{ opacity: 0, scale: 0.97 }}
                        animate={{ opacity: 1, scale: 1 }}
                        exit={{ opacity: 0, transition: SWAP_OUT }}
                      >
                        <BoardEmblem
                          state={
                            !loaded ? 'loading' : asksInThread ? 'asks' : busy ? 'working' : 'clear'
                          }
                          marks={view.rows.map((row) => row.live.glyph)}
                        />
                        <p className="cboard-headline mt-1 text-balance text-foreground">
                          {!loaded
                            ? 'Loading…'
                            : asksInThread
                              ? 'The conductor is waiting on you.'
                              : 'Nothing needs you.'}
                        </p>
                        {/* What it asks; any other headline is in the strip over the board. */}
                        {asksInThread && status?.headline && (
                          <p className="mt-2 max-w-[36rem] text-base text-balance text-foreground-muted">
                            {status.headline}
                          </p>
                        )}
                        {asksInThread && (
                          <Button
                            type="button"
                            variant="text"
                            size="sm"
                            className="mt-3"
                            onClick={onShowThread}
                          >
                            Open chat
                          </Button>
                        )}
                        {loaded && !asksInThread && quietLine(view.rows) && (
                          <p className="mt-2 text-sm text-foreground-passive">
                            {quietLine(view.rows)}
                          </p>
                        )}
                      </motion.div>
                    )}
                  </AnimatePresence>

                  <Zone label="Needs you" count={view.needsYou.length}>
                    {view.needsYou.map((card, index) => {
                      const about = card.chatId;
                      return (
                        <NeedsYouCard
                          key={card.key}
                          card={card}
                          hero={index === 0}
                          chatName={chatName(about)}
                          nowMs={nowMs}
                          ready={ready}
                          busy={busy}
                          hot={about !== null && hotChat === about}
                          layoutKey={layoutKey}
                          className={index === 0 ? heroCell : cellAfterHero(index - 1)}
                          onAnswer={(answer) => session.answerCard(card.key, answer)}
                          onDismiss={() => dismiss(card.key)}
                          onOpenChat={about ? () => onOpenChat(about) : null}
                          onHot={hot(about, card.key)}
                        />
                      );
                    })}
                  </Zone>

                  <Zone label="Updates" count={view.updates.length}>
                    {view.updates.map((card, index) => (
                      <UpdateNote
                        key={card.key}
                        card={card}
                        chatName={chatName(card.chatId)}
                        nowMs={nowMs}
                        hot={card.chatId !== null && hotChat === card.chatId}
                        layoutKey={layoutKey}
                        className={cellAfterHero(Math.max(0, view.needsYou.length - 1) + index)}
                        onDismiss={() => dismiss(card.key)}
                        onHot={hot(card.chatId, card.key)}
                      />
                    ))}
                  </Zone>
                </motion.div>

                <BoardNotes
                  notes={notes}
                  chatName={chatName}
                  onOpenChat={onOpenChat}
                  nowMs={nowMs}
                  onRead={(key) => session.markNoteRead(key)}
                  onDone={(key) => session.dismissNote(key)}
                  onFocusLost={focusComposer}
                />

                {!ruled && score && (
                  <motion.div
                    layout="position"
                    layoutDependency={layoutKey}
                    initial={{ opacity: 0, y: 10 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={{ ...INTRO, delay: 0.06, layout: BOARD_SPRING }}
                  >
                    {score}
                  </motion.div>
                )}
              </div>
            </div>
          </motion.div>
          {ruled && score && (
            <motion.div
              initial={{ opacity: 0, y: 10 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ ...INTRO, delay: 0.06 }}
              // A band, not a second page: it takes the room its staves need, up to a share of
              // the canvas, and scrolls on its own only past that. The mark is for the lines
              // from the cards: one to a note scrolled out of the band is not drawn.
              data-board-band
              className={cn('cboard-band max-h-[48%] shrink-0 overflow-y-auto', GUTTER)}
            >
              <div className={cn(COLUMN, 'pt-1 pb-4')}>{score}</div>
            </motion.div>
          )}
        </div>

        <div className={cn('shrink-0 overflow-hidden', GUTTER)}>
          <div
            className="reading-column pt-1 motion-safe:transition-[padding-bottom] motion-safe:duration-150 motion-safe:ease-out"
            style={{ paddingBottom: `max(0.75rem, ${hudClearance}px)` }}
          >
            <LatestExchange session={session} nowMs={nowMs} onShowThread={onShowThread} />
            {!ready && (
              <div className="mb-1.5 flex h-6 min-w-0 items-center gap-1.5 text-tiny text-foreground-warning">
                <span className="min-w-0 truncate">
                  {enabled
                    ? 'The conductor has no API key, so nothing new reaches the board.'
                    : 'Chat conductors are turned off, so nothing new reaches the board.'}
                </span>
                <Button
                  type="button"
                  variant="text"
                  size="xs"
                  onClick={openConductorSettings}
                  className="text-tiny underline-offset-2"
                >
                  Open settings
                </Button>
              </div>
            )}
            {ready && busy && !exchange && (
              <div className="mb-1.5 flex h-6 min-w-0 items-center gap-2 text-tiny text-foreground-muted">
                <ConductorStateGlyph glyph="working" />
                <span className="text-shimmer min-w-0 truncate">
                  {session.activity ?? 'Working…'}
                </span>
              </div>
            )}
            <ConductorComposer
              textareaRef={composerRef}
              value={draft}
              placeholder={composerPlaceholder({ ready, busy, state: status?.state ?? null })}
              disabled={!ready}
              canSend={canSend}
              onChange={(text) => session.setDraft(text)}
              onSend={send}
              images={images}
              onAddImages={(added) => session.addImages(added)}
              onRemoveImage={(id) => session.removeImage(id)}
            />
          </div>
        </div>
      </div>
    </MotionConfig>
  );
});
