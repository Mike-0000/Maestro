import { ArrowUp, ArrowUpRight, Check, Code, Radio, type LucideIcon } from 'lucide-react';
import { Fragment, type CSSProperties, type ReactNode } from 'react';
import { cn } from '@core/primitives/styling/browser/cn';
import { BOARD_STAGES, type BoardStage } from '../../../api/chat-conductor/board';
import { PingGlyph, trackSpot } from './board-kit';
import { LANE_LABELS, type BoardLane, type BoardRowView } from './board-view';

const STAGE_ICONS: Record<BoardStage, LucideIcon> = {
  in_progress: Code,
  finished: Check,
  pushed: ArrowUp,
  live: Radio,
};

const LAST = BOARD_STAGES.length - 1;

/**
 * Where bar `index` of the four stands on a stave, as a length from the stave's start. Every
 * stave opens with a short lead-in (`--cboard-lead`), so work in progress already has a line
 * behind it, and the bars share out the rest.
 */
const barAt = (index: number) =>
  `calc(var(--cboard-lead) + (100% - var(--cboard-lead)) * ${index / BOARD_STAGES.length})`;
/** The room between two bars. */
const BAR_SPAN = `calc((100% - var(--cboard-lead)) / ${BOARD_STAGES.length})`;

/**
 * The words under an agent's name: its live state, its helpers, who runs it. They sit on one
 * line; a fact that does not fit wraps out of sight whole, rather than being cut mid-word.
 */
function LiveLine({ row, className }: { row: BoardRowView; className?: string }) {
  const working = row.live.glyph === 'working';
  const asks = row.live.glyph === 'needs-you' || row.live.glyph === 'error';
  const helpers = row.helpers ?? 0;
  const facts = [
    helpers > 0 ? `${helpers} ${helpers === 1 ? 'helper' : 'helpers'}` : null,
    row.providerLabel,
  ].filter((fact): fact is string => Boolean(fact));
  return (
    <span
      className={cn(
        'flex h-[1.3em] min-w-0 flex-wrap gap-x-1.5 overflow-hidden text-tiny text-foreground-passive',
        className
      )}
    >
      <span className={cn(asks && 'text-foreground', working && 'text-shimmer font-medium')}>
        {row.live.label}
      </span>
      {facts.map((fact) => (
        <span key={fact} className="tabular-nums">
          <span aria-hidden>· </span>
          {fact}
        </span>
      ))}
    </span>
  );
}

/** A bar's head over the score: the stage's sign in a node on the bar, and its name. */
function BarHead({ lane, index }: { lane: BoardLane; index: number }) {
  const Icon = STAGE_ICONS[lane.id as BoardStage];
  const occupied = lane.rows.length > 0;
  const live = lane.id === 'live' && occupied;
  return (
    <li
      aria-label={lane.label}
      data-occupied={occupied || undefined}
      className="absolute inset-y-0 flex min-w-0 list-none items-center gap-2"
      // The node is 20px wide and sits centred on its bar.
      style={{ left: `calc(${barAt(index)} - 10px)`, width: BAR_SPAN }}
    >
      <span
        // The ring round the live bar goes out a few times for each piece of work that lands.
        key={live ? lane.rows.length : 0}
        aria-hidden
        style={live ? ({ '--cboard-ping-color': 'var(--accent)' } as CSSProperties) : undefined}
        className={cn(
          'relative box-border flex size-5 shrink-0 items-center justify-center rounded-full border-[1.5px] transition-colors duration-500',
          live
            ? 'cboard-ping border-accent bg-accent text-accent-foreground'
            : occupied
              ? 'border-foreground bg-foreground text-background'
              : lane.reached
                ? 'border-foreground/55 bg-surface text-foreground-muted'
                : 'border-border-1 bg-surface text-foreground-passive'
        )}
      >
        <Icon className="size-3" strokeWidth={2.25} />
      </span>
      <span
        className={cn(
          'min-w-0 truncate pr-3 text-xs transition-colors duration-500',
          occupied
            ? 'font-medium text-foreground'
            : lane.reached
              ? 'text-foreground-muted'
              : 'text-foreground-passive'
        )}
      >
        {lane.label}
      </span>
    </li>
  );
}

/**
 * One agent's stave across the four bars. Its name and live state stand at the head of the
 * line, as an instrument's does in a score. The line is inked as far as the work has come and
 * dotted from there on; the work itself is a note on the bar it has reached, with a few words on
 * what it is. A bar the work has passed is a filled stop, one ahead is a hollow one. While the
 * agent works, light runs along its line and on towards the next bar. An agent whose work the
 * conductor has not described and that is not busy has an empty stave. The whole stave opens the
 * chat.
 */
function Stave({
  row,
  dense,
  hot,
  onHot,
  onOpen,
}: {
  row: BoardRowView;
  dense: boolean;
  hot: boolean;
  onHot: (on: boolean) => void;
  onOpen: () => void;
}) {
  const at = row.laneStep - 1;
  const working = row.live.glyph === 'working';
  const asks = row.live.glyph === 'needs-you' || row.live.glyph === 'error';
  const live = row.lane === 'live';
  const detail = row.what ?? (working ? null : row.summary);
  return (
    <li className="list-none">
      <button
        type="button"
        title={`Open ${row.name}`}
        onClick={onOpen}
        onPointerEnter={() => onHot(true)}
        onPointerLeave={() => onHot(false)}
        onFocus={() => onHot(true)}
        onBlur={() => onHot(false)}
        data-board-lane={row.chatId}
        data-lane={row.lane}
        data-hot={hot || undefined}
        className={cn(
          'group/lane relative grid w-full grid-cols-[var(--cboard-label)_minmax(0,1fr)] items-center rounded-lg text-left transition-colors duration-150 outline-none hover:bg-foreground/[0.045] focus-visible:ring-2 focus-visible:ring-ring data-[hot]:bg-foreground/[0.045]',
          dense ? 'h-9' : 'h-12'
        )}
      >
        <span
          data-board-tile={at < 0 ? row.chatId : undefined}
          className="flex min-w-0 items-center gap-2 pr-3 pl-2"
        >
          <PingGlyph state={row.live.glyph} ping={asks} />
          <span className="flex min-w-0 flex-1 flex-col">
            <span className="flex min-w-0 items-center gap-1">
              <span className="min-w-0 truncate text-sm font-medium text-foreground">
                {row.name}
              </span>
              <ArrowUpRight
                aria-hidden
                className="size-3 shrink-0 text-foreground-passive opacity-0 transition-opacity duration-150 group-hover/lane:opacity-100 group-focus-visible/lane:opacity-100"
              />
            </span>
            {!dense && <LiveLine row={row} />}
          </span>
        </span>
        <span className="relative h-full">
          <span className="sr-only">
            {dense ? `${row.live.label}, ` : ''}
            {LANE_LABELS[row.lane]}
            {detail || at < 0 ? '' : `, ${row.live.label}`}
          </span>
          <span aria-hidden className="cboard-dots absolute inset-x-0 top-1/2 -translate-y-1/2" />
          <span
            aria-hidden
            className={cn(
              'cboard-rule absolute top-1/2 left-0 h-[2px] -translate-y-1/2 rounded-full bg-foreground/70',
              working && 'cboard-flow'
            )}
            style={{ width: at < 0 ? 0 : barAt(at) }}
          />
          {working && at >= 0 && at < LAST && (
            <span
              aria-hidden
              className="cboard-flow absolute top-1/2 h-[2px] -translate-y-1/2 [animation-delay:-1.1s]"
              style={{ left: barAt(at), width: BAR_SPAN }}
            />
          )}
          {BOARD_STAGES.map(
            (stage, index) =>
              index !== at && (
                <span
                  key={stage}
                  aria-hidden
                  className={cn(
                    'absolute top-1/2 box-border size-[7px] -translate-1/2 rounded-full transition-colors duration-500',
                    index < at ? 'bg-foreground' : 'border-[1.5px] border-foreground/30 bg-surface'
                  )}
                  style={{ left: barAt(index) }}
                />
              )
          )}
          {at < 0 &&
            detail && (
              // What an agent said it finished, before the conductor has placed the work: words
              // on the stave where it starts, with no note to them.
              <span
                className="absolute top-1/2 left-(--cboard-lead) z-10 max-w-[calc(100%-var(--cboard-lead)-1rem)] -translate-y-1/2 truncate rounded-sm bg-surface px-2 text-sm text-foreground-muted"
                title={detail}
              >
                {detail}
              </span>
            )}
          {at >= 0 && (
            <span
              data-board-tile={row.chatId}
              data-hot={hot || undefined}
              className={cn(
                'cboard-note absolute top-1/2 z-10 flex -translate-y-1/2 items-center gap-2 overflow-hidden rounded-lg border border-border-subtle bg-surface-emphasis pr-2.5 pl-[7px] shadow-sm group-hover/lane:border-border-1 data-[hot]:border-foreground/45 data-[hot]:shadow-md',
                dense ? 'py-1' : 'min-h-8 py-1'
              )}
              // The note's head (12px, 7px in) sits centred on its bar.
              style={{ left: `calc(${barAt(at)} - 13px)`, maxWidth: `calc(${BAR_SPAN} - 3px)` }}
            >
              <span
                key={live ? 'live' : 'still'}
                aria-hidden
                style={
                  live ? ({ '--cboard-ping-color': 'var(--accent)' } as CSSProperties) : undefined
                }
                className={cn(
                  'block size-3 shrink-0 rounded-full transition-colors duration-500',
                  live ? 'cboard-ping bg-accent' : 'bg-foreground'
                )}
              />
              <span
                className={cn(
                  'min-w-0 text-sm leading-[1.3] text-pretty',
                  dense ? 'truncate' : 'line-clamp-2',
                  detail
                    ? 'text-foreground'
                    : working
                      ? 'text-shimmer font-medium'
                      : 'text-foreground-muted'
                )}
              >
                {detail ?? row.live.label}
              </span>
              {working && (
                <span aria-hidden className="cboard-flow absolute inset-x-0 bottom-0 h-[2px]" />
              )}
            </span>
          )}
        </span>
      </button>
    </li>
  );
}

/** A tile's own small stave, for a board too narrow to rule bars across. */
function MiniStave({ row }: { row: BoardRowView }) {
  const at = row.laneStep - 1;
  const working = row.live.glyph === 'working';
  const live = row.lane === 'live';
  return (
    <span
      className="relative mt-1 flex items-center gap-3"
      title={row.stage ? `Stage: ${LANE_LABELS[row.lane]}` : undefined}
    >
      <span aria-hidden className="flex min-w-0 flex-1 items-center">
        {BOARD_STAGES.map((stage, index) => (
          <Fragment key={stage}>
            {index > 0 && (
              <span
                className={cn(
                  'relative min-w-2 flex-1',
                  index <= at ? 'h-[2px] rounded-full bg-foreground/70' : 'cboard-dots',
                  working && index === at + 1 && 'cboard-flow h-[2px]'
                )}
              />
            )}
            <span
              key={live && index === at ? 'live' : 'still'}
              style={
                live && index === at
                  ? ({ '--cboard-ping-color': 'var(--accent)' } as CSSProperties)
                  : undefined
              }
              className={cn(
                'box-border block shrink-0 rounded-full',
                index === at
                  ? cn('size-2.5', live ? 'cboard-ping bg-accent' : 'bg-foreground')
                  : index < at
                    ? 'size-[7px] bg-foreground'
                    : 'size-[7px] border-[1.5px] border-foreground/30'
              )}
            />
          </Fragment>
        ))}
      </span>
      <span
        className={cn(
          'shrink-0 text-tiny',
          at < 0 ? 'text-foreground-passive' : 'font-medium text-foreground'
        )}
      >
        {LANE_LABELS[row.lane]}
      </span>
    </span>
  );
}

/** One agent as a tile, with its stave on it: the score of a narrow board, one tile a chat. */
function StaveTile({
  row,
  hot,
  onHot,
  onOpen,
}: {
  row: BoardRowView;
  hot: boolean;
  onHot: (on: boolean) => void;
  onOpen: () => void;
}) {
  const working = row.live.glyph === 'working';
  const asks = row.live.glyph === 'needs-you' || row.live.glyph === 'error';
  const detail = row.what ?? (working ? null : row.summary);
  return (
    <li className="min-w-0 list-none">
      <button
        type="button"
        title={`Open ${row.name}`}
        onClick={onOpen}
        onPointerMove={trackSpot}
        onPointerEnter={() => onHot(true)}
        onPointerLeave={() => onHot(false)}
        onFocus={() => onHot(true)}
        onBlur={() => onHot(false)}
        data-board-lane={row.chatId}
        data-board-tile={row.chatId}
        data-lane={row.lane}
        data-hot={hot || undefined}
        data-asks={asks || undefined}
        className="cboard-spot group/lane relative flex w-full min-w-0 flex-col gap-1 overflow-hidden rounded-lg border border-border-subtle bg-surface-emphasis px-3 py-2.5 text-left shadow-sm transition-[border-color,box-shadow] duration-200 outline-none hover:border-border-1 hover:shadow-md focus-visible:ring-2 focus-visible:ring-ring data-[asks]:border-border-1 data-[hot]:border-foreground/45 data-[hot]:shadow-md"
      >
        <span className="relative flex min-w-0 items-center gap-2">
          <PingGlyph state={row.live.glyph} ping={asks} />
          <span className="min-w-0 shrink truncate text-sm font-medium text-foreground">
            {row.name}
          </span>
          <LiveLine row={row} className="flex-1" />
          <ArrowUpRight
            aria-hidden
            className="size-3.5 shrink-0 text-foreground-passive opacity-0 transition-opacity duration-150 group-hover/lane:opacity-100 group-focus-visible/lane:opacity-100"
          />
        </span>
        {detail && (
          <span className="relative line-clamp-2 text-sm text-pretty text-foreground-body">
            {detail}
          </span>
        )}
        <MiniStave row={row} />
        {working && (
          <span aria-hidden className="cboard-flow absolute inset-x-0 bottom-0 h-[2px]" />
        )}
      </button>
    </li>
  );
}

/**
 * One agent at rest: its mark, its name and its live state, on the one line the agents wait on.
 * If it reported what it finished, the words follow. It opens its chat like a stave does. The
 * line runs a little way out of each agent, so it joins up between neighbours however the row
 * wraps; at the two ends of the row it fades into the canvas.
 */
function RestingNote({
  row,
  ends,
  hot,
  onHot,
  onOpen,
}: {
  row: BoardRowView;
  /** Whether this agent is the first on the line, and whether it is the last. */
  ends: { first: boolean; last: boolean };
  hot: boolean;
  onHot: (on: boolean) => void;
  onOpen: () => void;
}) {
  const asks = row.live.glyph === 'needs-you' || row.live.glyph === 'error';
  const helpers = row.helpers ?? 0;
  return (
    <li className="flex min-w-0 list-none items-center">
      <span
        aria-hidden
        className={cn('cboard-dots shrink-0', ends.first ? 'cboard-dots-in w-12' : 'w-4')}
      />
      <button
        type="button"
        title={`Open ${row.name}`}
        onClick={onOpen}
        onPointerEnter={() => onHot(true)}
        onPointerLeave={() => onHot(false)}
        onFocus={() => onHot(true)}
        onBlur={() => onHot(false)}
        data-board-lane={row.chatId}
        data-board-tile={row.chatId}
        data-lane={row.lane}
        data-hot={hot || undefined}
        className="group/lane flex h-8 min-w-0 items-center gap-2 rounded-full px-2.5 text-left transition-colors duration-150 outline-none hover:bg-foreground/[0.06] focus-visible:ring-2 focus-visible:ring-ring data-[hot]:bg-foreground/[0.06]"
      >
        <PingGlyph state={row.live.glyph} ping={asks} />
        <span className="min-w-0 truncate text-sm font-medium text-foreground">{row.name}</span>
        <span
          className={cn(
            'shrink-0 text-tiny tabular-nums',
            asks ? 'text-foreground' : 'text-foreground-passive'
          )}
        >
          {row.live.label}
          {helpers > 0 && ` · ${helpers} ${helpers === 1 ? 'helper' : 'helpers'}`}
        </span>
        {row.summary && (
          <span className="max-w-56 min-w-0 truncate text-tiny text-foreground-muted">
            {row.summary}
          </span>
        )}
        <span className="sr-only">, {LANE_LABELS[row.lane]}</span>
      </button>
      <span
        aria-hidden
        className={cn('cboard-dots shrink-0', ends.last ? 'cboard-dots-out w-12' : 'w-4')}
      />
    </li>
  );
}

export interface BoardScoreProps {
  /** The line's stops, in order, each with the chats at it (the first is standing by). */
  lanes: readonly BoardLane[];
  /** Every chat, in the task's order: a stave each. */
  rows: readonly BoardRowView[];
  /** There is room to rule the four bars across the board; otherwise every chat is a tile. */
  ruled: boolean;
  /** The chat the pointer is on somewhere on the board. */
  hotChat: string | null;
  /** The workspace's diff totals, when it has any. */
  diffStat?: ReactNode;
  onHot: (chatId: string | null) => void;
  onOpenChat: (chatId: string) => void;
}

/** More staves than this and each gets shorter, so the score stays a band and not a page. */
const DENSE_FROM = 5;

/**
 * Where the task's work stands, set out as a score: a stave for every agent, ruled through the
 * four bars work moves across on its way out (in progress, finished, pushed, live), closed with
 * a double bar the way a score ends. Each agent's work is a note on its stave at the bar it has
 * reached, and slides to the next when the conductor moves it on. In a pane too narrow to rule
 * the bars, every agent is a tile with a small stave of its own. And while no work stands on any
 * bar there is no score to rule: the agents wait on a single dotted line, a name each.
 */
export function BoardScore({
  lanes,
  rows,
  ruled,
  hotChat,
  diffStat,
  onHot,
  onOpenChat,
}: BoardScoreProps) {
  const bars = lanes.filter((lane) => lane.id !== 'standby');
  const heading = <h2 className="text-xs font-medium text-foreground-muted">Work</h2>;
  if (rows.every((row) => row.laneStep === 0)) {
    return (
      <section aria-label="Work" className="min-w-0">
        <h2 className="sr-only">Work</h2>
        <ul className="flex flex-wrap items-center justify-center gap-y-1">
          {rows.map((row, index) => (
            <RestingNote
              key={row.chatId}
              row={row}
              ends={{ first: index === 0, last: index === rows.length - 1 }}
              hot={hotChat === row.chatId}
              onHot={(on) => onHot(on ? row.chatId : null)}
              onOpen={() => onOpenChat(row.chatId)}
            />
          ))}
          {/* The diff totals render nothing for a clean workspace: then this takes no room. */}
          {diffStat && (
            <li className="flex shrink-0 list-none items-center pl-2 empty:hidden">{diffStat}</li>
          )}
        </ul>
      </section>
    );
  }
  if (!ruled) {
    return (
      <section aria-label="Work" className="min-w-0">
        <div className="mb-2 flex h-6 items-center gap-3">
          {heading}
          {diffStat && <span className="ml-auto flex shrink-0 items-center">{diffStat}</span>}
        </div>
        <ul className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,16rem),1fr))] gap-2">
          {rows.map((row) => (
            <StaveTile
              key={row.chatId}
              row={row}
              hot={hotChat === row.chatId}
              onHot={(on) => onHot(on ? row.chatId : null)}
              onOpen={() => onOpenChat(row.chatId)}
            />
          ))}
        </ul>
      </section>
    );
  }
  const dense = rows.length >= DENSE_FROM;
  return (
    <section aria-label="Work" className="cboard-score min-w-0">
      <div className="grid grid-cols-[var(--cboard-label)_minmax(0,1fr)] items-center">
        <div className="flex h-8 min-w-0 items-center gap-3 pr-3 pl-2">
          {heading}
          {diffStat && <span className="flex min-w-0 shrink items-center">{diffStat}</span>}
        </div>
        <ol aria-label="Stages" className="relative h-8">
          {bars.map((lane, index) => (
            <BarHead key={lane.id} lane={lane} index={index} />
          ))}
        </ol>
      </div>
      <div className="relative">
        <div
          aria-hidden
          className="pointer-events-none absolute -top-1.5 right-0 bottom-0 left-(--cboard-label)"
        >
          {/* The line that joins the staves at their start, and the bars ruled through them. */}
          <span className="absolute top-1.5 bottom-0 left-0 w-px bg-foreground/25" />
          {bars.map((lane, index) => (
            <span
              key={lane.id}
              className="absolute inset-y-0 border-l border-dashed border-foreground/15"
              style={{ left: barAt(index) }}
            />
          ))}
          {/* The double bar a score ends on. */}
          <span className="absolute top-1.5 right-1 bottom-0 w-px bg-foreground/25" />
          <span className="absolute top-1.5 right-0 bottom-0 w-[2px] bg-foreground/25" />
        </div>
        <ul className="relative">
          {rows.map((row) => (
            <Stave
              key={row.chatId}
              row={row}
              dense={dense}
              hot={hotChat === row.chatId}
              onHot={(on) => onHot(on ? row.chatId : null)}
              onOpen={() => onOpenChat(row.chatId)}
            />
          ))}
        </ul>
      </div>
    </section>
  );
}
