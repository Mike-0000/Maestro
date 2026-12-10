import { Markdown } from '@emdash/ui/react/components';
import { Button } from '@emdash/ui/react/primitives';
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';
import {
  Check,
  ChevronUp,
  Copy,
  ListChecks,
  MessageSquareText,
  StickyNote,
  type LucideIcon,
} from 'lucide-react';
import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
  type Ref,
} from 'react';
import { useMarkdownLinkOpener } from '@core/primitives/external-links/browser';
import { cn } from '@core/primitives/styling/browser/cn';
import {
  boardNoteKindLabel,
  type BoardNote,
  type BoardNoteKind,
} from '../../../api/chat-conductor/board';
import { withoutImages } from '../safe-markdown';
import { BOARD_ENTER, trackSpot } from './board-kit';
import { formatAge } from './vitals';

/**
 * The board's notes: what the conductor or an agent wrote for the developer to read at leisure
 * (an answer, a guide to follow, something worth knowing), in Markdown. They sit on a shelf under
 * the cards. Each is a paper sheet folded to its start; opened, it unfolds in place to a page at
 * a reading measure. Notes are never "needs you": they stay until the developer is done with one.
 *
 * Their words can be an agent's, so they render as the conductor's own messages do: no raw HTML,
 * images turned into links, links opened through the app.
 */

const KIND_ICONS: Record<BoardNoteKind, LucideIcon> = {
  answer: MessageSquareText,
  guide: ListChecks,
  info: StickyNote,
};

/** How long "Copied" stays on a copy button. */
const COPIED_MS = 1_600;

/** The way a note is said to have come: whose words, and which chat it is about. */
function sourceLine(note: BoardNote, chatName: string | null): string {
  if (note.author === 'agent') return chatName ? `From ${chatName}` : 'From an agent';
  return chatName ? `Conductor · about ${chatName}` : 'Conductor';
}

function useCopied(): [boolean, (text: string) => void] {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => clearTimeout(timer.current ?? undefined), []);
  const copy = (text: string) => {
    void navigator.clipboard?.writeText(text).then(() => {
      setCopied(true);
      clearTimeout(timer.current ?? undefined);
      timer.current = setTimeout(() => setCopied(false), COPIED_MS);
    });
  };
  return [copied, copy];
}

/** The first line of a sheet: what kind of note it is, whether it is new, and how old. */
function KindLine({ note, nowMs }: { note: BoardNote; nowMs: number }) {
  const Icon = KIND_ICONS[note.kind];
  const unread = note.readAt === undefined;
  return (
    <div className="flex min-w-0 items-center gap-2 text-xs text-(--card-muted)">
      <Icon aria-hidden className="size-3.5 shrink-0 text-(--card-passive)" strokeWidth={1.75} />
      <span className="shrink-0 font-medium text-(--card-fg)">{boardNoteKindLabel(note.kind)}</span>
      {unread && (
        <span className="flex shrink-0 items-center gap-1.5 text-accent" data-note-unread>
          <span aria-hidden className="size-1.5 rounded-full bg-accent" />
          New
        </span>
      )}
      <span className="ml-auto shrink-0 text-(--card-passive) tabular-nums">
        {formatAge(note.updatedAt, nowMs)}
      </span>
    </div>
  );
}

/** Who wrote it, with the chat's name a way into that chat while it is still in the task. */
function SourceLine({
  note,
  chatName,
  onOpenChat,
  className,
}: {
  note: BoardNote;
  chatName: string | null;
  onOpenChat: ((chatId: string) => void) | null;
  className?: string;
}) {
  const chatId = note.chatId;
  const text = sourceLine(note, chatName);
  if (!chatName || !chatId || !onOpenChat) {
    return <span className={cn('min-w-0 truncate', className)}>{text}</span>;
  }
  const at = text.lastIndexOf(chatName);
  return (
    <span className={cn('min-w-0 truncate', className)}>
      {text.slice(0, at)}
      <button
        type="button"
        onClick={() => onOpenChat(chatId)}
        title={`Open ${chatName}`}
        className="relative z-10 rounded-sm underline-offset-2 outline-none hover:text-(--card-fg) hover:underline focus-visible:ring-2 focus-visible:ring-ring"
      >
        {chatName}
      </button>
    </span>
  );
}

/**
 * A copy key over the code block under the pointer, so a command in a guide is one click away.
 * One key serves every block: it moves to the top right of the block the pointer is on.
 */
function useCodeCopy() {
  const [spot, setSpot] = useState<{ pre: HTMLPreElement; top: number; right: number } | null>(
    null
  );
  const [copied, copy] = useCopied();
  const onPointerOver = (event: PointerEvent<HTMLElement>) => {
    const box = event.currentTarget;
    const target = event.target as Element;
    if (target.closest('[data-code-copy]')) return;
    const pre = target.closest('pre');
    if (!pre || !box.contains(pre)) {
      if (spot) setSpot(null);
      return;
    }
    if (spot?.pre === pre) return;
    const boxRect = box.getBoundingClientRect();
    const preRect = pre.getBoundingClientRect();
    setSpot({ pre, top: preRect.top - boxRect.top, right: boxRect.right - preRect.right });
  };
  const key = spot && (
    <button
      type="button"
      data-code-copy
      aria-label={copied ? 'Code copied' : 'Copy code'}
      title={copied ? 'Copied' : 'Copy code'}
      onClick={() => copy(spot.pre.textContent ?? '')}
      className="absolute z-10 flex h-6 items-center gap-1 rounded-md border border-(--card-line) bg-(--card-bg) px-1.5 text-tiny text-(--card-muted) shadow-xs transition-colors duration-150 outline-none hover:text-(--card-fg) focus-visible:ring-2 focus-visible:ring-ring motion-safe:animate-in motion-safe:duration-150 motion-safe:fade-in"
      style={{ top: spot.top + 6, right: spot.right + 6 }}
    >
      {copied ? <Check aria-hidden className="size-3" /> : <Copy aria-hidden className="size-3" />}
      {copied ? 'Copied' : 'Copy'}
    </button>
  );
  return { key, onPointerOver, onPointerLeave: () => setSpot(null) };
}

interface NoteSheetProps {
  /** Set by the shelf's presence wrapper, which takes a leaving sheet out of the flow by it. */
  ref?: Ref<HTMLElement>;
  note: BoardNote;
  open: boolean;
  chatName: string | null;
  nowMs: number;
  layoutKey: string;
  onToggle: () => void;
  onDone: () => void;
  onOpenChat: ((chatId: string) => void) | null;
}

function NoteSheet({
  ref,
  note,
  open,
  chatName,
  nowMs,
  layoutKey,
  onToggle,
  onDone,
  onOpenChat,
}: NoteSheetProps) {
  const openLink = useMarkdownLinkOpener();
  const toggleRef = useRef<HTMLButtonElement>(null);
  const [copied, copy] = useCopied();
  const codeCopy = useCodeCopy();
  const unread = note.readAt === undefined;
  const label = `${boardNoteKindLabel(note.kind)}: ${note.title}`;
  const markdown = withoutImages(note.markdown);

  // The title is a different button folded and open: the focus follows the sheet's toggle to
  // the new one once it is drawn, instead of falling off the board with the old one.
  const refocus = useRef(false);
  useEffect(() => {
    if (!refocus.current) return;
    refocus.current = false;
    toggleRef.current?.focus({ preventScroll: true });
  }, [open]);
  const toggle = () => {
    refocus.current = true;
    onToggle();
  };
  const collapse = toggle;
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (!open || event.key !== 'Escape' || event.defaultPrevented) return;
    event.preventDefault();
    event.stopPropagation();
    collapse();
  };

  return (
    <motion.article
      ref={ref}
      layout="position"
      layoutDependency={layoutKey}
      {...BOARD_ENTER}
      aria-label={label}
      // Not a tab stop: the shelf sends the focus here when the note before it is done.
      tabIndex={-1}
      data-board-note={note.key}
      data-tone="paper"
      data-open={open || undefined}
      data-unread={unread || undefined}
      onPointerMove={trackSpot}
      onKeyDown={onKeyDown}
      className={cn(
        'cboard-card cboard-spot cboard-note group/card @container/note relative flex min-w-0 flex-col rounded-lg border shadow-sm outline-none focus-visible:ring-2 focus-visible:ring-ring',
        open && 'col-span-full rounded-xl shadow-md'
      )}
    >
      {open ? (
        // The sheet takes the shelf's width; what it says keeps to a page's measure in the middle.
        <div className="relative mx-auto w-full max-w-[50rem] px-5 pt-5 pb-4 @min-[34rem]/note:px-9 @min-[34rem]/note:pt-7">
          <header className="flex flex-col gap-3 @min-[34rem]/note:flex-row @min-[34rem]/note:items-start @min-[34rem]/note:gap-6">
            <div className="min-w-0 flex-1">
              <KindLine note={note} nowMs={nowMs} />
              <h3 className="cboard-note-title mt-2.5 text-pretty text-(--card-fg)">
                <button
                  ref={toggleRef}
                  type="button"
                  aria-expanded
                  onClick={collapse}
                  className="rounded-sm text-left outline-none select-text focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-(--card-bg)"
                >
                  {note.title}
                </button>
              </h3>
              <p className="mt-1.5 flex min-w-0 text-xs text-(--card-passive)">
                <SourceLine note={note} chatName={chatName} onOpenChat={onOpenChat} />
              </p>
            </div>
            <div className="flex shrink-0 items-center gap-1 @min-[34rem]/note:-mt-1 @min-[34rem]/note:-mr-3">
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={() => copy(note.markdown)}
                title="Copy the note as Markdown"
              >
                {copied ? <Check aria-hidden /> : <Copy aria-hidden />}
                {copied ? 'Copied' : 'Copy'}
              </Button>
              <Button type="button" variant="ghost" size="xs" onClick={collapse}>
                <ChevronUp aria-hidden />
                Show less
              </Button>
              <Button type="button" variant="secondary" size="xs" onClick={onDone}>
                <Check aria-hidden />
                Done
              </Button>
            </div>
          </header>
          <motion.div
            initial={{ opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.22, ease: [0.22, 1, 0.36, 1] }}
            className="relative mt-5 border-t border-dashed border-(--card-line) pt-5"
            onPointerOver={codeCopy.onPointerOver}
            onPointerLeave={codeCopy.onPointerLeave}
          >
            <div
              data-testid="board-note-body"
              className="cboard-note-body min-w-0 text-sm text-(--card-body) select-text"
            >
              <Markdown content={markdown} allowHtml={false} onOpenLink={openLink} />
            </div>
            {codeCopy.key}
          </motion.div>
          <footer className="mt-4 flex items-center gap-2 border-t border-dashed border-(--card-line) pt-3">
            <span className="min-w-0 flex-1 truncate text-tiny text-(--card-passive) tabular-nums">
              {note.updatedAt !== note.createdAt
                ? `Updated ${formatAge(note.updatedAt, nowMs)}`
                : `Put up ${formatAge(note.createdAt, nowMs)}`}
            </span>
            <Button type="button" variant="text" size="xs" onClick={collapse}>
              Show less
            </Button>
            <Button type="button" variant="secondary" size="xs" onClick={onDone}>
              <Check aria-hidden />
              Done
            </Button>
          </footer>
        </div>
      ) : (
        <div className="relative flex flex-1 flex-col p-4 pb-3">
          <KindLine note={note} nowMs={nowMs} />
          <h3
            className={cn(
              'mt-2 line-clamp-2 text-sm text-pretty text-(--card-fg)',
              unread ? 'font-semibold' : 'font-medium'
            )}
          >
            {/* The whole sheet opens it: the button's hit area is stretched over the card. */}
            <button
              ref={toggleRef}
              type="button"
              aria-expanded={false}
              onClick={toggle}
              className="text-left outline-none after:absolute after:inset-0 after:rounded-lg after:content-[''] focus-visible:after:ring-2 focus-visible:after:ring-ring"
            >
              {note.title}
            </button>
          </h3>
          <div
            inert
            aria-hidden
            className="cboard-note-fold mt-1.5 max-h-[6.25rem] overflow-hidden text-xs text-(--card-body)"
          >
            <Markdown content={markdown} variant="compact" />
          </div>
          <div className="mt-auto flex min-w-0 items-center gap-2 pt-2.5 text-tiny text-(--card-passive)">
            <SourceLine
              note={note}
              chatName={chatName}
              onOpenChat={onOpenChat}
              className="flex-1"
            />
            <span
              aria-hidden
              className="shrink-0 text-(--card-muted) opacity-0 transition-opacity duration-150 group-hover/card:opacity-100"
            >
              Read
            </span>
            <button
              type="button"
              aria-label="Done"
              title="Done: take it off the board"
              onClick={onDone}
              className="relative z-10 -mr-1 flex size-6 shrink-0 items-center justify-center rounded-sm text-(--card-passive) opacity-60 transition-[opacity,background-color,color] duration-150 outline-none group-hover/card:opacity-100 hover:bg-(--card-well) hover:text-(--card-fg) focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring"
            >
              <Check aria-hidden className="size-3.5" />
            </button>
          </div>
        </div>
      )}
    </motion.article>
  );
}

export interface BoardNotesProps {
  /** The board's notes, newest first (`sortedBoardNotes`). */
  notes: readonly BoardNote[];
  chatName: (chatId: string | null) => string | null;
  /** Opens a chat's own tab, for a note about a chat that is still in the task. */
  onOpenChat: (chatId: string) => void;
  nowMs: number;
  /** The developer opened a note. */
  onRead: (key: string) => void;
  /** The developer is done with a note: it comes off the board. */
  onDone: (key: string) => void;
  /** The last note went while the focus was on it: the board puts the focus somewhere. */
  onFocusLost: () => void;
}

/**
 * The shelf of notes under the cards: a heading with how many are new, then the sheets in a grid
 * (one column in a narrow pane, two or three where there is room). One note is open at a time,
 * across the shelf's width up to a page.
 */
export function BoardNotes({
  notes,
  chatName,
  onOpenChat,
  nowMs,
  onRead,
  onDone,
  onFocusLost,
}: BoardNotesProps) {
  const [openKey, setOpenKey] = useState<string | null>(null);
  const shelfRef = useRef<HTMLDivElement>(null);
  const reduceMotion = useReducedMotion();
  const open = openKey !== null && notes.some((note) => note.key === openKey) ? openKey : null;
  const unread = notes.filter((note) => note.readAt === undefined).length;
  const layoutKey = `${notes.map((note) => note.key).join(',')}|${open ?? ''}`;

  const find = (key: string) =>
    shelfRef.current?.querySelector<HTMLElement>(`[data-board-note="${CSS.escape(key)}"]`) ?? null;

  // An opened note is brought into view when its head is out of sight: above the stage, or so
  // low that only its first lines show.
  // Only an opening moves the stage, not the note being rewritten while it is open.
  useEffect(() => {
    if (!open) return;
    const sheet = shelfRef.current?.querySelector<HTMLElement>(
      `[data-board-note="${CSS.escape(open)}"]`
    );
    const stage = sheet?.closest<HTMLElement>('.cboard-stage');
    if (!sheet || !stage) return;
    const frame = requestAnimationFrame(() => {
      const top = sheet.getBoundingClientRect().top;
      const view = stage.getBoundingClientRect();
      if (top < view.top + 8 || top > view.bottom - view.height * 0.35) {
        sheet.scrollIntoView({ block: 'start', behavior: reduceMotion ? 'auto' : 'smooth' });
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [open, reduceMotion]);

  const toggle = (note: BoardNote) => {
    if (open === note.key) {
      setOpenKey(null);
      return;
    }
    setOpenKey(note.key);
    if (note.readAt === undefined) onRead(note.key);
  };

  /**
   * Takes a note off the shelf. If the focus was on it, the focus moves to the note after it, or
   * the one before, or out to the board once the shelf is empty.
   */
  const done = (key: string) => {
    const at = notes.findIndex((note) => note.key === key);
    const heir = notes[at + 1] ?? notes[at - 1];
    const held = find(key)?.contains(document.activeElement) ?? false;
    if (open === key) setOpenKey(null);
    onDone(key);
    if (!held) return;
    const next = heir ? find(heir.key) : null;
    if (next) next.focus({ preventScroll: true });
    else onFocusLost();
  };

  return (
    <AnimatePresence initial={false}>
      {notes.length > 0 && (
        <motion.section
          key="notes"
          aria-label="Notes"
          className="min-w-0"
          initial={{ opacity: 0, y: 10 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0, transition: { duration: 0.14 } }}
        >
          <div className="mb-2.5 flex h-6 items-center gap-3">
            <h2 className="text-xs font-medium text-foreground-muted">Notes</h2>
            {unread > 0 && (
              <span className="rounded-full bg-accent/12 px-1.5 py-px text-tiny font-medium text-accent tabular-nums">
                {unread} new
              </span>
            )}
            <span aria-hidden className="h-px min-w-4 flex-1 bg-border-subtle" />
          </div>
          <div
            ref={shelfRef}
            className="cboard-cells relative grid grid-cols-1 gap-3 @min-[34rem]/stage:grid-cols-2 @min-[66rem]/stage:grid-cols-3"
          >
            <AnimatePresence mode="popLayout" initial={false}>
              {notes.map((note) => (
                <NoteSheet
                  key={note.key}
                  note={note}
                  open={open === note.key}
                  chatName={chatName(note.chatId)}
                  nowMs={nowMs}
                  layoutKey={layoutKey}
                  onToggle={() => toggle(note)}
                  onDone={() => done(note.key)}
                  onOpenChat={onOpenChat}
                />
              ))}
            </AnimatePresence>
          </div>
        </motion.section>
      )}
    </AnimatePresence>
  );
}
