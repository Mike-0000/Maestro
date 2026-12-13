import { describe, expect, it, vi } from 'vitest';
import {
  mapCodexRateLimits,
  readCodexAccount,
  rpcErrorToUsageError,
  type CodexAppServerQueryFn,
} from './codex-usage-client';

const NOW = Date.parse('2026-12-12T12:00:00.000Z');
const now = () => NOW;
const RESET = 1797709626;
const RESET_ISO = new Date(RESET * 1000).toISOString();

const window = (usedPercent: number, windowDurationMins: number) => ({
  usedPercent,
  windowDurationMins,
  resetsAt: RESET,
});

const limit = (fields: Record<string, unknown>) => ({
  limitId: 'codex',
  limitName: null,
  primary: null,
  secondary: null,
  credits: { hasCredits: false, unlimited: false, balance: '0' },
  planType: 'plus',
  rateLimitReachedType: null,
  ...fields,
});

describe('mapCodexRateLimits', () => {
  it('maps a Plus account, which has only the weekly window', () => {
    const plus = limit({ primary: window(53, 10080) });
    expect(
      mapCodexRateLimits({ rateLimits: plus, rateLimitsByLimitId: { codex: plus } }, now)
    ).toEqual({
      fetchedAt: new Date(NOW).toISOString(),
      subscriptionType: 'plus',
      fiveHour: null,
      sevenDay: { usedPercent: 53, resetsAt: RESET_ISO },
      sevenDayOpus: null,
      sevenDaySonnet: null,
      limits: [],
    });
  });

  it('maps a Pro account with a five-hour and a weekly window', () => {
    const pro = limit({ planType: 'pro', primary: window(12, 300), secondary: window(40, 10080) });
    const snapshot = mapCodexRateLimits({ rateLimits: pro }, now);
    expect(snapshot?.subscriptionType).toBe('pro');
    expect(snapshot?.fiveHour).toEqual({ usedPercent: 12, resetsAt: RESET_ISO });
    expect(snapshot?.sevenDay).toEqual({ usedPercent: 40, resetsAt: RESET_ISO });
    expect(snapshot?.limits).toEqual([]);
  });

  it('lists another limit id and an unknown window length as extra limits', () => {
    const snapshot = mapCodexRateLimits(
      {
        rateLimits: limit({ primary: window(10, 10080), secondary: window(20, 60) }),
        rateLimitsByLimitId: {
          codex: limit({ primary: window(10, 10080) }),
          codex_bengalfox: limit({
            limitId: 'codex_bengalfox',
            limitName: 'GPT-5.3-Codex-Spark',
            primary: window(70, 300),
          }),
        },
      },
      now
    );
    expect(snapshot?.limits).toEqual([
      {
        kind: '60m',
        group: null,
        scope: null,
        usedPercent: 20,
        resetsAt: RESET_ISO,
        severity: null,
      },
      {
        kind: 'codex_bengalfox',
        group: 'GPT-5.3-Codex-Spark',
        scope: '300m',
        usedPercent: 70,
        resetsAt: RESET_ISO,
        severity: null,
      },
    ]);
  });

  it('counts a reached limit as fully used, so the limit switch sees it', () => {
    const reachedAll = mapCodexRateLimits(
      {
        rateLimits: limit({
          primary: window(97, 300),
          secondary: window(40, 10080),
          rateLimitReachedType: 'rate_limit_reached',
        }),
      },
      now
    );
    expect(reachedAll?.fiveHour?.usedPercent).toBe(100);
    expect(reachedAll?.sevenDay?.usedPercent).toBe(100);

    const reachedSecondary = mapCodexRateLimits(
      {
        rateLimits: limit({
          primary: window(30, 300),
          secondary: window(99, 10080),
          rateLimitReachedType: 'secondary',
        }),
      },
      now
    );
    expect(reachedSecondary?.fiveHour?.usedPercent).toBe(30);
    expect(reachedSecondary?.sevenDay?.usedPercent).toBe(100);
  });

  it('returns null for a malformed answer and clamps odd numbers', () => {
    expect(mapCodexRateLimits(null, now)).toBeNull();
    expect(mapCodexRateLimits({ rateLimits: 'x' }, now)).toBeNull();
    const odd = mapCodexRateLimits(
      {
        rateLimits: limit({
          primary: { usedPercent: 'lots', windowDurationMins: 10080, resetsAt: 'soon' },
          secondary: { usedPercent: 250, windowDurationMins: 300 },
        }),
      },
      now
    );
    expect(odd?.sevenDay).toEqual({ usedPercent: 0, resetsAt: null });
    expect(odd?.fiveHour).toEqual({ usedPercent: 100, resetsAt: null });
  });
});

describe('readCodexAccount', () => {
  const answers = (account: unknown, rateLimits: unknown) =>
    vi.fn<CodexAppServerQueryFn>(async () => ({
      success: true,
      data: {
        account: { ok: true, result: account },
        rateLimits:
          rateLimits instanceof Error
            ? { ok: false, code: -1, message: rateLimits.message }
            : { ok: true, result: rateLimits },
      },
    }));

  it('reads identity and usage from one app-server answer', async () => {
    const query = answers(
      { account: { type: 'chatgpt', email: 'a@example.com', planType: 'plus' } },
      { rateLimits: limit({ primary: window(5, 10080) }) }
    );
    const report = await readCodexAccount(null, query, now);
    expect(query).toHaveBeenCalledWith(null, ['account', 'rateLimits']);
    expect(report.identity).toEqual({
      loggedIn: true,
      authMode: 'chatgpt',
      email: 'a@example.com',
      plan: 'plus',
    });
    expect(report.usage.success && report.usage.data.sevenDay?.usedPercent).toBe(5);
  });

  it('reports a signed-out account as not logged in', async () => {
    const report = await readCodexAccount(
      null,
      answers({ account: null }, new Error('codex account authentication required')),
      now
    );
    expect(report.identity).toEqual({ loggedIn: false, authMode: null });
    expect(report.usage).toEqual({ success: false, error: { type: 'not-logged-in' } });
  });

  it('reports a server that never answered as a network failure', async () => {
    const report = await readCodexAccount(
      null,
      async () => ({ success: false, error: { type: 'timeout' } }),
      now
    );
    expect(report.identity).toBeNull();
    expect(!report.usage.success && report.usage.error.type).toBe('network');
  });
});

describe('rpcErrorToUsageError', () => {
  it('classifies the server’s errors', () => {
    expect(rpcErrorToUsageError({ code: null, message: 'HTTP 401 Unauthorized' })).toEqual({
      type: 'unauthorized',
    });
    expect(rpcErrorToUsageError({ code: null, message: '429 Too Many Requests' })).toEqual({
      type: 'rate-limited',
    });
    expect(
      rpcErrorToUsageError({ code: null, message: 'codex account authentication required' })
    ).toEqual({ type: 'not-logged-in' });
    expect(rpcErrorToUsageError({ code: -32603, message: 'boom' })).toEqual({
      type: 'unexpected-response',
      status: -32603,
    });
  });
});
