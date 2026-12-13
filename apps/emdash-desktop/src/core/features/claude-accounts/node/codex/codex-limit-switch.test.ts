import { ok } from '@emdash/shared';
import { describe, expect, it, vi } from 'vitest';
import type { AgentEvent } from '@core/primitives/agents/api';
import type { ClaudeAccountUsage } from '../../api/types';
import { ClaudeLimitSwitchService, type ClaudeLimitSwitchDeps } from '../limit-switch-service';

/**
 * The shared limit switch run for Codex (`providerId: 'codex'` and a Codex `limitLine`), beside
 * a Claude instance fed the same events: each handles only its own provider.
 */

const START = Date.parse('2026-12-12T12:00:00.000Z');

function usage(accountId: string, week: number): ClaudeAccountUsage {
  return {
    accountId,
    status: 'fresh',
    snapshot: {
      fetchedAt: new Date(START).toISOString(),
      subscriptionType: 'plus',
      fiveHour: null,
      sevenDay: { usedPercent: week, resetsAt: null },
      sevenDayOpus: null,
      sevenDaySonnet: null,
      limits: [],
    },
  };
}

function instance(overrides: Partial<ClaudeLimitSwitchDeps>) {
  const move = vi.fn(async (_input: { conversationId: string; accountId: string }) => ok({}));
  const logger = { info: vi.fn(), warn: vi.fn() };
  const service = new ClaudeLimitSwitchService({
    enabled: async () => true,
    accounts: async () => ({
      accounts: [
        { id: 'primary', label: 'Primary', kind: 'primary', loggedIn: true },
        { id: 'work', label: 'Work', kind: 'extra', loggedIn: true },
      ],
      defaultAccountId: 'primary',
    }),
    usage: async () => [usage('primary', 100), usage('work', 10)],
    describe: async (conversationId) => ({
      conversationId,
      projectId: 'p1',
      taskId: 't1',
      type: 'pty',
      accountId: 'primary',
    }),
    terminalTail: async () => "You've hit your limit · resets 3am",
    lastChatReply: async () => null,
    move: (input) => move(input),
    emit: vi.fn(),
    logger,
    now: () => START,
    ...overrides,
  });
  return { service, move, logger };
}

const event = (type: AgentEvent['type'], providerId: string): AgentEvent => ({
  type,
  providerId,
  conversationId: 'c1',
  projectId: 'p1',
  taskId: 't1',
  timestamp: START,
  payload: {},
});

describe('the limit switch for Codex', () => {
  it('moves a Codex conversation on its limit line and ignores Claude events', async () => {
    const limitLine = vi.fn(async () => "You've hit your usage limit.");
    const codex = instance({ providerId: 'codex', limitLine });
    const claude = instance({});

    for (const sent of [
      event('start', 'codex'),
      event('stop', 'codex'),
      event('start', 'claude'),
      event('stop', 'claude'),
    ]) {
      codex.service.handleAgentEvent(sent);
      claude.service.handleAgentEvent(sent);
    }
    await codex.service.idle();
    await claude.service.idle();

    // Each instance saw exactly one turn of its own provider and moved it.
    expect(limitLine).toHaveBeenCalledTimes(1);
    expect(codex.move).toHaveBeenCalledTimes(1);
    expect(codex.move.mock.calls[0]![0]).toMatchObject({ conversationId: 'c1', accountId: 'work' });
    expect(claude.move).toHaveBeenCalledTimes(1);
  });

  it('does not move when the Codex check finds no limit message', async () => {
    const codex = instance({ providerId: 'codex', limitLine: async () => null });
    codex.service.handleAgentEvent(event('start', 'codex'));
    codex.service.handleAgentEvent(event('stop', 'codex'));
    await codex.service.idle();
    expect(codex.move).not.toHaveBeenCalled();
  });

  it('logs under the Codex name', async () => {
    const codex = instance({
      providerId: 'codex',
      limitLine: async () => 'limit',
      usage: async () => [usage('primary', 50), usage('work', 10)],
    });
    codex.service.handleAgentEvent(event('start', 'codex'));
    codex.service.handleAgentEvent(event('stop', 'codex'));
    await codex.service.idle();
    expect(codex.logger.info).toHaveBeenCalledWith(
      'CodexAccounts: limit message without usage at the limit',
      expect.anything()
    );
  });
});
