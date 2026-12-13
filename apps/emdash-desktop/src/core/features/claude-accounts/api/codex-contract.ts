import { defineContract, eventStream, fallible, procedure } from '@emdash/wire/rpc';
import { z } from 'zod';
import type {
  CodexAccount,
  CodexAccountUsage,
  CodexAccountsError,
  CodexAccountsEvent,
  CodexAccountsState,
  CodexDiagnostics,
} from './codex-types';

export const codexAccountsDomain = 'codexAccounts' as const;

const accountInput = z.object({ accountId: z.string().min(1) });
const errorSchema = z.custom<CodexAccountsError>();

/**
 * Several ChatGPT (Codex) subscription sign-ins side by side. The same procedures as
 * `claudeAccountsContract`, so the shared accounts store can drive either, plus `diagnose`.
 * Signing in is done by the official CLI in a terminal (`agents.startLogin` with
 * `codexAccountId`); nothing here returns a credential to the renderer.
 */
export const codexAccountsContract = defineContract({
  list: procedure({ input: z.void(), output: z.custom<CodexAccountsState>() }),
  /** Creates the account and its folder. The account is signed out until the user signs in. */
  create: fallible({
    input: z.object({ label: z.string() }),
    data: z.custom<CodexAccount>(),
    error: errorSchema,
  }),
  rename: fallible({
    input: accountInput.extend({ label: z.string() }),
    data: z.custom<CodexAccount>(),
    error: errorSchema,
  }),
  /** Signs the account out (best effort) and deletes its folder. Refused for the primary account. */
  remove: fallible({ input: accountInput, data: z.void(), error: errorSchema }),
  setDefault: fallible({ input: accountInput, data: z.void(), error: errorSchema }),
  /** Asks the CLI who the account is signed in as and stores email, plan and sign-in state. */
  refreshIdentity: fallible({
    input: accountInput,
    data: z.custom<CodexAccount>(),
    error: errorSchema,
  }),
  /**
   * Subscription usage per account, primary first, in the order of `list`; one entry when
   * `accountId` is given (none if that account does not exist). Answers are kept for a minute
   * unless `force` is set.
   */
  usage: procedure({
    input: z.object({ accountId: z.string().min(1).optional(), force: z.boolean().optional() }),
    output: z.custom<CodexAccountUsage[]>(),
  }),
  /** Turns the automatic move of conversations that hit a usage limit on or off. */
  setAutoSwitchOnLimit: procedure({
    input: z.object({ enabled: z.boolean() }),
    output: z.void(),
  }),
  /**
   * `changed` after every change to the accounts, the default or the automatic switch;
   * `conversation-moved` when a conversation now runs on another account (through
   * `conversations.moveCodexAccount` or the automatic switch); `limit-unhandled` when a
   * conversation stopped on a usage limit and stayed where it was.
   */
  events: eventStream({ key: z.void(), event: z.custom<CodexAccountsEvent>() }),
  /**
   * What is known about a Codex conversation: its account, usage, session state, recent events
   * and redacted warning and error log lines. Never includes prompt text or tool output.
   */
  diagnose: procedure({
    input: z.object({
      conversationId: z.string().min(1),
      /** Default 40. */
      logLines: z.number().int().min(0).max(200).optional(),
      /** Default 15. */
      events: z.number().int().min(0).max(50).optional(),
    }),
    output: z.custom<CodexDiagnostics>(),
  }),
});

export type CodexAccountsContract = typeof codexAccountsContract;
