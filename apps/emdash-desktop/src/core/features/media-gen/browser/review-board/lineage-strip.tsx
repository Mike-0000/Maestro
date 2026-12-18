import { Button } from '@emdash/ui/react/primitives';
import { ChevronRight } from 'lucide-react';
import { Fragment } from 'react';
import { cn } from '@core/primitives/styling/browser/cn';
import type { ReviewSummary } from '../../api/types';

type LineageStripProps = {
  /** Oldest first, the current review included. */
  lineage: readonly ReviewSummary[];
  /** The review this tab is for. */
  currentId: string;
  /** The round on screen: the current one or an earlier one. */
  shownId: string;
  onSelect: (reviewId: string) => void;
};

function roundFacts(round: ReviewSummary, current: boolean): string {
  if (current) return 'now';
  if (round.status === 'pending') return 'not sent';
  if (round.liked > 0) return `${round.liked} liked`;
  if (round.disliked > 0) return `${round.disliked} disliked`;
  return 'sent';
}

/**
 * The rounds that led to this review, as a quiet row of chips joined by chevrons ("Round 1 ·
 * 2 liked › Round 2 · now"). The chip on screen sits on the selected surface; picking an earlier
 * one shows it read-only in the same tab. Scrolls sideways when there are many rounds.
 */
export function LineageStrip({ lineage, currentId, shownId, onSelect }: LineageStripProps) {
  if (lineage.length < 2) return null;
  return (
    <nav aria-label="Rounds" className="-mx-1 overflow-x-auto">
      <ol className="flex w-max items-center gap-0.5 px-1 py-0.5">
        {lineage.map((round, index) => {
          const current = round.id === currentId;
          const shown = round.id === shownId;
          return (
            <Fragment key={round.id}>
              {index > 0 ? (
                <li aria-hidden className="text-foreground-passive">
                  <ChevronRight className="size-3" />
                </li>
              ) : null}
              <li>
                <Button
                  variant="ghost"
                  size="xs"
                  aria-current={shown ? 'page' : undefined}
                  title={round.title}
                  onClick={() => onSelect(round.id)}
                  className={cn(
                    'px-2 text-xs',
                    shown
                      ? 'bg-surface-selected text-foreground hover:bg-surface-selected'
                      : 'text-foreground-muted'
                  )}
                >
                  <span>Round {round.round}</span>
                  <span className="text-foreground-passive">· {roundFacts(round, current)}</span>
                </Button>
              </li>
            </Fragment>
          );
        })}
      </ol>
    </nav>
  );
}
