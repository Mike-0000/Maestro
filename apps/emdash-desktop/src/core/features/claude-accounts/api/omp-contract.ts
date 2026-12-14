import { defineContract, eventStream, fallible, procedure } from '@emdash/wire/rpc';
import { z } from 'zod';
import type {
  OmpAccount,
  OmpAccountUsage,
  OmpAccountsError,
  OmpAccountsEvent,
  OmpAccountsState,
  OmpDiagnostics,
  OmpSessionTranscript,
} from './omp-types';

export const ompAccountsDomain = 'ompAccounts' as const;

const accountInput = z.object({ accountId: z.string().min(1) });
const errorSchema = z.custom<OmpAccountsError>();

/**
 * Oh My Pi's ChatGPT sign-ins, and which one each conversation prefers. The same procedures as
 * `codexAccountsContract`, so the shared accounts store can drive it. Signing in is done by
 * `omp login openai-codex` in a terminal (`agents.startLogin`); nothing here returns a
 * credential to the renderer.
 */
export const ompAccountsContract = defineContract({
  list: procedure({ input: z.void(), output: z.custom<OmpAccountsState>() }),
  /**
   * Starts adding an account: a pending record with this label, signed out, that the next
   * sign-in Oh My Pi reports is bound to.
   */
  create: fallible({
    input: z.object({ label: z.string() }),
    data: z.custom<OmpAccount>(),
    error: errorSchema,
  }),
  rename: fallible({
    input: accountInput.extend({ label: z.string() }),
    data: z.custom<OmpAccount>(),
    error: errorSchema,
  }),
  /**
   * Hides the account in Maestro (Oh My Pi keeps its sign-in), or drops a pending one. Refused
   * for Automatic.
   */
  remove: fallible({ input: accountInput, data: z.void(), error: errorSchema }),
  setDefault: fallible({ input: accountInput, data: z.void(), error: errorSchema }),
  /** Reads Oh My Pi's accounts again and returns this one with its email, plan and sign-in state. */
  refreshIdentity: fallible({
    input: accountInput,
    data: z.custom<OmpAccount>(),
    error: errorSchema,
  }),
  /**
   * Subscription usage per account, Automatic first, in the order of `list`; one entry when
   * `accountId` is given (none if that account does not exist). Answers are kept for a minute
   * unless `force` is set.
   */
  usage: procedure({
    input: z.object({ accountId: z.string().min(1).optional(), force: z.boolean().optional() }),
    output: z.custom<OmpAccountUsage[]>(),
  }),
  /**
   * Stored for the shared store only: Oh My Pi moves to another signed-in account by itself when
   * one reaches its limit.
   */
  setAutoSwitchOnLimit: procedure({
    input: z.object({ enabled: z.boolean() }),
    output: z.void(),
  }),
  /**
   * `changed` after every change to the accounts or the default; `conversation-moved` when a
   * conversation now prefers another account (through `conversations.moveOmpAccount`);
   * `limit-unhandled` when a conversation stopped because every account was at its limit.
   */
  events: eventStream({ key: z.void(), event: z.custom<OmpAccountsEvent>() }),
  /**
   * What is known about an Oh My Pi conversation: its preferred and active account, usage,
   * session state and recent events. Never includes prompt text or tool output.
   */
  diagnose: procedure({
    input: z.object({
      conversationId: z.string().min(1),
      /** Default 40. */
      logLines: z.number().int().min(0).max(200).optional(),
      /** Default 15. */
      events: z.number().int().min(0).max(50).optional(),
    }),
    output: z.custom<OmpDiagnostics>(),
  }),
  /**
   * The recent messages of a local Oh My Pi conversation's root session file, for the chat
   * conductor: what was typed to the agent and its text replies. The session is found from the
   * recorded `sessionId` (a sub-agent's file is followed up to its root), else as the newest root
   * session in `cwd` started after `startedAt` that is none of `exclude`. Only files below Oh My
   * Pi's `sessions` folder are read.
   */
  sessionTranscript: procedure({
    input: z.object({
      sessionId: z.string().min(1).max(4096).optional(),
      cwd: z.string().min(1).max(4096).optional(),
      startedAt: z.string().max(64).optional(),
      exclude: z.array(z.string().min(1).max(4096)).max(50).optional(),
      /** Only messages after this time (ISO). */
      since: z.string().max(64).optional(),
      /** Default 200. */
      limit: z.number().int().min(1).max(500).optional(),
    }),
    output: z.custom<OmpSessionTranscript>(),
  }),
});

export type OmpAccountsContract = typeof ompAccountsContract;
