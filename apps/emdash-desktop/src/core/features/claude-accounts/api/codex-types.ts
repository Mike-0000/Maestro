import type {
  ClaudeAccount,
  ClaudeAccountsError,
  ClaudeAccountsEvent,
  ClaudeAccountsState,
  ClaudeAccountUsage,
  ClaudeUsageSnapshot,
} from './types';

/**
 * ChatGPT (Codex) accounts. They have the same shape as Claude accounts, so the shared account
 * machinery serves both; these aliases name the Codex side.
 */

/** The built-in account: the sign-in in the user's own `CODEX_HOME` (`~/.codex`). */
export const PRIMARY_CODEX_ACCOUNT_ID = 'primary';

/** `configDir` is the account's own `CODEX_HOME`. */
export type CodexAccount = ClaudeAccount;
export type CodexAccountsState = ClaudeAccountsState;
/** `cli-unavailable` means the Codex CLI could not be found or did not answer. */
export type CodexAccountsError = ClaudeAccountsError;
/** Rate-limit windows mapped by length: 300 minutes to `fiveHour`, 10080 to `sevenDay`. */
export type CodexUsageSnapshot = ClaudeUsageSnapshot;
export type CodexAccountUsage = ClaudeAccountUsage;
export type CodexAccountsEvent = ClaudeAccountsEvent;

export const MAX_CODEX_ACCOUNT_LABEL_LENGTH = 60;

/** What Maestro can tell about a Codex conversation: its account, usage, session and errors. */
export type CodexDiagnostics = {
  conversationId: string;
  cliVersion: string | null;
  /** Null when the conversation is not a local Codex conversation. */
  account: {
    id: string;
    label: string;
    email?: string;
    plan?: string;
    signedIn: boolean;
    authMode: 'chatgpt' | 'apiKey' | null;
  } | null;
  usage: CodexAccountUsage | null;
  session: {
    threadId: string | null;
    rolloutPath: string | null;
    model: string | null;
    lastTurn: {
      status: 'completed' | 'failed' | 'aborted' | 'unknown';
      errorCode?: string;
      errorMessage?: string;
      at?: string;
    } | null;
  };
  /** One-line summaries, newest last. No tool outputs, no prompt text. */
  recentEvents: string[];
  /** WARN/ERROR lines from the Codex log database for this thread, redacted. */
  logLines: string[];
  /** For example 'signed out', 'Maestro hooks missing from config.toml', folder skips. */
  problems: string[];
};
