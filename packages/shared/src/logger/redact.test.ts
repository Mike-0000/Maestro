import { describe, expect, it } from 'vitest';
import { redactAll, redactPii, redactSecrets } from './redact';

describe('redactSecrets', () => {
  it('redacts authorization headers', () => {
    expect(redactSecrets('authorization: Bearer abc123')).toContain('[REDACTED]');
  });

  it('redacts bare Chorus browser-control tokens', () => {
    const token = 'chorus_bt_0123456789abcdef0123456789abcdef';
    const redacted = redactSecrets(`url http://127.0.0.1:4000/mcp with ${token}`);
    expect(redacted).not.toContain(token);
    expect(redacted).toContain('[REDACTED_CHORUS_TOKEN]');
  });

  it('redacts bare Maestro conductor-request tokens', () => {
    const token = 'maestro_at_0123456789abcdef0123456789abcdef';
    const redacted = redactSecrets(`url http://127.0.0.1:4000/mcp with ${token}`);
    expect(redacted).not.toContain(token);
    expect(redacted).toContain('[REDACTED_MAESTRO_TOKEN]');
  });

  it('redacts api_key= assignment', () => {
    expect(redactSecrets('api_key=super-secret-key')).toContain('[REDACTED]');
  });

  it('redacts token field', () => {
    expect(redactSecrets('token: ghp_123456')).toContain('[REDACTED]');
  });

  it('redacts GitHub tokens', () => {
    expect(redactSecrets('ghp_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')).toContain(
      '[REDACTED_GITHUB_TOKEN]'
    );
  });

  it('redacts OpenAI keys', () => {
    expect(redactSecrets('sk-abcdefghijklmnopqrstuvwxyz123456')).toContain('[REDACTED_OPENAI_KEY]');
  });

  it('redacts PEM blocks', () => {
    const pem = '-----BEGIN RSA PRIVATE KEY-----\nMIIEpA\n-----END RSA PRIVATE KEY-----';
    expect(redactSecrets(pem)).toBe('[REDACTED_PEM_BLOCK]');
  });
});

describe('redactPii', () => {
  it('redacts email addresses', () => {
    expect(redactPii('person@example.com')).toContain('[REDACTED_EMAIL]');
  });

  it('redacts /Users/ paths', () => {
    expect(redactPii('/Users/alice/projects')).toContain('[REDACTED_USER]');
  });

  it('redacts /home/ paths', () => {
    expect(redactPii('/home/bob/work')).toContain('[REDACTED_USER]');
  });

  it('redacts IPv4 addresses', () => {
    expect(redactPii('192.168.1.25')).toContain('[REDACTED_IP]');
  });

  it.each([
    '2001:db8::1',
    '::1',
    'fe80::1ff:fe23:4567:890a',
    '2001:0db8:85a3:0000:0000:8a2e:0370:7334',
    '::ffff:192.168.1.25',
  ])('redacts IPv6 address %s', (address) => {
    expect(redactPii(`connect ${address} failed`)).toBe('connect [REDACTED_IP] failed');
  });

  it.each([
    '02:27:00',
    '12-14 02:27:00 to 02:27:18',
    '10:17:34.546Z',
    '12:45',
    'std::fs::read',
    'Foo::bar()',
    'a::b',
    'a lone :: in prose',
  ])('leaves %s unchanged', (text) => {
    expect(redactPii(text)).toBe(text);
  });

  it('still redacts MAC addresses', () => {
    expect(redactPii('mac 00:1A:2B:3C:4D:5E')).toBe('mac [REDACTED_MAC]');
  });

  it('redacts credentials in DSNs', () => {
    expect(redactPii('postgres://user:pass@host/db')).toContain('[REDACTED_CREDENTIALS]');
  });
});

describe('redactAll', () => {
  it('applies both secret and PII redaction', () => {
    const input = 'token: abc\nemail person@example.com';
    const result = redactAll(input);
    expect(result).toContain('[REDACTED]');
    expect(result).toContain('[REDACTED_EMAIL]');
  });
});
