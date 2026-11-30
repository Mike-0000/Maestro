import { describe, expect, it } from 'vitest';
import { isSecretFileName, isSecretFilePath } from './secret-files';

describe('isSecretFileName', () => {
  it.each([
    '.env',
    '.env.local',
    '.env.production',
    '.ENV',
    '.Env.Local',
    '.env.',
    '.envrc',
    '.ENVRC',
    'prod.env',
    'app.env',
    'App.ENV',
  ])('treats %s as secret', (name) => expect(isSecretFileName(name)).toBe(true));

  it.each(['env', 'environment.ts', '.env-local', 'README.md', '.environment', '.envrc.bak', ''])(
    'treats %s as ordinary',
    (name) => expect(isSecretFileName(name)).toBe(false)
  );
});

describe('isSecretFilePath', () => {
  it('reads the base name of POSIX and Windows paths', () => {
    expect(isSecretFilePath('/repo/app/.env.local')).toBe(true);
    expect(isSecretFilePath('C:\\repo\\.env')).toBe(true);
    expect(isSecretFilePath('/repo/.env.local/notes.txt')).toBe(false);
    expect(isSecretFilePath('/repo/src/index.ts')).toBe(false);
  });

  it('reads the encoded last segment of a resource URI', () => {
    expect(isSecretFilePath('emdash-file://v1/local/x/repo/.env.my%20keys')).toBe(true);
    expect(isSecretFilePath('emdash-file://v1/local/x/repo/%2Eenv')).toBe(true);
    expect(isSecretFilePath('emdash-file://v1/local/x/repo/notes%25.txt')).toBe(false);
  });
});
