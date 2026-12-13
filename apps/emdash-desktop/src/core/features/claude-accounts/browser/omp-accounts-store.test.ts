import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OmpAccountsRpcClient } from '../api/browser/omp-client';
import type {
  OmpAccount,
  OmpAccountsEvent,
  OmpAccountsState,
  OmpAccountUsage,
} from '../api/omp-types';
import { choosableAccounts } from './account-model';
import { ClaudeAccountsStore } from './claude-accounts-store';

const automatic: OmpAccount = {
  id: 'primary',
  label: 'Automatic',
  kind: 'primary',
  loggedIn: true,
};
const team: OmpAccount = {
  id: 'b'.repeat(64),
  label: 'Team',
  kind: 'extra',
  loggedIn: true,
  email: 'team@example.com',
  plan: 'team',
};
const pending: OmpAccount = { id: 'pending-a1', label: 'New', kind: 'extra', loggedIn: false };

function weekly(accountId: string, usedPercent: number, plan: string): OmpAccountUsage {
  return {
    accountId,
    status: 'fresh',
    snapshot: {
      fetchedAt: new Date(0).toISOString(),
      subscriptionType: plan,
      fiveHour: null,
      sevenDay: { usedPercent, resetsAt: null },
      sevenDayOpus: null,
      sevenDaySonnet: null,
      limits: [],
    },
  };
}

/** A fake of the `ompAccounts` domain client, as the Oh My Pi app store gets it. */
function createOmpClient(state: OmpAccountsState, usage: OmpAccountUsage[]) {
  let onEvent: ((event: OmpAccountsEvent) => void) | undefined;
  const client = {
    list: vi.fn(async () => state),
    create: vi.fn(),
    rename: vi.fn(),
    remove: vi.fn(),
    setDefault: vi.fn(async (_input: { accountId: string }) => ({
      success: true as const,
      data: undefined,
    })),
    refreshIdentity: vi.fn(async ({ accountId }: { accountId: string }) => {
      const account = state.accounts.find((candidate) => candidate.id === accountId);
      return account
        ? { success: true as const, data: { ...account } }
        : { success: false as const, error: { type: 'not-found' as const, accountId } };
    }),
    usage: vi.fn(async (_input: { force?: boolean }) => usage),
    setAutoSwitchOnLimit: vi.fn(async (_input: { enabled: boolean }) => undefined),
    diagnose: vi.fn(),
    events: {
      subscribe: vi.fn(
        async (_key: undefined, options: { onEvent: (event: OmpAccountsEvent) => void }) => {
          onEvent = options.onEvent;
          return () => undefined;
        }
      ),
    },
  };
  return {
    client,
    emit: (event: OmpAccountsEvent) => onEvent?.(event),
  };
}

function createStore(client: ReturnType<typeof createOmpClient>['client']) {
  return new ClaudeAccountsStore({
    getClient: async () => client as unknown as OmpAccountsRpcClient,
    isWindowVisible: () => true,
    onWindowVisibilityChange: () => () => undefined,
  });
}

describe('ClaudeAccountsStore on the Oh My Pi client', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("loads Oh My Pi's accounts and the Automatic pool usage from the client it is given", async () => {
    const state: OmpAccountsState = {
      accounts: [automatic, team, pending],
      defaultAccountId: 'primary',
    };
    const { client } = createOmpClient(state, [
      weekly('primary', 50, '2 accounts'),
      weekly(team.id, 20, 'team'),
      { accountId: pending.id, status: 'unavailable', snapshot: null, reason: 'not-logged-in' },
    ]);
    const store = createStore(client);

    store.start();
    await vi.advanceTimersByTimeAsync(0);

    expect(client.list).toHaveBeenCalled();
    expect(client.usage).toHaveBeenCalled();
    expect(store.accounts.map((account) => account.id)).toEqual(['primary', team.id, pending.id]);
    expect(store.usage.get('primary')?.snapshot?.subscriptionType).toBe('2 accounts');
    expect(store.isSignedIn(pending)).toBe(false);
    expect(choosableAccounts(store.accounts).map((account) => account.id)).toEqual([
      'primary',
      team.id,
    ]);
    store.dispose();
  });

  it('prefers another account through the Oh My Pi client and follows its events', async () => {
    const state: OmpAccountsState = { accounts: [automatic, team], defaultAccountId: 'primary' };
    const { client, emit } = createOmpClient(state, [weekly('primary', 0, '1 account')]);
    const store = createStore(client);
    store.start();
    await vi.advanceTimersByTimeAsync(0);

    const result = await store.setDefault(team.id);

    expect(result.success).toBe(true);
    expect(client.setDefault).toHaveBeenCalledWith({ accountId: team.id });
    expect(store.defaultAccountId).toBe(team.id);

    // A pending sign-in that was bound arrives on the ompAccounts event stream.
    emit({ type: 'changed', state: { ...state, defaultAccountId: 'primary' } });
    expect(store.defaultAccountId).toBe('primary');
    store.dispose();
  });

  it('reports a pending account that is gone after its sign-in was bound', async () => {
    const state: OmpAccountsState = { accounts: [automatic, team], defaultAccountId: 'primary' };
    const { client } = createOmpClient(state, []);
    const store = createStore(client);
    store.start();
    await vi.advanceTimersByTimeAsync(0);

    const result = await store.refreshIdentity(pending.id);

    expect(result).toEqual({
      success: false,
      error: { type: 'not-found', accountId: pending.id },
    });
    expect(store.accounts.map((account) => account.id)).toEqual(['primary', team.id]);
    store.dispose();
  });
});
