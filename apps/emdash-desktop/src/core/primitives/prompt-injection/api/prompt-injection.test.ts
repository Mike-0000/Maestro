import { describe, expect, it } from 'vitest';
import { buildPromptInjectionPayload } from './prompt-injection';

describe('buildPromptInjectionPayload', () => {
  it('pastes Oh My Pi line breaks as carriage returns, never as LF', () => {
    const payload = buildPromptInjectionPayload({
      providerId: 'oh-my-pi',
      text: 'line one\nline two\r\n\r\nline three',
      forceBracketedPaste: true,
    });

    expect(payload).toBe('\x1b[200~line one\rline two\r\rline three\x1b[201~');
    expect(payload).not.toContain('\n');
  });

  it('brackets multi-line Oh My Pi text without being forced', () => {
    expect(buildPromptInjectionPayload({ providerId: 'oh-my-pi', text: 'a\nb' })).toBe(
      '\x1b[200~a\rb\x1b[201~'
    );
  });

  it('leaves other providers and single-line Oh My Pi text unchanged', () => {
    expect(
      buildPromptInjectionPayload({ providerId: 'codex', text: 'a\nb', forceBracketedPaste: true })
    ).toBe('\x1b[200~a\nb\x1b[201~');
    expect(buildPromptInjectionPayload({ providerId: 'claude', text: 'a\nb' })).toBe('a\nb');
    expect(buildPromptInjectionPayload({ providerId: 'oh-my-pi', text: '  one line  ' })).toBe(
      'one line'
    );
  });
});
