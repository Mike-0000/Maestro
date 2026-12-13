import { mkdir, mkdtemp, open, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CodexAccountsState } from '../../api/codex-types';
import {
  diagnoseCodexConversation,
  type CodexDiagnosticsPorts,
  type DiagnosedConversation,
} from './codex-diagnostics';

const THREAD = '01a26c46-1370-7e50-906e-43e592cd9eed';
const SECRET_PROMPT = 'please refactor the secret-prompt module';
const SECRET_REPLY = 'here is the secret-reply text';

let primary: string;
let accountHome: string;

const line = (type: string, payload: Record<string, unknown>) =>
  JSON.stringify({ timestamp: '2026-12-12T10:00:00.000Z', type, payload });

const STATE: CodexAccountsState = {
  accounts: [
    { id: 'primary', label: 'Primary', kind: 'primary', loggedIn: true, email: 'me@example.com' },
    { id: 'work', label: 'Work', kind: 'extra', loggedIn: true, configDir: 'x' },
  ],
  defaultAccountId: 'primary',
  autoSwitchOnLimit: true,
};

function ports(
  conversation: DiagnosedConversation | null,
  overrides: Partial<CodexDiagnosticsPorts> = {}
): CodexDiagnosticsPorts {
  return {
    describeConversation: async () => conversation,
    accounts: {
      list: async () => STATE,
      resolveAccountId: async (explicit) =>
        explicit && STATE.accounts.some((account) => account.id === explicit)
          ? explicit
          : 'primary',
      readIdentity: async () => ({
        success: true,
        data: { loggedIn: true, authMode: 'chatgpt', email: 'work@example.com', plan: 'pro' },
      }),
      sqliteHome: async () => primary,
      signInFolders: async () => [
        { id: 'primary', configDir: primary },
        { id: 'work', configDir: accountHome },
      ],
    },
    primaryHome: primary,
    usage: async (accountId) => ({ accountId, status: 'fresh', snapshot: null }),
    cliVersion: async () => 'codex-cli 0.177.3',
    fs: { readdir, open, readFile },
    readLogs: vi.fn(async () => [
      {
        ts: 1797700000,
        level: 'ERROR',
        target: 'codex_core::client',
        body: 'request failed: Authorization: Bearer sk-abcdefghijklmnopqrstuvwxyz0123456789',
      },
      { ts: 1797699000, level: 'WARN', target: 'codex_core', body: 'retrying\nstream' },
    ]),
    ...overrides,
  };
}

beforeEach(async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'codex-diagnostics-'));
  primary = path.join(root, '.codex');
  accountHome = path.join(root, 'accounts', 'work');
  await mkdir(accountHome, { recursive: true });
  const day = path.join(primary, 'sessions', '2026', '12', '12');
  await mkdir(day, { recursive: true });
  await writeFile(
    path.join(day, `rollout-2026-12-12T10-00-00-${THREAD}.jsonl`),
    [
      line('session_meta', { id: THREAD, base_instructions: { text: SECRET_PROMPT } }),
      line('event_msg', { type: 'task_started', turn_id: 't1' }),
      line('response_item', { type: 'message', content: [{ text: SECRET_PROMPT }] }),
      line('turn_context', { model: 'gpt-6.1-sol', cwd: '/repo' }),
      line('event_msg', { type: 'user_message', message: SECRET_PROMPT }),
      line('event_msg', {
        type: 'token_count',
        rate_limits: { primary: { used_percent: 100, window_minutes: 10080 } },
      }),
      line('event_msg', {
        type: 'task_complete',
        last_agent_message: SECRET_REPLY,
        duration_ms: 1200,
        error: {
          message: 'You’ve hit your usage limit. Try again at 7:47 PM.',
          codex_error_info: 'usage_limit_exceeded',
        },
      }),
      '',
    ].join('\n')
  );
  const configPath = path.join(accountHome, 'config.toml');
  await writeFile(
    configPath,
    `[[hooks.SessionStart]]\n[hooks.state."${configPath.replace(/\\/g, '\\\\')}:session_start:0:0"]\ntrusted_hash = "h"\n`
  );
});

afterEach(async () => {
  await rm(path.dirname(primary), { recursive: true, force: true });
});

describe('diagnoseCodexConversation', () => {
  it('reports account, usage, last turn, events and redacted logs, never prompt or reply text', async () => {
    const result = await diagnoseCodexConversation(
      { conversationId: 'c1' },
      ports({ providerId: 'codex', accountId: 'work', sessionId: THREAD, local: true })
    );

    expect(result.cliVersion).toBe('codex-cli 0.177.3');
    expect(result.account).toEqual({
      id: 'work',
      label: 'Work',
      email: 'wo***@example.com',
      plan: 'pro',
      signedIn: true,
      authMode: 'chatgpt',
    });
    expect(result.session).toMatchObject({
      threadId: THREAD,
      model: 'gpt-6.1-sol',
      lastTurn: { status: 'failed', errorCode: 'usage_limit_exceeded' },
    });
    expect(result.session.rolloutPath).toContain(THREAD);
    expect(result.recentEvents).toEqual([
      '2026-12-12T10:00:00.000Z task_started',
      '2026-12-12T10:00:00.000Z user_message',
      '2026-12-12T10:00:00.000Z token_count limits 100%/10080m',
      '2026-12-12T10:00:00.000Z task_complete error=usage_limit_exceeded 1200ms',
    ]);
    // Oldest first, one line each, secrets redacted.
    expect(result.logLines).toHaveLength(2);
    expect(result.logLines[0]).toContain('WARN codex_core: retrying stream');
    expect(result.logLines[1]).toContain('ERROR');
    expect(result.logLines[1]).not.toContain('sk-abcdefghijklmnopqrstuvwxyz0123456789');
    expect(result.problems).toEqual([]);

    const text = JSON.stringify(result);
    expect(text).not.toContain('secret-prompt');
    expect(text).not.toContain('secret-reply');
  });

  it('limits events and log lines as asked', async () => {
    const readLogs = vi.fn(async () => []);
    const result = await diagnoseCodexConversation(
      { conversationId: 'c1', events: 1, logLines: 5 },
      ports(
        { providerId: 'codex', accountId: 'work', sessionId: THREAD, local: true },
        { readLogs }
      )
    );
    expect(result.recentEvents).toHaveLength(1);
    expect(readLogs).toHaveBeenCalledWith(primary, THREAD, 5);
  });

  it('names the problems it finds', async () => {
    await writeFile(path.join(accountHome, 'config.toml'), 'model = "x"\n');
    const result = await diagnoseCodexConversation(
      { conversationId: 'c1' },
      ports(
        { providerId: 'codex', accountId: 'gone', sessionId: null, local: true },
        {
          cliVersion: async () => null,
          accounts: {
            ...ports(null).accounts,
            readIdentity: async () => ({
              success: true,
              data: { loggedIn: false, authMode: null },
            }),
          },
        }
      )
    );
    expect(result.account?.id).toBe('primary');
    expect(result.problems).toEqual(
      expect.arrayContaining([
        'the Codex CLI could not be run',
        'its recorded account was removed; it runs on the default account',
        'signed out',
        'no Codex session id recorded yet',
      ])
    );
  });

  it('reports missing hooks under an account home', async () => {
    await writeFile(path.join(accountHome, 'config.toml'), 'model = "x"\n');
    const result = await diagnoseCodexConversation(
      { conversationId: 'c1' },
      ports({ providerId: 'codex', accountId: 'work', sessionId: THREAD, local: true })
    );
    expect(result.problems).toContain('Maestro hooks missing from config.toml');
  });

  it('says so for a conversation that is not a local Codex one', async () => {
    const claude = await diagnoseCodexConversation(
      { conversationId: 'c1' },
      ports({ providerId: 'claude', sessionId: null, local: true })
    );
    expect(claude.account).toBeNull();
    expect(claude.problems).toContain('not a Codex conversation');

    const remote = await diagnoseCodexConversation(
      { conversationId: 'c1' },
      ports({ providerId: 'codex', sessionId: null, local: false })
    );
    expect(remote.account).toBeNull();

    const missing = await diagnoseCodexConversation({ conversationId: 'c1' }, ports(null));
    expect(missing.problems).toContain('no such conversation');
  });

  it('reports a log database that cannot be read', async () => {
    const result = await diagnoseCodexConversation(
      { conversationId: 'c1' },
      ports(
        { providerId: 'codex', sessionId: THREAD, local: true },
        {
          readLogs: async () => {
            throw new Error('unable to open database file');
          },
        }
      )
    );
    expect(result.problems).toContain(
      'the Codex log could not be read: unable to open database file'
    );
  });
});
