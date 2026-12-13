import { redactAll } from '@emdash/shared/logger';
import { OMP_ACCOUNTS_PROVIDER_ID, OMP_CHATGPT_PROVIDER } from '../../api/node/omp-launch';
import {
  PRIMARY_OMP_ACCOUNT_ID,
  type OmpAccountUsage,
  type OmpAccountsState,
  type OmpDiagnostics,
} from '../../api/omp-types';
import { maskDiagnosticEmail } from '../diagnostics-email';
import type { OmpOverlayStatus } from './omp-accounts-service';
import type { OmpSessionTail } from './omp-session-reader';
import { isOmpSnapshotAtLimit, type OmpDiscoveredAccount } from './omp-usage-report';

/**
 * What Maestro can tell about one Oh My Pi conversation, for the conductor's diagnostics tool:
 * the account it prefers and the one it is really on, their usage, the session's last turn and
 * a few one-line event summaries. Never prompt text, replies or tool output; every string that
 * comes from Oh My Pi is redacted and kept to one short line.
 */

export const DEFAULT_OMP_DIAGNOSTIC_EVENTS = 15;
/** An error message or event line is cut to this length. */
const MAX_LINE_CHARS = 300;

export type DiagnosedOmpConversation = {
  providerId: string;
  /** The account recorded on the conversation; absent: Automatic. */
  accountId?: string;
  /** What Maestro recorded as the provider session: a session file (terminal) or id (chat). */
  sessionId: string | null;
  /** False for a conversation on a remote host, where local accounts do not apply. */
  local: boolean;
};

export type OmpDiagnosticsPorts = {
  describeConversation(conversationId: string): Promise<DiagnosedOmpConversation | null>;
  accounts: {
    list(): Promise<OmpAccountsState>;
    /** The account a recorded id runs on now (a removed account falls back to the default). */
    resolveAccountId(explicit?: string): Promise<string>;
    /** What Oh My Pi last reported, or null when it never answered. */
    discoveredAccounts(): Promise<OmpDiscoveredAccount[] | null>;
    overlayStatus(accountId: string): OmpOverlayStatus;
  };
  usage(accountId: string): Promise<OmpAccountUsage | null>;
  /** `omp --version`, or null when the CLI cannot be run. */
  cliVersion(): Promise<string | null>;
  sessions: {
    /** Oh My Pi's agent directory. */
    agentDir(): Promise<string>;
    find(agentDir: string, providerSessionId: string): Promise<string | null>;
    readTail(file: string): Promise<OmpSessionTail>;
    /** Whether Maestro's hook extension is installed in the agent directory. */
    hookInstalled(agentDir: string): Promise<boolean>;
  };
};

export async function diagnoseOmpConversation(
  input: { conversationId: string; logLines?: number; events?: number },
  ports: OmpDiagnosticsPorts
): Promise<OmpDiagnostics> {
  const problems: string[] = [];
  const result: OmpDiagnostics = {
    conversationId: input.conversationId,
    cliVersion: null,
    preferred: null,
    active: null,
    usage: [],
    session: { sessionId: null, sessionFile: null, model: null, lastTurn: null },
    recentEvents: [],
    problems,
  };

  result.cliVersion = await ports.cliVersion().catch(() => null);
  if (!result.cliVersion) problems.push('the Oh My Pi CLI could not be run');

  const conversation = await ports.describeConversation(input.conversationId).catch(() => null);
  if (!conversation) {
    problems.push('no such conversation');
    return finish(result);
  }
  if (conversation.providerId !== OMP_ACCOUNTS_PROVIDER_ID) {
    problems.push('not an Oh My Pi conversation');
    return finish(result);
  }
  if (!conversation.local) {
    problems.push('runs on a remote host, where ChatGPT accounts do not apply');
    return finish(result);
  }

  // Preferred account.
  const preferredId = await ports.accounts.resolveAccountId(conversation.accountId);
  if (conversation.accountId && conversation.accountId !== preferredId) {
    problems.push('its preferred account was removed; it runs with the default');
  }
  const state = await ports.accounts.list();
  const discovered = (await ports.accounts.discoveredAccounts().catch(() => null)) ?? [];
  const shown = state.accounts.find((account) => account.id === preferredId);
  if (shown) {
    result.preferred = {
      id: shown.id,
      label: maskedLabel(shown.label, shown.email),
      ...(shown.email && { email: maskDiagnosticEmail(shown.email) }),
      ...(shown.plan && { plan: shown.plan }),
      signedIn: shown.loggedIn,
    };
    if (shown.id !== PRIMARY_OMP_ACCOUNT_ID && !shown.loggedIn) {
      problems.push('preferred account signed out');
    }
  }
  if (
    preferredId !== PRIMARY_OMP_ACCOUNT_ID &&
    ports.accounts.overlayStatus(preferredId) === 'rejected'
  ) {
    problems.push('overlay rejected by omp; the conversation runs as Automatic');
  }

  // Session and the account it is really on.
  const sessionId = conversation.sessionId;
  result.session.sessionId = sessionId;
  let tail: OmpSessionTail | null = null;
  const agentDir = await ports.sessions.agentDir().catch(() => null);
  if (agentDir && !(await ports.sessions.hookInstalled(agentDir).catch(() => true))) {
    problems.push('Maestro hook extension missing');
  }
  if (!sessionId) {
    problems.push('no Oh My Pi session recorded yet');
  } else if (agentDir) {
    const file = await ports.sessions.find(agentDir, sessionId).catch(() => null);
    if (!file) problems.push('session file not found');
    else {
      result.session.sessionFile = file;
      tail = await ports.sessions.readTail(file).catch(() => null);
    }
  }
  if (tail) {
    result.session.model = tail.model ? clean(tail.model) : null;
    result.session.lastTurn = lastTurn(tail);
    const count = input.events ?? DEFAULT_OMP_DIAGNOSTIC_EVENTS;
    result.recentEvents =
      count <= 0
        ? []
        : tail.events
            .slice(-count)
            .map((event) =>
              clean(
                [event.timestamp, event.type, event.model, event.stopReason]
                  .filter(Boolean)
                  .join(' ')
              )
            );
    const activeId = activeAccountId(tail, discovered);
    const active = activeId ? state.accounts.find((account) => account.id === activeId) : null;
    if (activeId) {
      const live = discovered.find((account) => account.id === activeId);
      const email = active?.email ?? live?.email;
      const plan = active?.plan ?? live?.plan;
      result.active = {
        id: activeId,
        label: active ? maskedLabel(active.label, email) : 'an account hidden in Maestro',
        ...(email && { email: maskDiagnosticEmail(email) }),
        ...(plan && { plan }),
      };
    }
  }

  // Usage of the preferred and the active account.
  const usageIds = [...new Set([preferredId, result.active?.id].filter(isString))];
  for (const id of usageIds) {
    const usage = await ports.usage(id).catch(() => null);
    if (usage) result.usage.push(usage);
  }
  const atLimit = (id: string): boolean | null => {
    const usage = result.usage.find((entry) => entry.accountId === id);
    return usage?.snapshot ? isOmpSnapshotAtLimit(usage.snapshot) : null;
  };

  if (preferredId !== PRIMARY_OMP_ACCOUNT_ID && result.active && result.active.id !== preferredId) {
    const label = result.active.label;
    const preferredFull = atLimit(preferredId);
    if (preferredFull === true) problems.push(`running on ${label}: preferred at its limit`);
    else if (preferredFull === false) {
      problems.push(
        `running on ${label} while preferred has headroom (pinned in omp with /session pin?)`
      );
    } else problems.push(`running on ${label}; the preferred account's usage is unknown`);
  }
  if (tail?.usageLimitReached) problems.push('all accounts at their limit');
  else {
    const signedIn = discovered.filter((account) => account.signedIn);
    if (
      signedIn.length > 0 &&
      signedIn.every((account) => account.usage.success && isOmpSnapshotAtLimit(account.usage.data))
    ) {
      problems.push('all accounts at their limit');
    }
  }
  for (const usage of result.usage) {
    if (usage.status !== 'fresh' && usage.reason) {
      problems.push(`usage unavailable for ${usageLabel(state, usage.accountId)}: ${usage.reason}`);
    }
  }
  return finish(result);
}

/** The newest ChatGPT pin, else the last ChatGPT assistant message's credential. */
function activeAccountId(tail: OmpSessionTail, discovered: OmpDiscoveredAccount[]): string | null {
  if (tail.credentialPin) return tail.credentialPin;
  const last = tail.lastAssistant;
  if (last?.provider !== OMP_CHATGPT_PROVIDER || last.credentialId === null) return null;
  return discovered.find((account) => account.credentialId === last.credentialId)?.id ?? null;
}

function lastTurn(tail: OmpSessionTail): OmpDiagnostics['session']['lastTurn'] {
  const last = tail.lastAssistant;
  if (!last) return null;
  const status =
    last.stopReason === 'stop'
      ? 'completed'
      : last.stopReason === 'error'
        ? 'failed'
        : last.stopReason === 'aborted'
          ? 'aborted'
          : 'unknown';
  const code = last.errorMessage ? /\bcode=([A-Za-z0-9_.-]+)/.exec(last.errorMessage)?.[1] : null;
  return {
    status,
    ...(code && { errorCode: clean(code) }),
    ...(last.errorMessage && { errorMessage: clean(last.errorMessage) }),
    ...(last.timestamp && { at: last.timestamp }),
  };
}

function usageLabel(state: OmpAccountsState, id: string): string {
  const account = state.accounts.find((entry) => entry.id === id);
  return account ? maskedLabel(account.label, account.email) : 'an account';
}

/**
 * A label without the account's email in it: a default label starts with the email's local
 * part, which is masked like the email itself.
 */
function maskedLabel(label: string, email: string | undefined): string {
  const local = email?.slice(0, Math.max(0, email.lastIndexOf('@')));
  if (!email || !local) return label;
  const masked = maskDiagnosticEmail(email);
  return label
    .split(email)
    .join(masked)
    .split(local)
    .join(masked.slice(0, masked.indexOf('@')));
}

/** Every problem redacted and on one line. */
function finish(result: OmpDiagnostics): OmpDiagnostics {
  result.problems.splice(0, result.problems.length, ...result.problems.map(clean));
  return result;
}

/** Redacted, on one line, and cut to length. */
function clean(text: string): string {
  const single = redactAll(text).replace(/\s+/g, ' ').trim();
  return single.length > MAX_LINE_CHARS ? `${single.slice(0, MAX_LINE_CHARS - 1)}…` : single;
}

function isString(value: string | undefined): value is string {
  return typeof value === 'string';
}
