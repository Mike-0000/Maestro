import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { defaultOmpAccountLabel, isOmpAccountId, ompAccountId } from './omp-identity';

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

describe('ompAccountId', () => {
  it('hashes provider, account id, email, org id and project id joined by NUL', () => {
    const id = ompAccountId({
      provider: 'openai-codex',
      accountId: 'acct-1',
      email: 'someone@example.com',
      orgId: 'org-1',
    });
    expect(id).toBe(sha256('openai-codex\0acct-1\0someone@example.com\0org-1\0'));
    expect(isOmpAccountId(id)).toBe(true);
  });

  it('leaves absent parts empty and defaults the provider to openai-codex', () => {
    expect(ompAccountId({ accountId: 'acct-1', email: 'someone@example.com' })).toBe(
      sha256('openai-codex\0acct-1\0someone@example.com\0\0')
    );
  });

  it('includes the project id', () => {
    expect(ompAccountId({ provider: 'p', projectId: 'proj' })).toBe(sha256('p\0\0\0\0proj'));
  });
});

describe('defaultOmpAccountLabel', () => {
  it('uses the email local part and the plan', () => {
    expect(defaultOmpAccountLabel('someone@example.com', 'team')).toBe('someone (Team)');
    expect(defaultOmpAccountLabel('someone@example.com', 'self_serve_business_prolite')).toBe(
      'someone (Self Serve Business Prolite)'
    );
    expect(defaultOmpAccountLabel('someone@example.com', undefined)).toBe('someone');
    expect(defaultOmpAccountLabel(undefined, 'plus')).toBe('ChatGPT account (Plus)');
  });
});
