import { describe, expect, it } from 'vitest';
import type { OmpAccountUsage, OmpAccountsState, OmpUsageSnapshot } from '../../api/omp-types';
import {
  diagnoseOmpConversation,
  type DiagnosedOmpConversation,
  type OmpDiagnosticsPorts,
} from './omp-diagnostics';
import type { OmpSessionTail } from './omp-session-reader';
import type { OmpDiscoveredAccount } from './omp-usage-report';

const PLUS_ID = 'a'.repeat(64);
const TEAM_ID = 'b'.repeat(64);

const STATE: OmpAccountsState = {
  accounts: [
    { id: 'primary', label: 'Automatic (Oh My Pi chooses)', kind: 'primary', loggedIn: true },
    { id: PLUS_ID, label: 'Personal', kind: 'extra', loggedIn: true, plan: 'plus' },
    { id: TEAM_ID, label: 'Work', kind: 'extra', loggedIn: true, plan: 'team' },
  ],
  defaultAccountId: 'primary',
  autoSwitchOnLimit: true,
};

function snapshot(fiveHour: number | null, week: number): OmpUsageSnapshot {
  return {
    fetchedAt: '2026-12-12T12:00:00.000Z',
    subscriptionType: 'team',
    fiveHour: fiveHour === null ? null : { usedPercent: fiveHour, resetsAt: null },
    sevenDay: { usedPercent: week, resetsAt: null },
    sevenDayOpus: null,
    sevenDaySonnet: null,
    limits: [],
  };
}

function discovered(teamFull: boolean, plusFull = false): OmpDiscoveredAccount[] {
  return [
    {
      id: PLUS_ID,
      signedIn: true,
      credentialId: 5,
      usage: { success: true, data: snapshot(null, plusFull ? 100 : 40) },
    },
    {
      id: TEAM_ID,
      signedIn: true,
      credentialId: 7,
      usage: { success: true, data: snapshot(teamFull ? 100 : 10, 30) },
    },
  ];
}

function tail(overrides: Partial<OmpSessionTail> = {}): OmpSessionTail {
  return {
    credentialPin: TEAM_ID,
    lastAssistant: {
      provider: 'openai-codex',
      model: 'gpt-test',
      credentialId: 7,
      stopReason: 'stop',
      errorMessage: null,
      timestamp: '2026-12-12T11:00:00.000Z',
    },
    model: 'gpt-test',
    usageLimitReached: false,
    events: [
      {
        timestamp: '2026-12-12T10:59:00.000Z',
        type: 'message:user',
        model: null,
        stopReason: null,
      },
      {
        timestamp: '2026-12-12T11:00:00.000Z',
        type: 'message:assistant',
        model: 'gpt-test',
        stopReason: 'stop',
      },
    ],
    ...overrides,
  };
}

const CONVERSATION: DiagnosedOmpConversation = {
  providerId: 'oh-my-pi',
  accountId: TEAM_ID,
  sessionId: 'session-1',
  local: true,
};

function ports(
  options: {
    conversation?: DiagnosedOmpConversation | null;
    accounts?: OmpDiscoveredAccount[];
    tail?: OmpSessionTail;
    file?: string | null;
  } = {}
): OmpDiagnosticsPorts {
  const accounts = options.accounts ?? discovered(false);
  return {
    describeConversation: async () =>
      options.conversation === undefined ? CONVERSATION : options.conversation,
    accounts: {
      list: async () => STATE,
      resolveAccountId: async (explicit) =>
        explicit && STATE.accounts.some((account) => account.id === explicit)
          ? explicit
          : 'primary',
      discoveredAccounts: async () => accounts,
      overlayStatus: () => 'accepted',
    },
    usage: async (accountId): Promise<OmpAccountUsage | null> => {
      const account = accounts.find((entry) => entry.id === accountId);
      return account?.usage.success
        ? { accountId, status: 'fresh', snapshot: account.usage.data }
        : null;
    },
    cliVersion: async () => 'omp/19.6.0',
    sessions: {
      agentDir: async () => '/agent',
      find: async () => (options.file === undefined ? '/agent/sessions/x/s.jsonl' : options.file),
      readTail: async () => options.tail ?? tail(),
      hookInstalled: async () => true,
    },
  };
}

const input = { conversationId: 'c1' };

describe('diagnoseOmpConversation', () => {
  it('reports no problem when the session runs on the preferred account', async () => {
    const result = await diagnoseOmpConversation(input, ports());
    expect(result.cliVersion).toBe('omp/19.6.0');
    expect(result.preferred).toMatchObject({ id: TEAM_ID, label: 'Work', signedIn: true });
    expect(result.active).toMatchObject({ id: TEAM_ID, label: 'Work', plan: 'team' });
    expect(result.usage.map((entry) => entry.accountId)).toEqual([TEAM_ID]);
    expect(result.session).toMatchObject({
      sessionId: 'session-1',
      sessionFile: '/agent/sessions/x/s.jsonl',
      model: 'gpt-test',
      lastTurn: { status: 'completed', at: '2026-12-12T11:00:00.000Z' },
    });
    expect(result.recentEvents).toEqual([
      '2026-12-12T10:59:00.000Z message:user',
      '2026-12-12T11:00:00.000Z message:assistant gpt-test stop',
    ]);
    expect(result.problems).toEqual([]);
  });

  it('explains a fallback while the preferred account is at its limit', async () => {
    const result = await diagnoseOmpConversation(
      input,
      ports({ accounts: discovered(true), tail: tail({ credentialPin: PLUS_ID }) })
    );
    expect(result.active?.id).toBe(PLUS_ID);
    expect(result.usage.map((entry) => entry.accountId)).toEqual([TEAM_ID, PLUS_ID]);
    expect(result.problems).toEqual(['running on Personal: preferred at its limit']);
  });

  it('flags a mismatch while the preferred account has headroom', async () => {
    const result = await diagnoseOmpConversation(
      input,
      ports({
        tail: tail({
          credentialPin: null,
          lastAssistant: { ...tail().lastAssistant!, credentialId: 5 },
        }),
      })
    );
    expect(result.active?.id).toBe(PLUS_ID);
    expect(result.problems).toEqual([
      'running on Personal while preferred has headroom (pinned in omp with /session pin?)',
    ]);
  });

  it('reports every account at its limit', async () => {
    const result = await diagnoseOmpConversation(
      input,
      ports({
        accounts: discovered(true, true),
        tail: tail({
          usageLimitReached: true,
          lastAssistant: {
            ...tail().lastAssistant!,
            stopReason: 'error',
            errorMessage:
              'Codex error event: The usage limit has been reached (code=usage_limit_reached)',
          },
        }),
      })
    );
    expect(result.session.lastTurn).toMatchObject({
      status: 'failed',
      errorCode: 'usage_limit_reached',
    });
    expect(result.problems).toContain('all accounts at their limit');
  });

  it('reports a missing session file, a missing hook and an unknown conversation', async () => {
    const missing = await diagnoseOmpConversation(input, {
      ...ports({ file: null }),
      sessions: { ...ports().sessions, find: async () => null, hookInstalled: async () => false },
    });
    expect(missing.problems).toEqual(['Maestro hook extension missing', 'session file not found']);
    expect(missing.active).toBeNull();

    const none = await diagnoseOmpConversation(input, ports({ conversation: null }));
    expect(none.problems).toEqual(['no such conversation']);
    const other = await diagnoseOmpConversation(
      input,
      ports({ conversation: { ...CONVERSATION, providerId: 'codex' } })
    );
    expect(other.problems).toEqual(['not an Oh My Pi conversation']);
    expect(other.preferred).toBeNull();
  });

  it('reports a rejected overlay', async () => {
    const base = ports();
    const result = await diagnoseOmpConversation(input, {
      ...base,
      accounts: { ...base.accounts, overlayStatus: () => 'rejected' },
    });
    expect(result.problems[0]).toContain('overlay rejected by omp');
  });

  it('masks emails and the email part of default labels', async () => {
    const withEmails: OmpAccountsState = {
      ...STATE,
      accounts: STATE.accounts.map((account) =>
        account.id === TEAM_ID
          ? { ...account, label: 'lastname (Team)', email: 'lastname@example.com' }
          : account.id === PLUS_ID
            ? { ...account, email: 'personal@example.org' }
            : account
      ),
    };
    const base = ports({ accounts: discovered(true), tail: tail({ credentialPin: PLUS_ID }) });
    const result = await diagnoseOmpConversation(input, {
      ...base,
      accounts: { ...base.accounts, list: async () => withEmails },
    });
    expect(result.preferred).toMatchObject({ label: 'la*** (Team)', email: 'la***@example.com' });
    expect(result.active).toMatchObject({ label: 'Personal', email: 'pe***@example.org' });
    const text = JSON.stringify(result);
    expect(text).not.toContain('lastname');
    expect(text).not.toContain('personal@');
  });

  it('redacts an email inside an error message', async () => {
    const result = await diagnoseOmpConversation(
      input,
      ports({
        tail: tail({
          lastAssistant: {
            ...tail().lastAssistant!,
            stopReason: 'error',
            errorMessage: `account someone.secret@example.com\nwas rejected ${'x'.repeat(400)}`,
          },
        }),
      })
    );
    const message = result.session.lastTurn?.errorMessage ?? '';
    expect(message).not.toContain('someone.secret@example.com');
    expect(message).not.toContain('\n');
    expect(message.length).toBeLessThanOrEqual(300);
  });
});
