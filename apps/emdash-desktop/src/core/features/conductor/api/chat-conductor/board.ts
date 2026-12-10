import { z } from 'zod';

/**
 * A task's board: what its conductor shows the developer in place of the thread, by default. It
 * is kept small on purpose. The conductor is its only writer, so one reader of every chat decides
 * what is worth the developer's attention, and agents never write to it themselves (their output
 * is untrusted, and they do not know what the developer already knows). It holds:
 *
 * - cards: what the developer needs to decide (`decision`), to know because it matters now
 *   (`attention`), or a short note on where things stand (`update`). The conductor replaces a card
 *   by its key and removes it once it is settled or stale; an empty board means nothing needs
 *   the developer.
 * - progress: per chat, where its work stands on the way out (in progress, finished, pushed,
 *   live) and what it is, in a few words. Whether an agent is working, waiting or done right now
 *   is not stored: the board reads it live from Maestro's own state, with the few-word synopsis
 *   Maestro already shows of a finished agent elsewhere, until the conductor describes the work.
 *
 * - notes: what the developer should be able to read at leisure and come back to, in Markdown: an
 *   answer to a question they asked, a guide for something they have to do themselves (setup
 *   after the code work, how to do something), or information worth keeping. A note is the
 *   conductor's own writing, or a chat's agent's final reply copied word for word when the
 *   conductor chooses to pass it on; agents still never put one up themselves. Notes stay until
 *   the developer marks one done or the conductor takes it down, and outlive the chat they came
 *   from (a setup guide is often needed after its agent is closed). Past the limit the oldest
 *   note the developer has read goes first.
 *
 * Cards and notes the developer dismissed are remembered for a while, so the conductor sees they
 * went and does not put them straight back.
 */

export const BOARD_LIMITS = {
  cards: 8,
  keyChars: 60,
  titleChars: 120,
  bodyChars: 600,
  options: 4,
  optionChars: 60,
  whatChars: 120,
  progress: 30,
  dismissed: 10,
  notes: 12,
  /** A long guide with code fits; a whole document belongs in a file. */
  noteChars: 16_000,
} as const;

export const boardCardKindSchema = z.enum(['decision', 'attention', 'update']);
export type BoardCardKind = z.infer<typeof boardCardKindSchema>;

export const boardStageSchema = z.enum(['in_progress', 'finished', 'pushed', 'live']);
export type BoardStage = z.infer<typeof boardStageSchema>;

/** The stages in the order work moves through them. */
export const BOARD_STAGES: readonly BoardStage[] = boardStageSchema.options;

export const boardCardSchema = z.object({
  /** The conductor's own name for it; putting a card with the same key replaces it. */
  key: z.string().min(1).max(BOARD_LIMITS.keyChars),
  kind: boardCardKindSchema,
  title: z.string().min(1).max(BOARD_LIMITS.titleChars),
  body: z.string().max(BOARD_LIMITS.bodyChars).optional(),
  /** The chat it is about (conversation id), or null for the task as a whole. */
  chatId: z.string().nullable(),
  /** Answers the developer can pick with one click, on a decision. */
  options: z.array(z.string().min(1).max(BOARD_LIMITS.optionChars)).max(BOARD_LIMITS.options),
  /** The option the developer picked, or what they replied; the card waits for the conductor. */
  answer: z
    .string()
    .max(BOARD_LIMITS.optionChars * 4)
    .optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type BoardCard = z.infer<typeof boardCardSchema>;

export const boardProgressSchema = z.object({
  chatId: z.string().min(1),
  stage: boardStageSchema,
  /** What the chat's work is, in a few words ("Board view for the conductor"). */
  what: z.string().max(BOARD_LIMITS.whatChars).optional(),
  updatedAt: z.string(),
});
export type BoardProgress = z.infer<typeof boardProgressSchema>;

export const boardNoteKindSchema = z.enum(['answer', 'guide', 'info']);
export type BoardNoteKind = z.infer<typeof boardNoteKindSchema>;

export const boardNoteAuthorSchema = z.enum(['conductor', 'agent']);
export type BoardNoteAuthor = z.infer<typeof boardNoteAuthorSchema>;

export const boardNoteSchema = z.object({
  key: z.string().min(1).max(BOARD_LIMITS.keyChars),
  kind: boardNoteKindSchema,
  title: z.string().min(1).max(BOARD_LIMITS.titleChars),
  markdown: z.string().min(1).max(BOARD_LIMITS.noteChars),
  /** The chat it came from or is about (conversation id), or null for the task as a whole. */
  chatId: z.string().nullable(),
  /** Whose words: the conductor's own, or the chat's agent's reply copied word for word. */
  author: boardNoteAuthorSchema,
  createdAt: z.string(),
  updatedAt: z.string(),
  /** When the developer opened it; absent while it is new to them. */
  readAt: z.string().optional(),
});
export type BoardNote = z.infer<typeof boardNoteSchema>;

export const boardDismissalSchema = z.object({
  key: z.string(),
  title: z.string(),
  at: z.string(),
});
export type BoardDismissal = z.infer<typeof boardDismissalSchema>;

/** Items read one by one, so one that does not parse is dropped rather than the whole board. */
function lenientArray<Schema extends z.ZodType>(schema: Schema) {
  return z.array(z.unknown()).transform((items): z.infer<Schema>[] =>
    items.flatMap((item) => {
      const parsed = schema.safeParse(item);
      return parsed.success ? [parsed.data as z.infer<Schema>] : [];
    })
  );
}

export const boardSchema = z.object({
  cards: lenientArray(boardCardSchema),
  progress: lenientArray(boardProgressSchema),
  dismissed: lenientArray(boardDismissalSchema),
  /** Absent in boards saved before notes existed. */
  notes: lenientArray(boardNoteSchema).default([]),
  dismissedNotes: lenientArray(boardDismissalSchema).default([]),
});
export type ConductorBoard = z.infer<typeof boardSchema>;

export function emptyBoard(): ConductorBoard {
  return { cards: [], progress: [], dismissed: [], notes: [], dismissedNotes: [] };
}

export function isBoardEmpty(board: ConductorBoard): boolean {
  return board.cards.length === 0 && board.progress.length === 0 && board.notes.length === 0;
}

function cut(text: string, max: number): string {
  const flat = text.trim();
  return flat.length <= max ? flat : flat.slice(0, max - 1).trimEnd() + '…';
}

/** Card keys are compared loosely: "Push approval" and "push-approval" are one card. */
export function normalizeCardKey(key: string): string {
  return (
    key
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, BOARD_LIMITS.keyChars) || 'card'
  );
}

export type BoardPutCard = {
  key: string;
  kind: BoardCardKind;
  title: string;
  body?: string;
  chatId: string | null;
  options?: readonly string[];
};

/**
 * Puts a card on the board: a card with the same key is replaced in place (an answer it carried
 * is dropped, since the conductor has moved on), a new one goes first. Over the limit, the oldest
 * update goes, then the oldest card of any kind.
 */
export function putBoardCard(
  board: ConductorBoard,
  input: BoardPutCard,
  now: string
): { board: ConductorBoard; replaced: boolean; evicted: BoardCard | null } {
  const key = normalizeCardKey(input.key);
  const existing = board.cards.find((card) => card.key === key);
  const options = [
    ...new Set(
      (input.kind === 'decision' ? (input.options ?? []) : [])
        .map((option) => cut(option, BOARD_LIMITS.optionChars))
        .filter(Boolean)
    ),
  ].slice(0, BOARD_LIMITS.options);
  const body = input.body ? cut(input.body, BOARD_LIMITS.bodyChars) : '';
  const card: BoardCard = {
    key,
    kind: input.kind,
    title: cut(input.title, BOARD_LIMITS.titleChars) || 'Untitled',
    ...(body ? { body } : {}),
    chatId: input.chatId,
    options,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };
  let cards = existing
    ? board.cards.map((item) => (item.key === key ? card : item))
    : [card, ...board.cards];
  let evicted: BoardCard | null = null;
  if (cards.length > BOARD_LIMITS.cards) {
    const byAge = [...cards]
      .filter((item) => item.key !== key)
      .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
    evicted = byAge.find((item) => item.kind === 'update') ?? byAge[0] ?? null;
    cards = cards.filter((item) => item !== evicted);
  }
  // A card put back after the developer dismissed it is no longer "dismissed".
  const dismissed = board.dismissed.filter((item) => item.key !== key);
  return { board: { ...board, cards, dismissed }, replaced: existing !== undefined, evicted };
}

/** Takes cards off the board by key; returns the keys that were not on it. */
export function removeBoardCards(
  board: ConductorBoard,
  keys: readonly string[]
): { board: ConductorBoard; removed: BoardCard[]; missing: string[] } {
  const wanted = new Set(keys.map(normalizeCardKey));
  const removed = board.cards.filter((card) => wanted.has(card.key));
  const found = new Set(removed.map((card) => card.key));
  return {
    board: { ...board, cards: board.cards.filter((card) => !wanted.has(card.key)) },
    removed,
    missing: [...wanted].filter((key) => !found.has(key)),
  };
}

/** The developer put a card away themselves. */
export function dismissBoardCard(board: ConductorBoard, key: string, now: string): ConductorBoard {
  const card = board.cards.find((item) => item.key === key);
  if (!card) return board;
  return {
    ...board,
    cards: board.cards.filter((item) => item.key !== key),
    dismissed: [
      ...board.dismissed.filter((item) => item.key !== key),
      { key, title: card.title, at: now },
    ].slice(-BOARD_LIMITS.dismissed),
  };
}

/** The developer answered a card; it stays, marked, until the conductor takes it on. */
export function answerBoardCard(
  board: ConductorBoard,
  key: string,
  answer: string
): ConductorBoard {
  return {
    ...board,
    cards: board.cards.map((card) =>
      card.key === key ? { ...card, answer: cut(answer, BOARD_LIMITS.optionChars * 4) } : card
    ),
  };
}

/** Sets where a chat's work stands, or clears its row's stage with null. */
export function setBoardProgress(
  board: ConductorBoard,
  chatId: string,
  stage: BoardStage | null,
  what: string | undefined,
  now: string
): ConductorBoard {
  const rest = board.progress.filter((item) => item.chatId !== chatId);
  if (stage === null) return { ...board, progress: rest };
  const previous = board.progress.find((item) => item.chatId === chatId);
  const kept = what === undefined ? previous?.what : cut(what, BOARD_LIMITS.whatChars) || undefined;
  const item: BoardProgress = {
    chatId,
    stage,
    ...(kept ? { what: kept } : {}),
    updatedAt: now,
  };
  return { ...board, progress: [...rest, item].slice(-BOARD_LIMITS.progress) };
}

/**
 * A chat's agent started new work: a stage past in progress described the work before it, so the
 * chat is back in progress, without that work's words. Returns the same board when nothing moved.
 */
export function restartBoardChat(
  board: ConductorBoard,
  chatId: string,
  now: string
): ConductorBoard {
  const previous = board.progress.find((item) => item.chatId === chatId);
  if (!previous || previous.stage === 'in_progress') return board;
  const rest = board.progress.filter((item) => item.chatId !== chatId);
  return { ...board, progress: [...rest, { chatId, stage: 'in_progress', updatedAt: now }] };
}

/** A chat left the task for good: what the board said about it goes with it. */
export function dropBoardChat(board: ConductorBoard, chatId: string): ConductorBoard {
  const cards = board.cards.filter((card) => card.chatId !== chatId);
  const progress = board.progress.filter((item) => item.chatId !== chatId);
  if (cards.length === board.cards.length && progress.length === board.progress.length) {
    return board;
  }
  return { ...board, cards, progress };
}

export type BoardPutNote = {
  key: string;
  kind: BoardNoteKind;
  title: string;
  markdown: string;
  chatId: string | null;
  author: BoardNoteAuthor;
};

/** Markdown kept as written, apart from what no reader wants: control characters, edge blanks. */
function cleanMarkdown(text: string): string {
  let clean = '';
  for (const char of text.replace(/\r\n?/g, '\n')) {
    const code = char.codePointAt(0) ?? 0;
    const control = code < 0x20 || (code >= 0x7f && code <= 0x9f);
    if (!control || char === '\n' || char === '\t') clean += char;
  }
  clean = clean.replace(/^\s*\n/, '').trimEnd();
  if (clean.length <= BOARD_LIMITS.noteChars) return clean;
  const marker = '\n\n*[… cut here: the note was too long for the board.]*';
  return clean.slice(0, BOARD_LIMITS.noteChars - marker.length).trimEnd() + marker;
}

/**
 * Puts a note on the board: a note with the same key is replaced in place, and is new to the
 * developer again when what it says changed; a new one goes first. Over the limit, the oldest
 * note the developer has read goes, else the oldest.
 */
export function putBoardNote(
  board: ConductorBoard,
  input: BoardPutNote,
  now: string
): { board: ConductorBoard; replaced: boolean; evicted: BoardNote | null } {
  const key = normalizeCardKey(input.key);
  const existing = board.notes.find((note) => note.key === key);
  const markdown = cleanMarkdown(input.markdown) || '*(empty)*';
  const kept = existing?.readAt !== undefined && existing.markdown === markdown;
  const note: BoardNote = {
    key,
    kind: input.kind,
    title: cut(input.title, BOARD_LIMITS.titleChars) || 'Untitled',
    markdown,
    chatId: input.chatId,
    author: input.author,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
    ...(kept && existing?.readAt ? { readAt: existing.readAt } : {}),
  };
  let notes = existing
    ? board.notes.map((item) => (item.key === key ? note : item))
    : [note, ...board.notes];
  let evicted: BoardNote | null = null;
  if (notes.length > BOARD_LIMITS.notes) {
    const byAge = [...notes]
      .filter((item) => item.key !== key)
      .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
    evicted = byAge.find((item) => item.readAt !== undefined) ?? byAge[0] ?? null;
    notes = notes.filter((item) => item !== evicted);
  }
  const dismissedNotes = board.dismissedNotes.filter((item) => item.key !== key);
  return { board: { ...board, notes, dismissedNotes }, replaced: existing !== undefined, evicted };
}

/** Takes notes off the board by key; returns the keys that were not on it. */
export function removeBoardNotes(
  board: ConductorBoard,
  keys: readonly string[]
): { board: ConductorBoard; removed: BoardNote[]; missing: string[] } {
  const wanted = new Set(keys.map(normalizeCardKey));
  const removed = board.notes.filter((note) => wanted.has(note.key));
  const found = new Set(removed.map((note) => note.key));
  return {
    board: { ...board, notes: board.notes.filter((note) => !wanted.has(note.key)) },
    removed,
    missing: [...wanted].filter((key) => !found.has(key)),
  };
}

/** The developer is done with a note. */
export function dismissBoardNote(board: ConductorBoard, key: string, now: string): ConductorBoard {
  const note = board.notes.find((item) => item.key === key);
  if (!note) return board;
  return {
    ...board,
    notes: board.notes.filter((item) => item.key !== key),
    dismissedNotes: [
      ...board.dismissedNotes.filter((item) => item.key !== key),
      { key, title: note.title, at: now },
    ].slice(-BOARD_LIMITS.dismissed),
  };
}

/** The developer opened a note. Returns the same board when it was already read, or is gone. */
export function readBoardNote(board: ConductorBoard, key: string, now: string): ConductorBoard {
  const note = board.notes.find((item) => item.key === key);
  if (!note || note.readAt !== undefined) return board;
  return {
    ...board,
    notes: board.notes.map((item) => (item.key === key ? { ...item, readAt: now } : item)),
  };
}

/** Notes newest first: the one just put up is the one the developer is told about. */
export function sortedBoardNotes(notes: readonly BoardNote[]): BoardNote[] {
  return [...notes].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

const NOTE_KIND_WORDS: Record<BoardNoteKind, string> = {
  answer: 'Answer',
  guide: 'Guide',
  info: 'Note',
};

export function boardNoteKindLabel(kind: BoardNoteKind): string {
  return NOTE_KIND_WORDS[kind];
}

/** Every text field of the board through `map`, for redaction before it is written to disk. */
export function mapBoardText(board: ConductorBoard, map: (text: string) => string): ConductorBoard {
  return {
    cards: board.cards.map((card) => ({
      ...card,
      title: map(card.title),
      ...(card.body === undefined ? {} : { body: map(card.body) }),
      options: card.options.map(map),
      ...(card.answer === undefined ? {} : { answer: map(card.answer) }),
    })),
    progress: board.progress.map((item) => ({
      ...item,
      ...(item.what === undefined ? {} : { what: map(item.what) }),
    })),
    dismissed: board.dismissed.map((item) => ({ ...item, title: map(item.title) })),
    notes: board.notes.map((note) => ({
      ...note,
      title: map(note.title),
      markdown: map(note.markdown),
    })),
    dismissedNotes: board.dismissedNotes.map((item) => ({ ...item, title: map(item.title) })),
  };
}

/** Kind order on the board and in the context: what waits on the developer first. */
const KIND_ORDER: Record<BoardCardKind, number> = { decision: 0, attention: 1, update: 2 };

export function sortedBoardCards(cards: readonly BoardCard[]): BoardCard[] {
  return [...cards].sort(
    (a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || b.updatedAt.localeCompare(a.updatedAt)
  );
}

const STAGE_WORDS: Record<BoardStage, string> = {
  in_progress: 'in progress',
  finished: 'finished',
  pushed: 'pushed',
  live: 'live',
};

export function boardStageLabel(stage: BoardStage): string {
  return STAGE_WORDS[stage];
}

function flat(text: string, max: number): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, max);
}

/**
 * The board as the conductor's context shows it every turn, so it can keep it true and clean.
 * `chatName` names a chat by id; a chat it cannot name reads as "a chat no longer in the task".
 */
export function boardContextLines(
  board: ConductorBoard,
  chatName: (chatId: string) => string | null
): string[] {
  const name = (chatId: string | null) =>
    chatId === null ? null : (chatName(chatId) ?? 'a chat no longer in the task');
  const cards = sortedBoardCards(board.cards).map((card) => {
    const about = name(card.chatId);
    const parts = [
      `- [${card.key}] ${card.kind}: "${flat(card.title, 160)}"`,
      about ? `about "${flat(about, 80)}"` : null,
      card.options.length > 0 ? `options ${card.options.map((o) => `"${o}"`).join(', ')}` : null,
      card.answer ? `the developer answered "${flat(card.answer, 200)}"` : null,
      `since ${card.updatedAt}`,
    ].filter(Boolean);
    return parts.join(', ');
  });
  const progress = board.progress.flatMap((item) => {
    const chat = chatName(item.chatId);
    if (!chat) return [];
    return [
      `- "${flat(chat, 80)}": ${STAGE_WORDS[item.stage]}${item.what ? `, "${flat(item.what, 140)}"` : ''}`,
    ];
  });
  const dismissed = board.dismissed.map((item) => `- [${item.key}] "${flat(item.title, 120)}"`);
  const notes = sortedBoardNotes(board.notes).map((note) => {
    const about = name(note.chatId);
    return [
      `- [${note.key}] ${note.kind}: "${flat(note.title, 160)}"`,
      note.author === 'agent' && about
        ? `the reply of "${flat(about, 80)}"`
        : about
          ? `about "${flat(about, 80)}"`
          : null,
      note.markdown.length === 1
        ? '1 character'
        : `${note.markdown.length.toLocaleString('en-US')} characters`,
      note.readAt ? 'the developer has read it' : 'not read yet',
      `since ${note.updatedAt}`,
    ]
      .filter(Boolean)
      .join(', ');
  });
  const dismissedNotes = board.dismissedNotes.map(
    (item) => `- [${item.key}] "${flat(item.title, 120)}"`
  );
  return [
    cards.length > 0
      ? [`Board cards (${cards.length}):`, ...cards].join('\n')
      : 'Board cards: none (the board is clear)',
    ...(progress.length > 0 ? [['Board progress:', ...progress].join('\n')] : []),
    ...(dismissed.length > 0
      ? [
          [
            'Cards the developer dismissed (do not put back unless something new):',
            ...dismissed,
          ].join('\n'),
        ]
      : []),
    ...(notes.length > 0 ? [[`Board notes (${notes.length}):`, ...notes].join('\n')] : []),
    ...(dismissedNotes.length > 0
      ? [
          [
            'Notes the developer marked done (do not put back unless something new):',
            ...dismissedNotes,
          ].join('\n'),
        ]
      : []),
  ];
}
