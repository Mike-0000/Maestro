import type { StateGlyphState } from '@emdash/ui/react/components';
import {
  BOARD_STAGES,
  sortedBoardCards,
  type BoardCard,
  type BoardProgress,
  type BoardStage,
  type ConductorBoard,
} from '../../../api/chat-conductor/board';
import type { ChatConductorEntry } from '../../../api/chat-conductor/thread';

/** One chat of the task, as its board row shows it. */
export type BoardRow = {
  chatId: string;
  name: string;
  /** "Claude", "Codex"; null when not known. */
  providerLabel: string | null;
  /** Live, from Maestro's own state: what the agent is doing right now. */
  live: { label: string; glyph: StateGlyphState };
  /** What the agent reported it finished, in a few words, when it is done. */
  summary: string | null;
};

/** An agent's live state as a board row shows it: the kit's mark and a word or two. */
export function liveState(entry: {
  status: string;
  notificationType: string | null;
  seen: boolean;
}): BoardRow['live'] {
  switch (entry.status) {
    case 'working':
      return { label: 'Working', glyph: 'working' };
    case 'awaiting-input':
      return {
        label: entry.notificationType === 'permission_prompt' ? 'Needs permission' : 'Needs you',
        glyph: 'needs-you',
      };
    case 'error':
      return { label: 'Error', glyph: 'error' };
    case 'completed':
      // A finish not looked at yet is the bright ring, as in the sidebar.
      return { label: 'Done', glyph: entry.seen ? 'done' : 'unread' };
    default:
      return { label: 'Idle', glyph: 'idle' };
  }
}

/** A row with what the conductor said of its chat's work. */
export type BoardRowView = BoardRow & {
  stage: BoardStage | null;
  /** 1 to 4: how far along the stages the work is; 0 without a stage. */
  stageStep: number;
  what: string | null;
};

export type BoardView = {
  /** Decisions and attention cards: what waits on the developer. */
  needsYou: BoardCard[];
  updates: BoardCard[];
  rows: BoardRowView[];
  /** Nothing on the board asks anything of the developer. */
  clear: boolean;
};

export function buildBoardView(board: ConductorBoard, rows: readonly BoardRow[]): BoardView {
  const cards = sortedBoardCards(board.cards);
  const progress = new Map<string, BoardProgress>(
    board.progress.map((item) => [item.chatId, item])
  );
  const needsYou = cards.filter((card) => card.kind !== 'update');
  return {
    needsYou,
    updates: cards.filter((card) => card.kind === 'update'),
    rows: rows.map((row) => {
      const item = progress.get(row.chatId);
      return {
        ...row,
        stage: item?.stage ?? null,
        stageStep: item ? BOARD_STAGES.indexOf(item.stage) + 1 : 0,
        what: item?.what ?? null,
      };
    }),
    clear: needsYou.length === 0,
  };
}

/** The words for a stage on the board. */
export const STAGE_LABELS: Record<BoardStage, string> = {
  in_progress: 'In progress',
  finished: 'Finished',
  pushed: 'Pushed',
  live: 'Live',
};

/** How long the developer's last exchange with the conductor stays under the board. */
export const EXCHANGE_SHOWN_MS = 30 * 60_000;

type DeveloperEntry = Extract<ChatConductorEntry, { kind: 'developer' }>;
type ReplyEntry = Extract<ChatConductorEntry, { kind: 'conductor' | 'error' }>;

/**
 * The developer's last message to the conductor and what it answered, for the board's footer:
 * someone who types from the board sees the reply there without switching to the chat. Null when
 * they have not written lately.
 */
export function latestExchange(
  entries: readonly ChatConductorEntry[],
  nowMs: number,
  maxAgeMs = EXCHANGE_SHOWN_MS
): { developer: DeveloperEntry; replies: ReplyEntry[] } | null {
  let index = entries.length - 1;
  while (index >= 0 && entries[index]?.kind !== 'developer') index--;
  const developer = entries[index];
  if (!developer || developer.kind !== 'developer') return null;
  const at = Date.parse(developer.at);
  if (Number.isNaN(at) || nowMs - at > maxAgeMs) return null;
  const replies = entries
    .slice(index + 1)
    .filter((entry): entry is ReplyEntry => entry.kind === 'conductor' || entry.kind === 'error');
  return { developer, replies };
}
