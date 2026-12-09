import { defineVersionedSchema } from '@emdash/core/primitives/versioned-schema/api';
import { z } from 'zod';
import { conversationSubject } from '@core/features/conversations/contributions/subject';
import { days, defineMemento } from '@core/primitives/mementos/api';
import { appSubject } from '@core/primitives/subjects/api';

export const chatViewSchema = z.enum(['conductor', 'raw']);
/** What a chat's tab shows: the thread with its conductor, or the agent itself. */
export type ChatView = z.infer<typeof chatViewSchema>;

export const chatViewChoiceSchema = defineVersionedSchema()
  .initial(
    '1',
    z.object({
      version: z.literal('1'),
      /** Null until the developer picks a view for this chat; the app's default applies. */
      view: chatViewSchema.nullable(),
    })
  )
  .build();
export type ChatViewChoiceState = typeof chatViewChoiceSchema.Type;

/**
 * The view the developer last picked for a chat, kept per conversation. Nothing reads it since
 * the conductor became the task strip's pinned tab; it stays in the catalog so the sweep ages
 * out what was stored.
 */
export const chatViewChoiceMemento = defineMemento({
  id: 'conductor.chat-view',
  subject: conversationSubject,
  schema: chatViewChoiceSchema,
  default: { version: '1' as const, view: null },
  retention: { tier: 'persisted', maxAge: days(90), maxEntries: 5_000 },
});

export const conductorViewSchema = z.enum(['board', 'chat']);
/** What the pinned Conductor tab shows: the board (the default) or the thread with the conductor. */
export type ConductorView = z.infer<typeof conductorViewSchema>;

export const conductorViewChoiceSchema = defineVersionedSchema()
  .initial(
    '1',
    z.object({
      version: z.literal('1'),
      view: conductorViewSchema,
    })
  )
  .build();

/** The developer's pick between the board and the chat, for every task's Conductor tab. */
export const conductorViewMemento = defineMemento({
  id: 'conductor.view',
  subject: appSubject,
  schema: conductorViewChoiceSchema,
  default: { version: '1' as const, view: 'board' as const },
  retention: {
    tier: 'persisted',
    // Effectively non-expiring; the memento service requires a finite retention window.
    maxAge: Number.MAX_SAFE_INTEGER,
    maxEntries: 1,
  },
});
