import { Markdown, StateGlyph } from '@emdash/ui/react/components';
import { Button } from '@emdash/ui/react/primitives';
import { ArrowUpRight, X } from 'lucide-react';
import { observer } from 'mobx-react-lite';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { settingsViewDef } from '@core/features/settings/contributions/views';
import { useMarkdownLinkOpener } from '@core/primitives/external-links/browser';
import { getNavigation } from '@core/primitives/navigation/browser/navigation-selectors';
import { cn } from '@core/primitives/styling/browser/cn';
import { BOARD_STAGES, type BoardCard } from '../../api/chat-conductor/board';
import { useHudClearance } from '../hud/hud-clearance';
import { withoutImages } from './safe-markdown';
import type { ChatConductorSession } from './session';
import {
  buildBoardView,
  latestExchange,
  STAGE_LABELS,
  type BoardRow,
  type BoardRowView,
} from './view/board-view';
import { composerPlaceholder } from './view/composer-placeholder';
import { ConductorComposer } from './view/conductor-composer';
import { InlineText } from './view/inline-text';
import { ConductorStateGlyph } from './view/status-strip';
import { useNow } from './view/use-now';
import { formatAge } from './view/vitals';

const GUTTER = '[scrollbar-gutter:stable_both-edges]';
const COLUMN = 'reading-column';

function openConductorSettings(): void {
  getNavigation().navigate(settingsViewDef({ tab: 'chorus' }));
}

/** A section's small heading; space, not a rule, sets it apart. */
function SectionLabel({ children, meta }: { children: ReactNode; meta?: ReactNode }) {
  return (
    <h2 className="mb-2.5 flex items-baseline gap-2 text-xs font-medium text-foreground-muted">
      {children}
      {meta !== undefined && <span className="text-foreground-passive tabular-nums">{meta}</span>}
    </h2>
  );
}

function DismissButton({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="xs"
      icon
      aria-label={label}
      title={label}
      onClick={onClick}
      className="-mt-0.5 -mr-1.5 shrink-0 opacity-60 group-hover/card:opacity-100 focus-visible:opacity-100"
    >
      <X aria-hidden />
    </Button>
  );
}

/** A reply to a decision with no options, or beside them: one line, Enter sends. */
function CardReply({ onSend }: { onSend: (text: string) => void }) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (open) inputRef.current?.focus();
  }, [open]);
  if (!open) {
    return (
      <Button type="button" variant="text" size="xs" onClick={() => setOpen(true)}>
        Reply…
      </Button>
    );
  }
  return (
    <form
      className="flex min-w-0 flex-1 basis-full items-center gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        if (!text.trim()) return;
        onSend(text);
        setText('');
        setOpen(false);
      }}
    >
      <input
        ref={inputRef}
        value={text}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Escape') setOpen(false);
        }}
        placeholder="Your answer"
        aria-label="Your answer"
        className="h-7 min-w-0 flex-1 rounded-md border border-border-subtle bg-surface px-2 text-sm text-foreground outline-none placeholder:text-foreground-passive focus-visible:ring-1 focus-visible:ring-ring"
      />
      <Button type="submit" variant="secondary" size="xs" disabled={!text.trim()}>
        Send
      </Button>
    </form>
  );
}

/**
 * A card that waits on the developer: a decision, with its answers as buttons, or something they
 * need to know now. Once answered it keeps the answer and waits for the conductor to take it on.
 */
function NeedsYouCard({
  card,
  chatName,
  nowMs,
  ready,
  onAnswer,
  onDismiss,
  onOpenChat,
}: {
  card: BoardCard;
  chatName: string | null;
  nowMs: number;
  ready: boolean;
  onAnswer: (answer: string) => void;
  onDismiss: () => void;
  onOpenChat: (() => void) | null;
}) {
  const decision = card.kind === 'decision';
  return (
    <article
      aria-label={`${decision ? 'Decision' : 'Attention'}: ${card.title}`}
      className="group/card rounded-lg border border-border-subtle bg-surface-emphasis px-4 py-3 motion-safe:animate-in motion-safe:duration-300 motion-safe:fade-in"
    >
      <div className="flex items-start gap-2.5">
        <StateGlyph
          state={decision ? 'needs-you' : 'error'}
          size="sm"
          className="mt-[0.45em] shrink-0"
        />
        <div className="min-w-0 flex-1">
          <h3 className="text-sm leading-snug font-semibold text-pretty text-foreground select-text">
            <InlineText text={card.title} />
          </h3>
          {card.body && (
            <p className="mt-1 text-sm text-pretty text-foreground-body select-text">
              <InlineText text={card.body} />
            </p>
          )}
          <div className="mt-1 flex items-center gap-1.5 text-tiny text-foreground-passive">
            {chatName && onOpenChat ? (
              <button
                type="button"
                onClick={onOpenChat}
                className="truncate underline-offset-2 hover:text-foreground-muted hover:underline"
              >
                {chatName}
              </button>
            ) : chatName ? (
              <span className="truncate">{chatName}</span>
            ) : null}
            {chatName && <span aria-hidden>·</span>}
            <span className="shrink-0 tabular-nums">{formatAge(card.updatedAt, nowMs)}</span>
          </div>
          {card.answer ? (
            <div className="mt-2.5 flex flex-wrap items-center gap-x-2 text-xs text-foreground-muted">
              <span>
                You answered <span className="text-foreground">“{card.answer}”</span>
                <span className="text-foreground-passive"> · the conductor is on it</span>
              </span>
              {ready && <CardReply onSend={onAnswer} />}
            </div>
          ) : (
            decision && (
              <div className="mt-2.5 flex flex-wrap items-center gap-2">
                {card.options.map((option) => (
                  <Button
                    key={option}
                    type="button"
                    variant="secondary"
                    size="xs"
                    disabled={!ready}
                    onClick={() => onAnswer(option)}
                  >
                    {option}
                  </Button>
                ))}
                {ready && <CardReply onSend={onAnswer} />}
              </div>
            )
          )}
        </div>
        <DismissButton label="Dismiss" onClick={onDismiss} />
      </div>
    </article>
  );
}

/** A short note on where things stand: no frame, a quiet mark, and the conductor removes it. */
function UpdateCard({
  card,
  chatName,
  nowMs,
  onDismiss,
}: {
  card: BoardCard;
  chatName: string | null;
  nowMs: number;
  onDismiss: () => void;
}) {
  return (
    <article
      aria-label={`Update: ${card.title}`}
      className="group/card flex items-start gap-2.5 rounded-md px-1 py-1.5 motion-safe:animate-in motion-safe:duration-300 motion-safe:fade-in"
    >
      <StateGlyph state="done" size="sm" className="mt-[0.45em] shrink-0" />
      <div className="min-w-0 flex-1">
        <p className="text-sm text-pretty text-foreground select-text">
          <InlineText text={card.title} />
          <span className="ml-2 text-tiny text-foreground-passive tabular-nums">
            {chatName ? `${chatName} · ` : ''}
            {formatAge(card.updatedAt, nowMs)}
          </span>
        </p>
        {card.body && (
          <p className="mt-0.5 text-sm text-pretty text-foreground-muted select-text">
            <InlineText text={card.body} />
          </p>
        )}
      </div>
      <DismissButton label="Dismiss" onClick={onDismiss} />
    </article>
  );
}

/** Four short bars, filled up to the work's stage, and the stage in words. */
function StageMeter({ step, label }: { step: number; label: string }) {
  return (
    <span className="flex shrink-0 items-center gap-2" title={`Stage: ${label}`}>
      <span aria-hidden className="flex gap-0.5">
        {BOARD_STAGES.map((stage, index) => (
          <span
            key={stage}
            className={cn(
              'h-1 w-3 rounded-full',
              index < step ? 'bg-foreground-muted' : 'bg-foreground/12'
            )}
          />
        ))}
      </span>
      <span className="w-[4.5rem] text-tiny text-foreground-muted">{label}</span>
    </span>
  );
}

/** One chat: its live state (from Maestro), what its work is, and how far it has got. */
function WorkRow({ row, onOpen }: { row: BoardRowView; onOpen: () => void }) {
  const detail = row.what ?? (row.live.glyph === 'working' ? null : row.summary);
  return (
    <li>
      <button
        type="button"
        onClick={onOpen}
        title={`Open ${row.name}`}
        className="group/row flex w-full min-w-0 items-center gap-3 rounded-md px-2 py-2 text-left transition-colors outline-none hover:bg-surface-hover focus-visible:ring-1 focus-visible:ring-ring"
      >
        <StateGlyph state={row.live.glyph} size="sm" className="shrink-0" />
        <span className="flex min-w-0 flex-1 items-baseline gap-2">
          <span className="shrink-0 text-sm text-foreground">{row.name}</span>
          <span className="shrink-0 text-tiny text-foreground-passive">{row.live.label}</span>
          {detail && (
            <span className="min-w-0 truncate text-sm text-foreground-muted">{detail}</span>
          )}
        </span>
        {row.stage && <StageMeter step={row.stageStep} label={STAGE_LABELS[row.stage]} />}
        <ArrowUpRight
          aria-hidden
          className="size-3.5 shrink-0 text-foreground-passive opacity-0 group-hover/row:opacity-100"
        />
      </button>
    </li>
  );
}

/** The developer's last message and the conductor's answer, under the board for a while. */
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
  const exchange = latestExchange(session.entries, nowMs);
  if (!exchange || hidden === exchange.developer.id) return null;
  const last = exchange.replies.at(-1);
  return (
    <section
      aria-label="Your last message"
      className="mb-2 rounded-lg border border-border-subtle bg-surface-emphasis px-4 py-3"
    >
      <div className="flex items-start gap-2">
        <p className="min-w-0 flex-1 truncate text-xs text-foreground-muted">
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
        <div
          className={cn(
            'mt-1.5 max-h-24 overflow-y-auto text-sm select-text',
            last.kind === 'error' ? 'text-foreground-warning' : 'text-foreground-body'
          )}
        >
          <div className="-mb-2">
            <Markdown content={withoutImages(last.text)} variant="compact" onOpenLink={openLink} />
          </div>
        </div>
      ) : session.busy ? (
        <div className="mt-2 flex items-center gap-2 text-xs text-foreground-muted">
          <ConductorStateGlyph glyph="working" />
          <span>{session.activity ?? 'Working…'}</span>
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
  /** Shows a chat's own tab (its agent). */
  onOpenChat: (chatId: string) => void;
  /** Switches the Conductor tab to the chat with the conductor. */
  onShowThread: () => void;
}

/**
 * A task's board: what the developer needs to decide or know, put there and taken down by the
 * conductor, then one row per chat with its live state and how far its work has got. When
 * nothing needs them it is a single quiet line and the rows. Under it, the composer, so the
 * conductor can be told something without switching to the chat.
 */
export const ConductorBoardPanel = observer(function ConductorBoardPanel({
  session,
  ready,
  enabled,
  autoFocus,
  onFocus,
  rows,
  onOpenChat,
  onShowThread,
}: ConductorBoardPanelProps) {
  const [panel, setPanel] = useState<HTMLDivElement | null>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const { board, busy, loaded, draft, images, status } = session;
  const view = buildBoardView(board, rows);
  const nowMs = useNow(15_000);
  const hudClearance = useHudClearance(panel);
  const canSend = ready && loaded && (draft.trim().length > 0 || images.length > 0);
  const chatName = (chatId: string | null) =>
    chatId ? (rows.find((row) => row.chatId === chatId)?.name ?? null) : null;

  useEffect(() => {
    if (autoFocus) composerRef.current?.focus({ preventScroll: true });
  }, [autoFocus, loaded, ready]);

  const send = () => {
    if (!canSend) return;
    session.send(draft, images);
    session.setDraft('');
    session.clearImages();
  };

  return (
    <div
      ref={setPanel}
      className="@container/board flex h-full min-h-0 flex-col"
      onFocus={onFocus}
      data-testid="conductor-board"
    >
      <div className={cn('min-h-0 flex-1 overflow-y-auto', GUTTER)}>
        <div className={cn(COLUMN, 'flex flex-col gap-8 pt-8 pb-10')}>
          {view.needsYou.length > 0 ? (
            <section aria-label="Needs you">
              <SectionLabel meta={view.needsYou.length}>Needs you</SectionLabel>
              <div className="flex flex-col gap-2.5">
                {view.needsYou.map((card) => {
                  const about = card.chatId;
                  return (
                    <NeedsYouCard
                      key={card.key}
                      card={card}
                      chatName={chatName(about)}
                      nowMs={nowMs}
                      ready={ready}
                      onAnswer={(answer) => session.answerCard(card.key, answer)}
                      onDismiss={() => session.dismissCard(card.key)}
                      onOpenChat={about ? () => onOpenChat(about) : null}
                    />
                  );
                })}
              </div>
            </section>
          ) : (
            <div className="flex items-center gap-2.5 px-1" role="status">
              <StateGlyph state={busy ? 'working' : 'done'} size="sm" />
              <span className="text-base text-foreground">
                {!loaded ? 'Loading…' : 'Nothing needs you.'}
              </span>
              {status?.headline && view.updates.length === 0 && (
                <span className="min-w-0 truncate text-sm text-foreground-muted">
                  {status.headline}
                </span>
              )}
            </div>
          )}

          {view.updates.length > 0 && (
            <section aria-label="Updates">
              <SectionLabel>Updates</SectionLabel>
              <div className="flex flex-col gap-0.5">
                {view.updates.map((card) => (
                  <UpdateCard
                    key={card.key}
                    card={card}
                    chatName={chatName(card.chatId)}
                    nowMs={nowMs}
                    onDismiss={() => session.dismissCard(card.key)}
                  />
                ))}
              </div>
            </section>
          )}

          {view.rows.length > 0 && (
            <section aria-label="Work">
              <SectionLabel>Work</SectionLabel>
              <ul className="-mx-2 flex flex-col">
                {view.rows.map((row) => (
                  <WorkRow key={row.chatId} row={row} onOpen={() => onOpenChat(row.chatId)} />
                ))}
              </ul>
            </section>
          )}
        </div>
      </div>

      <div className={cn('shrink-0 overflow-hidden', GUTTER)}>
        <div
          className={cn(
            COLUMN,
            'pt-1 motion-safe:transition-[padding-bottom] motion-safe:duration-150 motion-safe:ease-out'
          )}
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
          {ready && busy && !latestExchange(session.entries, nowMs) && (
            <div className="mb-1.5 flex h-6 min-w-0 items-center gap-2 text-tiny text-foreground-muted">
              <ConductorStateGlyph glyph="working" />
              <span className="min-w-0 truncate">{session.activity ?? 'Working…'}</span>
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
  );
});
