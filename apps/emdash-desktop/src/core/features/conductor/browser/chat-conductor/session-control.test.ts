import { describe, expect, it, vi } from 'vitest';
import type { ClaudeAccountUsage } from '@core/features/claude-accounts/api/types';
import { accountLimitRefusal } from '@core/features/claude-accounts/contributions/browser/conductor-accounts';
import {
  restartChatAgent,
  stopChatAgent,
  type MoveOutcome,
  type SessionControlDeps,
} from './session-control';

const primary = { id: 'primary', label: 'Primary' };
const work = { id: 'a1', label: 'Work' };

function control(overrides: Partial<SessionControlDeps> = {}) {
  let running = true;
  const steps: string[] = [];
  const moved = (
    data: Partial<Extract<MoveOutcome, { success: true }>['data']> = {}
  ): MoveOutcome => ({
    success: true,
    data: {
      conversationId: 'conv-1',
      fromAccountId: 'primary',
      toAccountId: 'a1',
      restarted: true,
      followUp: 'none',
      ...data,
    },
  });
  const deps: SessionControlDeps = {
    kind: 'pty',
    agentLabel: 'Claude Code',
    running: () => running,
    stop: vi.fn(async () => {
      steps.push('stop');
      running = false;
    }),
    stopped: vi.fn(async () => !running),
    start: vi.fn(async () => {
      steps.push('start');
      running = true;
      return true;
    }),
    deliver: vi.fn(async (prompt: string) => {
      steps.push(`deliver:${prompt}`);
      return true;
    }),
    currentAccount: () => primary,
    resolveAccount: (reference) =>
      reference.toLowerCase().includes('work')
        ? { ok: true, account: work }
        : reference.toLowerCase().includes('primary')
          ? { ok: true, account: primary }
          : { ok: false, message: `No Claude account matches "${reference}".` },
    move: vi.fn(async (_accountId: string, prompt: string | undefined) => {
      steps.push('move');
      return moved({ followUp: prompt !== undefined ? 'confirmed' : 'none' });
    }),
    describeMoveError: (error, target, previous) =>
      `Couldn't continue on ${target} (${error.type}); was on ${previous}.`,
    ...overrides,
  };
  return { deps, steps, moved, setRunning: (value: boolean) => (running = value) };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('restartChatAgent', () => {
  it('stops a running session, then starts it again on the same conversation', async () => {
    const { deps, steps } = control();
    const late = vi.fn();
    const result = await restartChatAgent(deps, {}, late);
    expect(steps).toEqual(['stop', 'start']);
    expect(result).toContain('Stopped the session and started it again');
    expect(deps.move).not.toHaveBeenCalled();
    expect(late).not.toHaveBeenCalled();
  });

  it('only starts a session that was not running', async () => {
    const { deps, steps, setRunning } = control();
    setRunning(false);
    const result = await restartChatAgent(deps, {}, vi.fn());
    expect(steps).toEqual(['start']);
    expect(result).toContain('was not running; started it');
  });

  it('sends the prompt after the restart without waiting, and reports one that did not arrive', async () => {
    const { deps, steps } = control();
    expect(await restartChatAgent(deps, { prompt: 'Carry on.' }, vi.fn())).toContain(
      'The prompt is typed once it takes input'
    );
    await settle();
    expect(steps).toEqual(['stop', 'start', 'deliver:Carry on.']);

    const late = vi.fn();
    const lost = control({ deliver: vi.fn(async () => false) });
    await restartChatAgent(lost.deps, { prompt: 'Carry on.' }, late);
    await settle();
    expect(late).toHaveBeenCalledWith('The restarted agent did not take the prompt.');
    const thrown = control({
      deliver: vi.fn(async () => {
        throw new Error('held too long');
      }),
    });
    await restartChatAgent(thrown.deps, { prompt: 'Carry on.' }, late);
    await settle();
    expect(late).toHaveBeenLastCalledWith(
      'The restarted agent did not take the prompt: held too long'
    );
  });

  it('does not start a session that would not stop, and says when it did not come back', async () => {
    const stuck = control({ stopped: vi.fn(async () => false) });
    await expect(restartChatAgent(stuck.deps, {}, vi.fn())).rejects.toThrow(
      'still shows it running'
    );
    expect(stuck.steps).toEqual(['stop']);

    const dead = control({ start: vi.fn(async () => false) });
    await expect(restartChatAgent(dead.deps, {}, vi.fn())).rejects.toThrow(
      'did not start again. The conversation is kept.'
    );
  });

  it('ends a chat agent and lets its next prompt start it', async () => {
    const { deps, steps } = control({ kind: 'acp' });
    expect(await restartChatAgent(deps, {}, vi.fn())).toContain('with its next prompt');
    expect(steps).toEqual(['stop']);
    expect(deps.start).not.toHaveBeenCalled();

    const prompted = control({ kind: 'acp' });
    expect(await restartChatAgent(prompted.deps, { prompt: 'Go on.' }, vi.fn())).toContain(
      'Ended the session and sent the prompt'
    );
    expect(prompted.steps).toEqual(['stop', 'deliver:Go on.']);
  });

  it('moves the chat to another account through the move, not by stopping it itself', async () => {
    const { deps, steps } = control();
    const result = await restartChatAgent(deps, { account: 'my work account' }, vi.fn());
    expect(steps).toEqual(['move']);
    expect(deps.move).toHaveBeenCalledWith('a1', undefined);
    expect(result).toBe(
      'Stopped the session and resumed the conversation on Work (it was on Primary).'
    );

    const prompted = control();
    const sent = await restartChatAgent(
      prompted.deps,
      { account: 'Work', prompt: 'Carry on.' },
      vi.fn()
    );
    expect(prompted.deps.move).toHaveBeenCalledWith('a1', 'Carry on.');
    expect(sent).toContain('The prompt was sent and the agent started on it.');
    expect(prompted.steps).toEqual(['move']);
  });

  it('says what a move left undone', async () => {
    const idle = control();
    idle.setRunning(false);
    idle.deps.move = vi.fn(async () => idle.moved({ restarted: false }));
    expect(await restartChatAgent(idle.deps, { account: 'Work' }, vi.fn())).toContain(
      'was not running and was not started'
    );

    const unsent = control();
    unsent.deps.move = vi.fn(async () => unsent.moved({ followUp: 'failed' }));
    const failed = await restartChatAgent(
      unsent.deps,
      { account: 'Work', prompt: 'Carry on.' },
      vi.fn()
    );
    expect(failed).toContain('The prompt was not sent: send it with send_to_agent.');
    expect(failed).not.toContain('The prompt was sent');

    // Typed and submitted, but the agent never showed it took it: never reported as sent.
    const unconfirmed = control();
    unconfirmed.deps.move = vi.fn(async () => unconfirmed.moved({ followUp: 'typed-unconfirmed' }));
    const typed = await restartChatAgent(
      unconfirmed.deps,
      { account: 'Work', prompt: 'Carry on.' },
      vi.fn()
    );
    expect(typed).toContain(
      'The prompt was typed into the agent, but it did not show that it received it: check with read_chat before sending it again.'
    );
    expect(typed).not.toContain('The prompt was sent');
  });

  it('changes nothing for an account it cannot use', async () => {
    const unknown = control();
    await expect(restartChatAgent(unknown.deps, { account: 'Nope' }, vi.fn())).rejects.toThrow(
      'No Claude account matches "Nope". Nothing was changed.'
    );
    expect(unknown.steps).toEqual([]);

    const gemini = control({ agentLabel: 'Gemini', currentAccount: () => null });
    await expect(restartChatAgent(gemini.deps, { account: 'Work' }, vi.fn())).rejects.toThrow(
      "this chat's agent is Gemini"
    );
    expect(gemini.steps).toEqual([]);

    const failed = control({
      move: vi.fn(async () => ({
        success: false as const,
        error: { type: 'account-signed-out' as const, accountId: 'a1' },
      })),
    });
    await expect(restartChatAgent(failed.deps, { account: 'Work' }, vi.fn())).rejects.toThrow(
      "Couldn't continue on Work (account-signed-out); was on Primary."
    );
  });

  describe('an account at its limit', () => {
    const NOW = Date.parse('2026-12-13T10:00:00Z');
    const HOUR = 3_600_000;
    function usage(
      fiveHour: { usedPercent: number; resetsInHours: number } | null,
      sevenDay: { usedPercent: number; resetsInHours: number } | null
    ): ClaudeAccountUsage {
      const window = (w: { usedPercent: number; resetsInHours: number } | null) =>
        w
          ? {
              usedPercent: w.usedPercent,
              resetsAt: new Date(NOW + w.resetsInHours * HOUR).toISOString(),
            }
          : null;
      return {
        accountId: 'a1',
        status: 'fresh',
        snapshot: {
          fetchedAt: new Date(NOW).toISOString(),
          subscriptionType: 'max',
          fiveHour: window(fiveHour),
          sevenDay: window(sevenDay),
        },
      } as ClaudeAccountUsage;
    }

    /** Deps refusing by the account's usage, as the app wires them (list_accounts' figures). */
    const limitedBy = (known: ClaudeAccountUsage | undefined) => ({
      limitRefusal: (account: { label: string }) => accountLimitRefusal(account.label, known, NOW),
    });

    it('refuses a move to an account whose weekly window is nearly used up', async () => {
      const full = control(
        limitedBy(
          usage({ usedPercent: 0, resetsInHours: 4 }, { usedPercent: 99, resetsInHours: 17.5 })
        )
      );
      await expect(
        restartChatAgent(full.deps, { account: 'Work', prompt: 'Carry on.' }, vi.fn())
      ).rejects.toThrow(
        'Work is at 99% of its weekly limit (resets in 17 hr): pick another account or ask the developer.'
      );
      expect(full.deps.move).not.toHaveBeenCalled();
      expect(full.steps).toEqual([]);
    });

    it('refuses on the 5-hour window too, from 98%', async () => {
      const full = control(
        limitedBy(
          usage({ usedPercent: 98, resetsInHours: 2 }, { usedPercent: 40, resetsInHours: 90 })
        )
      );
      await expect(restartChatAgent(full.deps, { account: 'Work' }, vi.fn())).rejects.toThrow(
        'Work is at 98% of its 5-hour limit (resets in 2 hr)'
      );
      expect(full.deps.move).not.toHaveBeenCalled();
    });

    it('moves when usage is unknown, below the bar, or the full window has reset', async () => {
      for (const known of [
        undefined,
        { accountId: 'a1', status: 'error', snapshot: null } as unknown as ClaudeAccountUsage,
        usage({ usedPercent: 97, resetsInHours: 2 }, { usedPercent: 90, resetsInHours: 50 }),
        usage({ usedPercent: 100, resetsInHours: -1 }, null),
      ]) {
        const ok = control(limitedBy(known));
        await restartChatAgent(ok.deps, { account: 'Work' }, vi.fn());
        expect(ok.deps.move).toHaveBeenCalledWith('a1', undefined);
      }
      // No usage source at all (the default deps): allowed as before.
      const bare = control();
      await restartChatAgent(bare.deps, { account: 'Work' }, vi.fn());
      expect(bare.deps.move).toHaveBeenCalled();
    });

    it('moves to a full account when the developer asked for it anyway (despite_limit)', async () => {
      const asked = control(limitedBy(usage(null, { usedPercent: 99, resetsInHours: 17 })));
      await restartChatAgent(
        asked.deps,
        { account: 'Work', prompt: 'Carry on.', despiteLimit: true },
        vi.fn()
      );
      expect(asked.deps.move).toHaveBeenCalledWith('a1', 'Carry on.');

      // The refusal says how to override, and for whom.
      const refused = control(limitedBy(usage(null, { usedPercent: 99, resetsInHours: 17 })));
      await expect(restartChatAgent(refused.deps, { account: 'Work' }, vi.fn())).rejects.toThrow(
        'Only if the developer named this account in their own words and wants it anyway, call again with despite_limit.'
      );
    });

    it('treats old figures without a reset time as unknown, fresh ones as known', async () => {
      const noReset = (status: 'stale' | 'fresh') =>
        ({
          accountId: 'a1',
          status,
          snapshot: {
            fetchedAt: new Date(NOW - 30 * HOUR).toISOString(),
            subscriptionType: 'max',
            fiveHour: null,
            sevenDay: { usedPercent: 99, resetsAt: null },
          },
        }) as ClaudeAccountUsage;
      const stale = control(limitedBy(noReset('stale')));
      await restartChatAgent(stale.deps, { account: 'Work' }, vi.fn());
      expect(stale.deps.move).toHaveBeenCalled();

      const fresh = control(limitedBy(noReset('fresh')));
      await expect(restartChatAgent(fresh.deps, { account: 'Work' }, vi.fn())).rejects.toThrow(
        'Work is at 99% of its weekly limit: pick another account'
      );
    });

    it('still restarts in place on the account it already runs on', async () => {
      const same = control(limitedBy(usage(null, { usedPercent: 99, resetsInHours: 17 })));
      expect(await restartChatAgent(same.deps, { account: 'Primary' }, vi.fn())).toContain(
        'already runs on Primary'
      );
    });
  });

  it('restarts in place when asked for the account the agent is already on', async () => {
    const { deps, steps } = control();
    const result = await restartChatAgent(deps, { account: 'Primary' }, vi.fn());
    expect(steps).toEqual(['stop', 'start']);
    expect(deps.move).not.toHaveBeenCalled();
    expect(result).toContain('already runs on Primary');
  });
});

describe('stopChatAgent', () => {
  it('stops a running session and keeps the conversation', async () => {
    const { deps, steps } = control();
    expect(await stopChatAgent(deps)).toContain('Stopped the session');
    expect(steps).toEqual(['stop']);
  });

  it('does nothing when it is not running, and says when the stop did not take', async () => {
    const idle = control();
    idle.setRunning(false);
    expect(await stopChatAgent(idle.deps)).toContain('not running');
    expect(idle.steps).toEqual([]);

    const stuck = control({ stopped: vi.fn(async () => false) });
    await expect(stopChatAgent(stuck.deps)).rejects.toThrow('still shows it running');
  });
});
