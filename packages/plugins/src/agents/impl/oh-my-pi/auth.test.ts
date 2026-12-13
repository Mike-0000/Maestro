import type { AgentAuthContext } from '@emdash/core/services/agent-plugins/api/plugins';
import { describe, expect, it, vi } from 'vitest';
import { ompAccountCount, ompAuthStatus } from './auth';
import { plugin, provider } from './index';

function ctx(overrides: Partial<AgentAuthContext> = {}): AgentAuthContext {
  return {
    cli: 'omp',
    env: {},
    exec: vi.fn().mockResolvedValue({ stdout: '', stderr: '' }),
    fs: {
      read: vi.fn(),
      write: vi.fn(),
      delete: vi.fn(),
      exists: vi.fn(),
      list: vi.fn(),
    },
    ...overrides,
  };
}

// Synthetic: the shape of `omp usage accounts`, with made-up identities.
const TWO_ACCOUNTS = [
  'openai-codex',
  '  email:a@example.test|org:00000000-0000-0000-0000-000000000001  plus',
  '  email:b@example.test|org:00000000-0000-0000-0000-000000000002    team',
  '',
].join('\n');

describe('oh-my-pi auth capability', () => {
  it('offers the ChatGPT sign-in as a CLI login', () => {
    expect(plugin.capabilities.auth).toEqual({
      kind: 'supported',
      methods: [
        {
          kind: 'cli-login',
          id: 'omp-login-openai-codex',
          name: 'Sign in with ChatGPT',
          args: ['login', 'openai-codex'],
          description: 'Open the Oh My Pi ChatGPT sign-in in a terminal.',
        },
      ],
    });
    expect(provider.behavior.auth?.checkStatus).toBe(ompAuthStatus);
    expect(provider.behavior.auth?.buildLoginCommand).toBeUndefined();
  });
});

describe('ompAuthStatus', () => {
  it('reports authenticated from a provider API key without running omp', async () => {
    const exec = vi.fn();
    await expect(
      ompAuthStatus(ctx({ env: { ANTHROPIC_API_KEY: 'test-key' }, exec }))
    ).resolves.toEqual({ kind: 'authenticated' });
    expect(exec).not.toHaveBeenCalled();
  });

  it('reports authenticated when omp lists stored accounts, with no account details', async () => {
    const exec = vi.fn().mockResolvedValue({ stdout: TWO_ACCOUNTS, stderr: '' });
    const status = await ompAuthStatus(ctx({ exec }));
    expect(status).toEqual({ kind: 'authenticated' });
    expect(JSON.stringify(status)).not.toContain('example.test');
    expect(exec).toHaveBeenCalledWith('omp', ['usage', 'accounts'], { timeout: 10_000 });
  });

  it('reports unknown, not signed out, when omp has no stored accounts', async () => {
    const exec = vi.fn().mockRejectedValue({
      code: 1,
      stdout: 'No OAuth accounts found. Run `omp` and use /login to add accounts.\n',
      stderr: '',
    });
    await expect(ompAuthStatus(ctx({ exec }))).resolves.toEqual({ kind: 'unknown' });
  });

  it('reports unknown for output it does not recognise', async () => {
    const exec = vi.fn().mockResolvedValue({ stdout: 'something else\n', stderr: '' });
    await expect(ompAuthStatus(ctx({ exec }))).resolves.toEqual({ kind: 'unknown' });
  });
});

describe('ompAccountCount', () => {
  it('counts the indented account lines under each provider', () => {
    expect(ompAccountCount(TWO_ACCOUNTS)).toBe(2);
    expect(ompAccountCount(`${TWO_ACCOUNTS}anthropic\r\n  email:c@example.test  max\r\n`)).toBe(3);
  });

  it('ignores indented lines that are not under a provider line', () => {
    expect(ompAccountCount('No OAuth accounts found. Run `omp`.\n  hint\n')).toBe(0);
    expect(ompAccountCount('')).toBe(0);
  });
});
