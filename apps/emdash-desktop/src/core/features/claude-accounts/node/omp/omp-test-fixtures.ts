/**
 * Synthetic `omp usage --json -p openai-codex` answers for the Oh My Pi account tests. Every
 * email and id is made up.
 */

export const PLUS = {
  email: 'plus.user@example.com',
  accountId: '11111111-1111-4111-8111-111111111111',
  orgId: 'org-plus-0001',
};
export const TEAM = {
  email: 'team.user@example.com',
  accountId: '22222222-2222-4222-8222-222222222222',
  orgId: 'org-team-0002',
};
export const NO_USAGE = {
  email: 'nousage.user@example.com',
  accountId: '33333333-3333-4333-8333-333333333333',
  orgId: 'org-nousage-0003',
};
export const DISABLED = {
  email: 'disabled.user@example.com',
  accountId: '44444444-4444-4444-8444-444444444444',
};

export const GENERATED_AT = Date.parse('2026-12-12T12:00:00.000Z');
export const FIVE_HOUR_RESET = Date.parse('2026-12-12T15:00:00.000Z');
export const PLUS_WEEK_RESET = Date.parse('2026-12-15T00:00:00.000Z');
export const TEAM_WEEK_RESET = Date.parse('2026-12-14T00:00:00.000Z');

function limit(
  windowId: '5h' | '7d',
  usedFraction: number,
  resetsAt: number,
  status: 'ok' | 'exhausted' = 'ok'
) {
  const durationMs = windowId === '5h' ? 18_000_000 : 604_800_000;
  const label = windowId === '5h' ? '5 hours' : '7 days';
  return {
    id: `openai-codex:${windowId}`,
    label,
    scope: { provider: 'openai-codex', windowId, shared: true },
    window: { id: windowId, label, durationMs, resetsAt },
    amount: {
      used: Math.round(usedFraction * 100),
      limit: 100,
      remaining: 100 - Math.round(usedFraction * 100),
      usedFraction,
      remainingFraction: 1 - usedFraction,
      unit: 'percent',
    },
    status,
  };
}

export function usageAnswer(
  options: { teamFiveHour?: number; teamExhausted?: boolean; plusWeek?: number } = {}
) {
  const teamFiveHour = options.teamFiveHour ?? 1;
  const teamExhausted = options.teamExhausted ?? true;
  return {
    generatedAt: GENERATED_AT,
    reports: [
      {
        provider: 'openai-codex',
        fetchedAt: GENERATED_AT - 1000,
        limits: [limit('7d', options.plusWeek ?? 0.4, PLUS_WEEK_RESET)],
        resetCredits: { availableCount: 0 },
        metadata: {
          planType: 'plus',
          allowed: true,
          limitReached: false,
          ...PLUS,
          orgName: 'Personal',
          credentialId: 5,
          meterStates: { chat: { allowed: true, limitReached: false } },
        },
      },
      {
        provider: 'openai-codex',
        fetchedAt: GENERATED_AT - 2000,
        limits: [
          limit('5h', teamFiveHour, FIVE_HOUR_RESET, teamExhausted ? 'exhausted' : 'ok'),
          limit('7d', 0.3, TEAM_WEEK_RESET),
          {
            id: 'openai-codex:1h',
            label: '1 hour',
            scope: { provider: 'openai-codex', windowId: '1h' },
            window: { id: '1h', label: '1 hour', durationMs: 0 },
            amount: { usedFraction: 0.5, unit: 'percent' },
            status: 'ok',
          },
        ],
        resetCredits: { availableCount: 1 },
        metadata: {
          planType: 'team',
          allowed: !teamExhausted,
          limitReached: teamExhausted,
          ...TEAM,
          orgName: 'Team',
          credentialId: 7,
        },
      },
      {
        provider: 'anthropic',
        fetchedAt: GENERATED_AT,
        limits: [],
        metadata: { planType: 'max', email: 'other@example.com', accountId: 'anthropic-1' },
      },
    ],
    accountsWithoutUsage: [
      {
        provider: 'openai-codex',
        type: 'oauth',
        ...NO_USAGE,
        orgName: 'Other',
        authorizedAt: GENERATED_AT - 86_400_000,
        expires: GENERATED_AT + 86_400_000,
        usageAuthRejected: 401,
      },
    ],
    disabledCredentials: [
      {
        id: 9,
        provider: 'openai-codex',
        type: 'oauth',
        cause: 'refresh failed',
        ...DISABLED,
        disabledAtMs: GENERATED_AT - 5000,
      },
      { id: 3, provider: 'anthropic', type: 'oauth', cause: 'refresh failed', disabledAtMs: 1 },
    ],
    capacity: {
      'openai-codex': [
        { window: '0ms', durationMs: 0, meter: 'chat', accounts: 1, usedAccounts: 0.5 },
        {
          window: '5h',
          durationMs: 18_000_000,
          meter: 'chat',
          accounts: 1,
          usedAccounts: teamFiveHour,
          remainingAccounts: 1 - teamFiveHour,
        },
        {
          window: '7d',
          durationMs: 604_800_000,
          meter: 'chat',
          accounts: 2,
          usedAccounts: 0.7,
          remainingAccounts: 1.3,
        },
      ],
    },
  };
}
