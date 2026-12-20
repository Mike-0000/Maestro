import { describe, expect, it } from 'vitest';
import { atPermissionPrompt, listNames, type WindowAgent } from './window-targets';

function agent(id: string, overrides: Partial<WindowAgent> = {}): WindowAgent {
  return {
    conversationId: id,
    type: 'pty',
    status: 'working',
    notificationType: null,
    sessionActive: true,
    ...overrides,
  };
}

describe('atPermissionPrompt', () => {
  it('flags terminal agents sitting on a permission prompt', () => {
    const waiting = { status: 'awaiting-input', notificationType: 'permission_prompt' } as const;
    expect(atPermissionPrompt(agent('a', waiting))).toBe(true);
    expect(atPermissionPrompt(agent('a', { ...waiting, type: 'acp' }))).toBe(false);
    expect(atPermissionPrompt(agent('a', { status: 'awaiting-input' }))).toBe(false);
  });
});

describe('listNames', () => {
  it('reads naturally', () => {
    expect(listNames(['Atlas'])).toBe('Atlas');
    expect(listNames(['Atlas', 'Bravo'])).toBe('Atlas and Bravo');
    expect(listNames(['Atlas', 'Bravo', 'Cedar'])).toBe('Atlas, Bravo, and Cedar');
    expect(listNames(['Atlas', 'Bravo', 'Cedar', 'Delta'])).toBe('Atlas, Bravo, and 2 more');
  });
});
