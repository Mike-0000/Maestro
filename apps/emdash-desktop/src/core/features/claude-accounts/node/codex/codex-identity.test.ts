import { describe, expect, it } from 'vitest';
import { parseCodexAccountRead, parseCodexLoginStatus } from './codex-identity';

describe('parseCodexAccountRead', () => {
  it('keeps only email, plan, sign-in state and auth mode', () => {
    const identity = parseCodexAccountRead({
      account: {
        type: 'chatgpt',
        email: 'me@example.com',
        planType: 'plus',
        workspaceName: null,
      },
      userId: 'user-secret',
      requiresOpenaiAuth: true,
      workspaceRouting: { chatgptAccountId: 'acct-secret' },
    });
    expect(identity).toEqual({
      loggedIn: true,
      authMode: 'chatgpt',
      email: 'me@example.com',
      plan: 'plus',
    });
    expect(JSON.stringify(identity)).not.toContain('secret');
  });

  it('reads a signed-out home', () => {
    expect(parseCodexAccountRead({ account: null, requiresOpenaiAuth: true })).toEqual({
      loggedIn: false,
      authMode: null,
    });
  });

  it('reads an API key sign-in, which has no email', () => {
    expect(parseCodexAccountRead({ account: { type: 'apiKey' } })).toEqual({
      loggedIn: true,
      authMode: 'apiKey',
    });
  });

  it('returns null for another shape', () => {
    expect(parseCodexAccountRead(null)).toBeNull();
    expect(parseCodexAccountRead({ something: 1 })).toBeNull();
    expect(parseCodexAccountRead({ account: 'x' })).toBeNull();
  });
});

describe('parseCodexLoginStatus', () => {
  it('reads a signed-in status', () => {
    expect(parseCodexLoginStatus('\nLogged in using ChatGPT\n', 0)).toEqual({
      loggedIn: true,
      authMode: 'chatgpt',
    });
    expect(parseCodexLoginStatus('Logged in using an API key - sk-***', 0)).toEqual({
      loggedIn: true,
      authMode: 'apiKey',
    });
  });

  it('reads a signed-out status', () => {
    expect(parseCodexLoginStatus('Not logged in', 1)).toEqual({ loggedIn: false, authMode: null });
  });

  it('says nothing about output that is not a status', () => {
    expect(parseCodexLoginStatus('error: config.toml is invalid', 1)).toBeNull();
    expect(parseCodexLoginStatus('', 0)).toBeNull();
  });
});
