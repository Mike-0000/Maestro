import { describe, expect, it } from 'vitest';
import { applyOmpAccountEnv } from './omp-launch';

describe('applyOmpAccountEnv', () => {
  const launch = { accountId: 'a'.repeat(64), overlayPath: '/data/omp-accounts/overlays/a.yml' };

  it('adds the overlay as the only file when nothing is set', () => {
    expect(applyOmpAccountEnv({ OTHER: '1' }, launch, undefined, ':')).toEqual({
      env: { OTHER: '1', PI_CONFIG_FILES: '/data/omp-accounts/overlays/a.yml' },
      unsetEnv: [],
    });
  });

  it('keeps the session value and appends the overlay last', () => {
    const { env } = applyOmpAccountEnv(
      { PI_CONFIG_FILES: '/user/one.yml:/user/two.yml' },
      launch,
      '/inherited.yml',
      ':'
    );

    expect(env.PI_CONFIG_FILES).toBe(
      '/user/one.yml:/user/two.yml:/data/omp-accounts/overlays/a.yml'
    );
  });

  it('keeps the inherited value when the session does not set one', () => {
    const { env } = applyOmpAccountEnv({}, launch, '/inherited.yml', ':');

    expect(env.PI_CONFIG_FILES).toBe('/inherited.yml:/data/omp-accounts/overlays/a.yml');
  });

  it('matches the name whatever its case, as Windows does', () => {
    const { env } = applyOmpAccountEnv(
      { Pi_Config_Files: '/user/one.yml' },
      launch,
      '/inherited.yml',
      ':'
    );

    expect(env).toEqual({ PI_CONFIG_FILES: '/user/one.yml:/data/omp-accounts/overlays/a.yml' });
  });

  it('does not list the overlay twice when applied again', () => {
    const first = applyOmpAccountEnv({}, launch, '/inherited.yml', ':');
    const second = applyOmpAccountEnv(first.env, launch, '/inherited.yml', ':');

    expect(second.env).toEqual(first.env);
  });

  it('joins with the Windows delimiter', () => {
    const windowsLaunch = { accountId: launch.accountId, overlayPath: 'C:\\data\\a.yml' };
    const { env } = applyOmpAccountEnv(
      { PI_CONFIG_FILES: 'C:\\user\\one.yml' },
      windowsLaunch,
      undefined,
      ';'
    );

    expect(env.PI_CONFIG_FILES).toBe('C:\\user\\one.yml;C:\\data\\a.yml');
  });

  it('leaves the session variables it was given untouched', () => {
    const sessionEnv = Object.freeze({ PI_CONFIG_FILES: '/user/one.yml' });

    applyOmpAccountEnv(sessionEnv, launch, undefined, ':');

    expect(sessionEnv).toEqual({ PI_CONFIG_FILES: '/user/one.yml' });
  });
});
