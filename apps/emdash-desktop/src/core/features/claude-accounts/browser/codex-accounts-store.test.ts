import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CodexAccountsRpcClient } from '../api/browser/codex-client';
import type {
  CodexAccount,
  CodexAccountsEvent,
  CodexAccountsState,
  CodexAccountUsage,
} from '../api/codex-types';
import { ClaudeAccountsStore } from './claude-accounts-store';

const primary: CodexAccount = {
  id: 'primary',
  label: 'Personal',
  kind: 'primary',
  loggedIn: true,
  email: 'me@example.com',
  plan: 'plus',
};
const work: CodexAccount = { id: 'work', label: 'Work', kind: 'extra', loggedIn: false };

function weekly(accountId: string, usedPercent: number): CodexAccountUsage {
  return {
    accountId,
    status: 'fresh',
    snapshot: {
      fetchedAt: new Date(0).toISOString(),
      subscriptionType: 'plus',
      fiveHour: null,
      sevenDay: { usedPercent, resetsAt: null },
      sevenDayOpus: null,
      sevenDaySonnet: null,
      limits: [],
    },
  };
}

/** A fake of the `codexAccounts` domain client, as the Codex app store gets it. */
function createCodexClient(state: CodexAccountsState, usage: CodexAccountUsage[]) {
  let onEvent: ((event: CodexAccountsEvent) => void) | undefined;
  const client = {
    list: vi.fn(async () => state),
    create: vi.fn(),
    rename: vi.fn(),
    remove: vi.fn(),
    setDefault: vi.fn(async (_input: { accountId: string }) => ({
      success: true as const,
      data: undefined,
    })),
    refreshIdentity: vi.fn(async ({ accountId }: { accountId: string }) => ({
      success: true as const,
      data: { ...(state.accounts.find((account) => account.id === accountId) ?? work) },
    })),
    usage: vi.fn(async (_input: { force?: boolean }) => usage),
    setAutoSwitchOnLimit: vi.fn(async (_input: { enabled: boolean }) => undefined),
    diagnose: vi.fn(),
    events: {
      subscribe: vi.fn(
        async (_key: undefined, options: { onEvent: (event: CodexAccountsEvent) => void }) => {
          onEvent = options.onEvent;
          return () => undefined;
        }
      ),
    },
  };
  return {
    client,
    emit: (event: CodexAccountsEvent) => onEvent?.(event),
  };
}

describe('ClaudeAccountsStore on the ChatGPT (Codex) client', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('loads ChatGPT accounts and usage from the Codex client it is given', async () => {
    const state: CodexAccountsState = { accounts: [primary, work], defaultAccountId: 'primary' };
    const { client } = createCodexClient(state, [
      weekly('primary', 30),
      { accountId: 'work', status: 'unavailable', snapshot: null, reason: 'not-logged-in' },
    ]);
    const store = new ClaudeAccountsStore({
      getClient: async () => client as unknown as CodexAccountsRpcClient,
      isWindowVisible: () => true,
      onWindowVisibilityChange: () => () => undefined,
    });

    store.start();
    await vi.advanceTimersByTimeAsync(0);

    expect(client.list).toHaveBeenCalled();
    expect(client.usage).toHaveBeenCalled();
    expect(store.accounts.map((account) => account.id)).toEqual(['primary', 'work']);
    expect(store.defaultAccount?.email).toBe('me@example.com');
    expect(store.usage.get('primary')?.snapshot?.sevenDay?.usedPercent).toBe(30);
    expect(store.hasAnySignIn).toBe(true);
    expect(store.isSignedIn(work)).toBe(false);
    store.dispose();
  });

  it('switches the default ChatGPT account through the Codex client', async () => {
    const state: CodexAccountsState = {
      accounts: [primary, { ...work, loggedIn: true }],
      defaultAccountId: 'primary',
    };
    const { client, emit } = createCodexClient(state, [weekly('primary', 10), weekly('work', 5)]);
    const store = new ClaudeAccountsStore({
      getClient: async () => client as unknown as CodexAccountsRpcClient,
      isWindowVisible: () => true,
      onWindowVisibilityChange: () => () => undefined,
    });
    store.start();
    await vi.advanceTimersByTimeAsync(0);

    const result = await store.setDefault('work');

    expect(result.success).toBe(true);
    expect(client.setDefault).toHaveBeenCalledWith({ accountId: 'work' });
    expect(store.defaultAccountId).toBe('work');

    // Later changes arrive on the codexAccounts event stream.
    emit({ type: 'changed', state: { ...state, defaultAccountId: 'primary' } });
    expect(store.defaultAccountId).toBe('primary');
    store.dispose();
  });
});
