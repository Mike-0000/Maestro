import type {
  ClaudeAccount,
  ClaudeAccountsError,
  ClaudeAccountsEvent,
  ClaudeAccountsState,
  ClaudeAccountUsage,
  ClaudeUsageSnapshot,
} from './types';

/**
 * Oh My Pi's ChatGPT (`openai-codex`) accounts. Oh My Pi keeps the sign-ins in its own store;
 * Maestro only labels them and tells Oh My Pi which one a conversation prefers. They have the
 * same shape as Claude accounts, so the shared account machinery serves them; these aliases
 * name the Oh My Pi side.
 */

/** The built-in "Automatic" choice: no preference, Oh My Pi balances across its accounts. */
export const PRIMARY_OMP_ACCOUNT_ID = 'primary';

/**
 * An account's id is the hash Oh My Pi records in a session's `credential_pin` entries.
 * Kind `primary` is Automatic and has no `configDir`.
 */
export type OmpAccount = ClaudeAccount;
export type OmpAccountsState = ClaudeAccountsState;
/** `cli-unavailable` means the Oh My Pi CLI (`omp`) could not be found or did not answer. */
export type OmpAccountsError = ClaudeAccountsError;
/** Windows mapped by length: 5 hours to `fiveHour`, 7 days to `sevenDay`, others to `limits`. */
export type OmpUsageSnapshot = ClaudeUsageSnapshot;
export type OmpAccountUsage = ClaudeAccountUsage;
export type OmpAccountsEvent = ClaudeAccountsEvent;

export const MAX_OMP_ACCOUNT_LABEL_LENGTH = 60;

/** What Maestro can tell about an Oh My Pi conversation: its accounts, usage, session and errors. */
export type OmpDiagnostics = {
  conversationId: string;
  /** `omp --version`, for example `omp/19.6.0`. */
  cliVersion: string | null;
  /** Null when the conversation is not a local Oh My Pi conversation. */
  preferred: {
    id: string;
    label: string;
    email?: string;
    plan?: string;
    signedIn: boolean;
  } | null;
  /** From the newest `credential_pin` or assistant `credentialId`; null when unknown. */
  active: { id: string; label: string; email?: string; plan?: string } | null;
  /** The preferred and the active account's usage, without duplicates. */
  usage: OmpAccountUsage[];
  session: {
    sessionId: string | null;
    sessionFile: string | null;
    model: string | null;
    lastTurn: {
      status: 'completed' | 'failed' | 'aborted' | 'unknown';
      errorCode?: string;
      errorMessage?: string;
      at?: string;
    } | null;
  };
  /** One line per entry: role or type, model, stop reason. No content. */
  recentEvents: string[];
  /** For example 'preferred account signed out' or 'overlay rejected by omp'. */
  problems: string[];
};

/**
 * One message of an Oh My Pi session file. `from` for a user message: `agent` when Oh My Pi
 * attributes it to an agent (a sub-agent brief, a hand-off), `maestro` when it is Maestro's own
 * text (its replies and events, agents' messages, a chat conductor's marked message), else
 * `user`: typed into the agent, by the developer or for them. `at` is ISO.
 */
export type OmpTranscriptMessage =
  | {
      role: 'user';
      from: 'user' | 'maestro' | 'agent';
      text: string;
      at: string | null;
      id: string | null;
      /**
       * Typed into one of the session's sub-agents (its path below the root, `a/b`), not the
       * agent itself; only `from: 'user'` messages of sub-agents are returned.
       */
      subAgent?: string;
    }
  | { role: 'assistant'; text: string; at: string | null; id: string | null };

/** The recent messages of an Oh My Pi conversation's root session file. */
export type OmpSessionTranscript = {
  /** The root session file read; null when none was found. */
  sessionFile: string | null;
  /** Oldest first: text parts only, never thinking, tool calls or tool output. */
  messages: OmpTranscriptMessage[];
  /** Earlier messages exist that were not returned. */
  truncated: boolean;
  /** Why nothing could be read, when nothing could. */
  problem?: string;
};
