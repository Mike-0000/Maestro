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

/** One chat of the task, as the board shows it. */
export type BoardRow = {
  chatId: string;
  name: string;
  /** "Claude", "Codex"; null when not known. */
  providerLabel: string | null;
  /** Live, from Maestro's own state: what the agent is doing right now. */
  live: { label: string; glyph: StateGlyphState };
  /** What the agent reported it finished, in a few words, when it is done. */
  summary: string | null;
  /** Sub-agents running inside the chat's agent right now; absent or 0 for none. */
  helpers?: number;
};

/** An agent's live state as the board shows it: the kit's mark and a word or two. */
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

/**
 * A stop on the delivery line: the four stages work moves through on its way out, and before
 * them the place where a chat waits whose work the conductor has not described yet.
 */
export type BoardLaneId = 'standby' | BoardStage;

/** A chat with what the conductor said of its work, and where that puts it on the line. */
export type BoardRowView = BoardRow & {
  stage: BoardStage | null;
  /** 1 to 4: how far along the stages the work is; 0 without a stage. */
  stageStep: number;
  what: string | null;
  /** The stop its work sits at. */
  lane: BoardLaneId;
  /** 0 for standing by, then 1 to 4: the stop's place on the line. */
  laneStep: number;
};

export type BoardLane = {
  id: BoardLaneId;
  label: string;
  rows: BoardRowView[];
  /** Some chat's work has got this far or further: the line is inked up to here. */
  reached: boolean;
  /** An agent at this stop is working right now: the line towards the next stop moves. */
  flowing: boolean;
};

export type BoardView = {
  /** Decisions and attention cards: what waits on the developer. The first is the hero. */
  needsYou: BoardCard[];
  updates: BoardCard[];
  rows: BoardRowView[];
  /** The delivery line's five stops, in order, each with the chats at it. */
  lanes: BoardLane[];
  /** Nothing on the board asks anything of the developer. */
  clear: boolean;
};

/** The words for a stage on the board. */
export const STAGE_LABELS: Record<BoardStage, string> = {
  in_progress: 'In progress',
  finished: 'Finished',
  pushed: 'Pushed',
  live: 'Live',
};

const LANE_IDS: readonly BoardLaneId[] = ['standby', ...BOARD_STAGES];

export const LANE_LABELS: Record<BoardLaneId, string> = {
  standby: 'Standing by',
  ...STAGE_LABELS,
};

/**
 * Where a chat sits on the delivery line. The conductor's stage decides. Without one, an agent
 * that is busy right now (working, or stopped mid-work on a question) is plainly in progress,
 * and any other stands by.
 */
export function laneOf(stage: BoardStage | null, glyph: StateGlyphState): BoardLaneId {
  if (stage) return stage;
  return glyph === 'working' || glyph === 'needs-you' ? 'in_progress' : 'standby';
}

function buildLanes(rows: readonly BoardRowView[]): BoardLane[] {
  // Standing by is before the line starts, so it never counts as ground covered.
  const furthest = Math.max(0, ...rows.map((row) => LANE_IDS.indexOf(row.lane)));
  return LANE_IDS.map((id, index) => {
    const here = rows.filter((row) => row.lane === id);
    return {
      id,
      label: LANE_LABELS[id],
      rows: here,
      reached: index > 0 && index <= furthest,
      flowing: here.some((row) => row.live.glyph === 'working'),
    };
  });
}

export function buildBoardView(board: ConductorBoard, rows: readonly BoardRow[]): BoardView {
  const cards = sortedBoardCards(board.cards);
  const progress = new Map<string, BoardProgress>(
    board.progress.map((item) => [item.chatId, item])
  );
  const needsYou = cards.filter((card) => card.kind !== 'update');
  const views = rows.map((row): BoardRowView => {
    const item = progress.get(row.chatId);
    // An agent at work is in progress, whatever the conductor last said: a later stage was about
    // the work before this, until the conductor (or the brain) catches up.
    const stale = row.live.glyph === 'working' && !!item && item.stage !== 'in_progress';
    const stage = stale ? 'in_progress' : (item?.stage ?? null);
    const lane = laneOf(stage, row.live.glyph);
    return {
      ...row,
      stage,
      stageStep: stage ? BOARD_STAGES.indexOf(stage) + 1 : 0,
      what: stale ? null : (item?.what ?? null),
      lane,
      laneStep: LANE_IDS.indexOf(lane),
    };
  });
  return {
    needsYou,
    updates: cards.filter((card) => card.kind === 'update'),
    rows: views,
    lanes: buildLanes(views),
    clear: needsYou.length === 0,
  };
}

/** The live marks of an agent that is neither at work nor stopped on something. */
const AT_REST: ReadonlySet<StateGlyphState> = new Set(['idle', 'done', 'unread']);

/**
 * One short line under a clear board's headline: how many of the task's agents are at work.
 * Null without agents, and null when an agent has stopped on a question or an error, which
 * "no agent is working" would paper over.
 */
export function quietLine(rows: readonly Pick<BoardRow, 'live'>[]): string | null {
  const total = rows.length;
  if (total === 0) return null;
  const working = rows.filter((row) => row.live.glyph === 'working').length;
  if (working === 0) {
    return rows.every((row) => AT_REST.has(row.live.glyph)) ? 'No agent is working.' : null;
  }
  if (working === total) {
    return total === 1 ? 'The agent is working.' : `All ${total} agents are working.`;
  }
  return `${working} of ${total} agents ${working === 1 ? 'is' : 'are'} working.`;
}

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
