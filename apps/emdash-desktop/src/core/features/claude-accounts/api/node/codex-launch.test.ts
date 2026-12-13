import { describe, expect, it } from 'vitest';
import { CODEX_AUTH_OVERRIDE_ENV, applyCodexAccountEnv } from './codex-launch';

describe('applyCodexAccountEnv', () => {
  const launch = {
    accountId: 'account-1',
    configDir: '/data/codex-accounts/account-1',
    sqliteHome: '/home/user/.codex',
  };

  it('sets both homes and drops credentials that outrank the sign-in', () => {
    expect(
      applyCodexAccountEnv(
        {
          OPENAI_API_KEY: 'sk-key',
          CODEX_API_KEY: 'codex-key',
          CODEX_ACCESS_TOKEN: 'token',
          CODEX_HOME: '/user/codex',
          CODEX_SQLITE_HOME: '/user/sqlite',
          OPENAI_BASE_URL: 'https://proxy',
        },
        launch
      )
    ).toEqual({
      env: {
        OPENAI_BASE_URL: 'https://proxy',
        CODEX_HOME: '/data/codex-accounts/account-1',
        CODEX_SQLITE_HOME: '/home/user/.codex',
      },
      unsetEnv: ['OPENAI_API_KEY', 'CODEX_API_KEY', 'CODEX_ACCESS_TOKEN'],
    });
  });

  it('matches names whatever their case, as Windows does', () => {
    const { env } = applyCodexAccountEnv(
      {
        openai_api_key: 'sk-key',
        Codex_Api_Key: 'codex-key',
        codex_access_token: 'token',
        Codex_Home: 'C:\\other',
        codex_sqlite_home: 'C:\\sqlite',
      },
      launch
    );

    expect(env).toEqual({
      CODEX_HOME: '/data/codex-accounts/account-1',
      CODEX_SQLITE_HOME: '/home/user/.codex',
    });
  });

  it('always unsets every override, even when the session does not set them', () => {
    expect(applyCodexAccountEnv({}, launch).unsetEnv).toEqual([...CODEX_AUTH_OVERRIDE_ENV]);
  });

  it('leaves the session variables it was given untouched', () => {
    const sessionEnv = Object.freeze({ CODEX_HOME: '/user/codex', OPENAI_API_KEY: 'sk-key' });

    applyCodexAccountEnv(sessionEnv, launch);

    expect(sessionEnv).toEqual({ CODEX_HOME: '/user/codex', OPENAI_API_KEY: 'sk-key' });
  });
});
