import { EmptyState, StateGlyph, type StateGlyphState } from '@emdash/ui/react/components';
import { MetaLine } from '@emdash/ui/react/patterns';
import { Badge, Button, RelativeTime, Textarea } from '@emdash/ui/react/primitives';
import { observer } from 'mobx-react-lite';
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { cn } from '@core/primitives/styling/browser/cn';
import type { ReviewDetail, ReviewRef } from '../../api/types';
import { LineageStrip } from './lineage-strip';
import {
  OVERALL_COMMENT_MAX,
  ReviewBoardStore,
  type BoardStatus,
  type FeedbackCounts,
} from './review-board-store';
import { ReviewLightbox } from './review-lightbox';
import { ReviewTile, type TileLayout } from './review-tile';

/** Agent notes longer than this start folded to three lines. */
const LONG_NOTES_CHARS = 280;

type ReviewBoardProps = {
  reviewRef: Pick<ReviewRef, 'projectId' | 'workspaceId' | 'reviewId'>;
  className?: string;
};

/**
 * A review board: the images and videos an agent presented, each with a verdict and a comment,
 * an overall comment and "Send feedback". Also how an agent simply shows media to the developer,
 * so it reads as a calm gallery first: one item fills the pane, two sit side by side, more form
 * a grid, and the feedback controls stay quiet until used.
 */
export const ReviewBoard = observer(function ReviewBoard({
  reviewRef,
  className,
}: ReviewBoardProps) {
  const [store] = useState(() => new ReviewBoardStore(reviewRef));
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null);

  const galleryRef = useRef<HTMLDivElement>(null);
  const lightboxOpen = lightboxIndex !== null;

  useEffect(() => {
    store.start();
    return () => store.dispose();
  }, [store]);

  // Tile videos pause while the lightbox is open, so one clip never plays behind another. The
  // lightbox renders in a portal outside the gallery, so its own player is not touched.
  useEffect(() => {
    if (!lightboxOpen) return;
    for (const video of galleryRef.current?.querySelectorAll('video') ?? []) video.pause();
  }, [lightboxOpen]);

  const shell = cn('@container/review flex h-full min-h-0 flex-col bg-(--em-surface)', className);
  const { load, detail } = store;

  if (!detail) {
    return (
      <div className={shell}>
        {load.status === 'error' ? (
          <EmptyState
            size="page"
            bare
            tone="error"
            label="This review cannot be shown"
            description={load.message}
            action={
              <Button variant="text" onClick={() => store.retry()}>
                Try again
              </Button>
            }
          />
        ) : (
          <EmptyState size="page" bare tone="loading" label="Opening the review…" />
        )}
      </div>
    );
  }

  const shown = store.shown;
  const items = shown?.review.items ?? [];

  return (
    <div className={shell}>
      <div ref={galleryRef} className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex w-full max-w-[90rem] flex-col gap-5 px-5 pt-5 pb-6">
          <BoardHeader store={store} current={detail} shown={shown} />
          {shown ? (
            <>
              {shown.review.notes?.trim() ? (
                <AgentNotes key={shown.review.id} notes={shown.review.notes.trim()} />
              ) : null}
              {items.length === 0 ? (
                <EmptyState
                  label="Nothing to look at"
                  description="The agent presented this board without any images or videos."
                />
              ) : (
                <ItemGrid store={store} detail={shown} onOpen={setLightboxIndex} />
              )}
            </>
          ) : (
            <PastRoundState store={store} />
          )}
        </div>
      </div>
      <BoardFooter store={store} />
      <ReviewLightbox
        store={store}
        items={items}
        index={lightboxIndex}
        onIndexChange={setLightboxIndex}
        onClose={() => setLightboxIndex(null)}
      />
    </div>
  );
});

function statusMark(status: BoardStatus): { glyph: StateGlyphState; words: string } {
  switch (status.kind) {
    case 'waiting':
      return { glyph: 'needs-you', words: 'Waiting for you' };
    case 'sending':
      return { glyph: 'working', words: 'Sending' };
    case 'sent':
      return { glyph: 'done', words: 'Sent' };
    case 'undelivered':
      return { glyph: 'error', words: 'Not delivered' };
  }
}

const BoardHeader = observer(function BoardHeader({
  store,
  current,
  shown,
}: {
  store: ReviewBoardStore;
  current: ReviewDetail;
  shown: ReviewDetail | null;
}) {
  const review = shown?.review ?? current.review;
  const past = store.viewingPast;
  const mark: { glyph: StateGlyphState; words: string } = past
    ? review.status === 'submitted'
      ? { glyph: 'done', words: 'Sent' }
      : { glyph: 'idle', words: 'Not sent' }
    : statusMark(store.status);
  const itemCount = review.items.length;
  const roundOnScreen = past
    ? current.lineage.find((round) => round.id === store.pastRound?.reviewId)
    : undefined;

  return (
    <header className="flex flex-col gap-2.5">
      <div className="flex min-w-0 flex-col gap-1">
        <div className="flex min-w-0 items-center gap-2">
          <h2
            className="min-w-0 truncate text-base font-semibold text-foreground"
            title={review.title}
          >
            {roundOnScreen?.title ?? review.title}
          </h2>
          {review.round > 1 || current.lineage.length > 1 ? (
            <Badge className="shrink-0 tabular-nums">
              Round {roundOnScreen?.round ?? review.round}
            </Badge>
          ) : null}
        </div>
        <MetaLine
          glyph={<StateGlyph state={mark.glyph} size="sm" />}
          start={[
            mark.words,
            current.review.agentName,
            `${itemCount} ${itemCount === 1 ? 'item' : 'items'}`,
            <RelativeTime key="age" value={review.createdAt} />,
          ]}
        />
      </div>
      <LineageStrip
        lineage={current.lineage}
        currentId={current.review.id}
        shownId={store.pastRound?.reviewId ?? current.review.id}
        onSelect={(reviewId) => store.viewRound(reviewId)}
      />
      {past ? (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-foreground-muted">
          <span>An earlier round, read-only.</span>
          <Button variant="text" size="xs" onClick={() => store.backToCurrent()}>
            Back to current
          </Button>
        </div>
      ) : null}
    </header>
  );
});

function AgentNotes({ notes }: { notes: string }) {
  const long = notes.length > LONG_NOTES_CHARS || notes.split('\n').length > 3;
  const [expanded, setExpanded] = useState(false);
  return (
    <section aria-label="Agent's notes" className="flex max-w-[45rem] flex-col items-start gap-1">
      <p
        className={cn(
          'text-sm whitespace-pre-wrap text-foreground-body',
          long && !expanded && 'line-clamp-3'
        )}
      >
        {notes}
      </p>
      {long ? (
        <Button
          variant="text"
          size="xs"
          aria-expanded={expanded}
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded ? 'Show less' : 'Show more'}
        </Button>
      ) : null}
    </section>
  );
}

function layoutFor(count: number): TileLayout {
  if (count === 1) return 'single';
  if (count === 2) return 'pair';
  return 'grid';
}

const GRID_CLASS: Record<TileLayout, string> = {
  single: 'grid grid-cols-1',
  // Two items share the width once there is room for both to stay legible.
  pair: 'grid grid-cols-1 gap-4 @[36rem]/review:grid-cols-2',
  grid: 'grid grid-cols-[repeat(auto-fill,minmax(220px,1fr))] gap-4',
};

const ItemGrid = observer(function ItemGrid({
  store,
  detail,
  onOpen,
}: {
  store: ReviewBoardStore;
  detail: ReviewDetail;
  onOpen: (index: number) => void;
}) {
  const items = detail.review.items;
  const layout = layoutFor(items.length);
  return (
    <div role="list" aria-label="Items" className={GRID_CLASS[layout]}>
      {items.map((item, index) => (
        <div role="listitem" key={item.id} className="min-w-0">
          <ReviewTile store={store} item={item} index={index} layout={layout} onOpen={onOpen} />
        </div>
      ))}
    </div>
  );
});

const PastRoundState = observer(function PastRoundState({ store }: { store: ReviewBoardStore }) {
  const round = store.pastRound;
  if (round?.load.status === 'error') {
    return (
      <EmptyState
        tone="error"
        label="That round cannot be shown"
        description={round.load.message}
        action={
          <Button variant="text" onClick={() => store.backToCurrent()}>
            Back to current
          </Button>
        }
      />
    );
  }
  return <EmptyState tone="loading" label="Opening the round…" />;
});

function countWords(counts: FeedbackCounts): string {
  const parts: string[] = [];
  if (counts.liked > 0) parts.push(`${counts.liked} liked`);
  if (counts.disliked > 0) parts.push(`${counts.disliked} disliked`);
  if (counts.unrated > 0) parts.push(`${counts.unrated} not rated`);
  return parts.join(' · ');
}

/**
 * The bottom of the board, shaped like the chat composer: the overall comment, the counts and
 * the one primary action. After sending it says where the feedback went instead.
 */
const BoardFooter = observer(function BoardFooter({ store }: { store: ReviewBoardStore }) {
  const detail = store.detail;
  if (!detail) return null;
  const agent = detail.review.agentName || 'the agent';

  let body: ReactNode;
  if (store.viewingPast) {
    const shown = store.shown?.review;
    body = (
      <div className="flex min-h-11 items-center gap-3 px-3 py-2">
        <span className="min-w-0 flex-1 truncate text-xs text-foreground-muted">
          {shown?.feedback ? (
            <>
              Round {shown.round} was sent <RelativeTime value={shown.feedback.submittedAt} />
            </>
          ) : (
            'This round was not sent.'
          )}
        </span>
        <Button variant="secondary" size="sm" onClick={() => store.backToCurrent()}>
          Back to current
        </Button>
      </div>
    );
  } else if (detail.review.status === 'submitted') {
    body = <SentFooter store={store} agent={agent} />;
  } else {
    body = <DraftFooter store={store} agent={agent} />;
  }

  return (
    <footer className="shrink-0 px-5 pt-1 pb-4">
      <div className="mx-auto w-full max-w-[90rem] rounded-lg bg-surface-emphasis">{body}</div>
    </footer>
  );
});

const DraftFooter = observer(function DraftFooter({
  store,
  agent,
}: {
  store: ReviewBoardStore;
  agent: string;
}) {
  const send = () => void store.submit();
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      if (store.canSend) send();
    }
  };
  return (
    <>
      <Textarea
        bare
        rows={1}
        value={store.draft.overall}
        maxLength={OVERALL_COMMENT_MAX}
        placeholder={`Overall comment for ${agent}`}
        aria-label="Overall comment"
        readOnly={store.readOnly}
        onChange={(event) => store.setOverall(event.currentTarget.value)}
        onKeyDown={onKeyDown}
        className="max-h-40 min-h-9 w-full resize-none rounded-t-lg px-3 pt-2.5 pb-0 text-sm focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset"
      />
      <div className="flex items-center gap-3 px-3 pt-1 pb-2.5">
        <span className="min-w-0 flex-1 truncate text-tiny text-foreground-passive tabular-nums">
          {store.actionError ? (
            <span className="text-xs text-foreground-error" role="alert">
              {store.actionError}
            </span>
          ) : (
            countWords(store.counts)
          )}
        </span>
        <Button
          variant="primary"
          size="sm"
          disabled={!store.canSend}
          onClick={send}
          title="Send feedback (Ctrl+Enter)"
        >
          {store.submitting ? 'Sending…' : 'Send feedback'}
        </Button>
      </div>
    </>
  );
});

const SentFooter = observer(function SentFooter({
  store,
  agent,
}: {
  store: ReviewBoardStore;
  agent: string;
}) {
  const status = store.status;
  const overall = store.shownFeedback.overall.trim();
  const { glyph } = statusMark(status);
  let words: ReactNode;
  switch (status.kind) {
    case 'undelivered':
      words = `Not delivered to ${agent}${status.detail ? `: ${status.detail}` : ''}`;
      break;
    case 'sending':
      words = `Sending to ${agent}…`;
      break;
    default:
      words = (
        <>
          Sent to {agent}
          {status.kind === 'sent' && status.at ? (
            <>
              {' · '}
              <RelativeTime value={status.at} />
            </>
          ) : null}
        </>
      );
  }
  return (
    <>
      {overall ? (
        <p className="px-3 pt-2.5 text-sm whitespace-pre-wrap text-foreground-body">{overall}</p>
      ) : null}
      <div className="flex min-h-11 items-center gap-3 px-3 py-2">
        <StateGlyph state={glyph} size="sm" />
        <span className="min-w-0 flex-1 text-xs text-foreground-muted" role="status">
          {store.actionError ? (
            <span className="text-foreground-error">{store.actionError}</span>
          ) : (
            words
          )}
        </span>
        <span className="hidden shrink-0 text-tiny text-foreground-passive tabular-nums @[30rem]/review:inline">
          {countWords(store.counts)}
        </span>
        {status.kind === 'undelivered' ? (
          <Button
            variant="primary"
            size="sm"
            disabled={store.redelivering}
            onClick={() => void store.redeliver()}
          >
            {store.redelivering ? 'Sending…' : 'Send again'}
          </Button>
        ) : null}
      </div>
    </>
  );
});
