import { describe, expect, it } from 'vitest';
import { ompAccountId } from './omp-identity';
import {
  DISABLED,
  FIVE_HOUR_RESET,
  GENERATED_AT,
  NO_USAGE,
  PLUS,
  PLUS_WEEK_RESET,
  TEAM,
  TEAM_WEEK_RESET,
  usageAnswer,
} from './omp-test-fixtures';
import { isOmpSnapshotAtLimit, parseOmpUsageReport } from './omp-usage-report';

const iso = (ms: number) => new Date(ms).toISOString();

function parsed(answer: unknown = usageAnswer()) {
  const result = parseOmpUsageReport(JSON.stringify(answer));
  if (!result.success) throw new Error('expected a report');
  return result.data;
}

describe('parseOmpUsageReport', () => {
  it('discovers reported, usage-less and disabled ChatGPT accounts, keyed by pin hash', () => {
    const report = parsed();
    expect(report.accounts.map((account) => account.id)).toEqual([
      ompAccountId(PLUS),
      ompAccountId(TEAM),
      ompAccountId(NO_USAGE),
      ompAccountId(DISABLED),
    ]);
    expect(report.accounts.map((account) => [account.plan, account.signedIn])).toEqual([
      ['plus', true],
      ['team', true],
      [undefined, true],
      [undefined, false],
    ]);
    expect(report.accounts[0]).toMatchObject({
      email: PLUS.email,
      accountId: PLUS.accountId,
      orgId: PLUS.orgId,
      credentialId: 5,
    });
  });

  it('maps a plus account with only a weekly window', () => {
    const plus = parsed().accounts[0]!;
    expect(plus.usage).toEqual({
      success: true,
      data: {
        fetchedAt: iso(GENERATED_AT - 1000),
        subscriptionType: 'plus',
        fiveHour: null,
        sevenDay: { usedPercent: 40, resetsAt: iso(PLUS_WEEK_RESET) },
        sevenDayOpus: null,
        sevenDaySonnet: null,
        limits: [],
      },
    });
  });

  it('maps an exhausted team five-hour window to 100%', () => {
    const team = parsed(usageAnswer({ teamFiveHour: 0.97, teamExhausted: true })).accounts[1]!;
    if (!team.usage.success) throw new Error('expected usage');
    expect(team.usage.data.fiveHour).toEqual({ usedPercent: 100, resetsAt: iso(FIVE_HOUR_RESET) });
    expect(team.usage.data.sevenDay?.usedPercent).toBeCloseTo(30);
    expect(isOmpSnapshotAtLimit(team.usage.data)).toBe(true);
  });

  it('forces the fullest window to 100% when only limitReached says so', () => {
    const answer = usageAnswer({ teamFiveHour: 0.5, teamExhausted: false });
    (answer.reports[1]!.metadata as Record<string, unknown>).limitReached = true;
    const team = parsed(answer).accounts[1]!;
    if (!team.usage.success) throw new Error('expected usage');
    expect(team.usage.data.fiveHour?.usedPercent).toBe(100);
    expect(team.usage.data.sevenDay?.usedPercent).toBeCloseTo(30);
  });

  it('drops windows without a length from accounts and from Automatic', () => {
    const report = parsed();
    const team = report.accounts[1]!;
    if (!team.usage.success || !report.capacity.success) throw new Error('expected usage');
    expect(team.usage.data.limits).toEqual([]);
    expect(team.usage.data.fiveHour).not.toBeNull();
    expect(report.capacity.data.limits).toEqual([]);
  });

  it('puts windows of other lengths into limits', () => {
    const answer = usageAnswer();
    const reportLimits = answer.reports[0]!.limits as Array<Record<string, unknown>>;
    reportLimits.push({
      id: 'openai-codex:1d',
      label: '1 day',
      scope: { windowId: '1d' },
      window: { id: '1d', durationMs: 86_400_000, resetsAt: GENERATED_AT },
      amount: { usedFraction: 0.25 },
      status: 'ok',
    });
    const plus = parsed(answer).accounts[0]!;
    if (!plus.usage.success) throw new Error('expected usage');
    expect(plus.usage.data.limits).toEqual([
      {
        kind: '1d',
        group: '1 day',
        scope: '1d',
        usedPercent: 25,
        resetsAt: iso(GENERATED_AT),
        severity: null,
      },
    ]);
  });

  it('reports a rejected usage request as unauthorized and a disabled one as signed out', () => {
    const report = parsed();
    expect(report.accounts[2]!.usage).toEqual({ success: false, error: { type: 'unauthorized' } });
    expect(report.accounts[3]!.usage).toEqual({
      success: false,
      error: { type: 'not-logged-in' },
    });
  });

  it('builds the pool snapshot for Automatic from capacity', () => {
    const { capacity } = parsed(usageAnswer({ teamFiveHour: 0.5, teamExhausted: false }));
    expect(capacity).toEqual({
      success: true,
      data: {
        fetchedAt: iso(GENERATED_AT),
        subscriptionType: '3 accounts',
        fiveHour: { usedPercent: 50, resetsAt: iso(FIVE_HOUR_RESET) },
        sevenDay: { usedPercent: 35, resetsAt: iso(TEAM_WEEK_RESET) },
        sevenDayOpus: null,
        sevenDaySonnet: null,
        limits: [],
      },
    });
  });

  it('reports the pool as signed out when no ChatGPT account is usable', () => {
    const report = parsed({ generatedAt: GENERATED_AT, reports: [], capacity: {} });
    expect(report.accounts).toEqual([]);
    expect(report.capacity).toEqual({ success: false, error: { type: 'not-logged-in' } });
  });

  it('rejects malformed answers', () => {
    expect(parseOmpUsageReport('not json').success).toBe(false);
    expect(parseOmpUsageReport('{"reports":{}}')).toEqual({
      success: false,
      error: { type: 'unexpected-response', status: 0 },
    });
    expect(parseOmpUsageReport('[]').success).toBe(false);
  });

  it('skips malformed entries', () => {
    const report = parsed({
      reports: [
        null,
        'x',
        { provider: 'openai-codex', metadata: {} },
        { provider: 'openai-codex' },
      ],
      accountsWithoutUsage: 'nope',
    });
    expect(report.accounts).toEqual([]);
  });
});
