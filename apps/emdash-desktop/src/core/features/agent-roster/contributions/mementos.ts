import { defineVersionedSchema } from '@emdash/core/primitives/versioned-schema/api';
import { z } from 'zod';
import { days, defineMemento } from '@core/primitives/mementos/api';
import { appSubject } from '@core/primitives/subjects/api';

const retiredSpokenNamesSchema = z.record(
  z.string(),
  z.object({ at: z.number(), conversationId: z.string() })
);

const agentNamesV1Schema = z.object({
  version: z.literal('1'),
  /** User-visible, speakable agent names keyed by conversation id. */
  spokenNames: z.record(z.string(), z.string()),
  /**
   * Spoken names of agents that left recently, keyed by name: when, and which conversation held
   * it. Kept from new agents for a while so nothing meant for the old agent reaches a newcomer.
   */
  retiredSpokenNames: retiredSpokenNamesSchema,
});

export const agentNamesSchema = defineVersionedSchema().initial('1', agentNamesV1Schema).build();

export type AgentNamesState = typeof agentNamesSchema.Type;

/** The agents' spoken names, shared by every viewer of this host; written by the brain. */
export const agentNamesMemento = defineMemento({
  id: 'agents.names',
  subject: appSubject,
  schema: agentNamesSchema,
  default: { version: '1' as const, spokenNames: {}, retiredSpokenNames: {} },
  retention: { tier: 'persisted', maxAge: days(365), maxEntries: 4 },
});

/** Any stored version of the old `canvas.board` row: only the name fields are read. */
const legacyBoardSchema = <TVersion extends string>(version: TVersion) =>
  z
    .object({
      version: z.literal(version),
      spokenNames: z.record(z.string(), z.string()).optional(),
      retiredSpokenNames: retiredSpokenNamesSchema.optional(),
    })
    .loose();

const legacyCanvasNamesSchema = defineVersionedSchema()
  .initial('1', legacyBoardSchema('1'))
  .version('2', legacyBoardSchema('2'), (v1) => ({ ...v1, version: '2' as const }))
  .version('3', legacyBoardSchema('3'), (v2) => ({ ...v2, version: '3' as const }))
  .version('4', legacyBoardSchema('4'), (v3) => ({ ...v3, version: '4' as const }))
  .version('5', legacyBoardSchema('5'), (v4) => ({ ...v4, version: '5' as const }))
  .build();

export type LegacyCanvasNamesState = typeof legacyCanvasNamesSchema.Type;

/**
 * Read-only view of the old canvas board row (`canvas.board`), from before names had a memento of
 * their own: read once to seed `agents.names` when that has no row. Never written, and not in the
 * memento catalog, so the old row keeps its default sweep and an older build still finds it.
 */
export const legacyCanvasNamesMemento = defineMemento({
  id: 'canvas.board',
  subject: appSubject,
  schema: legacyCanvasNamesSchema,
  default: { version: '5' as const, spokenNames: {}, retiredSpokenNames: {} },
  retention: { tier: 'persisted' },
});
