import { asAgentProviderId, type AgentProviderId } from '@emdash/plugins/agents/types';
import { describe, expect, it } from 'vitest';
import type { InitialConversationState } from '@core/features/tasks/contributions/browser/task-config/initial-conversation-section';
import { buildInitialConversation } from './build-create-task-params';

const agent = asAgentProviderId;

function makeInitialConversationState(
  provider: AgentProviderId,
  autoApprove: boolean,
  overrides: Partial<InitialConversationState> = {}
): InitialConversationState {
  return {
    provider,
    setProvider: () => {},
    prompt: 'Check this',
    setPrompt: () => {},
    issueContext: null,
    setIssueContext: () => {},
    autoApprove,
    setAutoApprove: () => {},
    issueContextEditorOpen: false,
    setIssueContextEditorOpen: () => {},
    model: null,
    setModel: () => {},
    useChatUi: false,
    setUseChatUi: () => {},
    initialPromptSupported: true,
    issueMentionContexts: {},
    setIssueMentionContext: () => {},
    ...overrides,
  };
}

describe('buildInitialConversation', () => {
  it('uses the draft auto-approve value for supported providers', () => {
    expect(buildInitialConversation(makeInitialConversationState(agent('claude'), true))).toEqual(
      expect.objectContaining({ provider: 'claude', autoApprove: true })
    );
  });

  it('records the Claude account picked in the form, and nothing when none was offered', () => {
    const state = makeInitialConversationState(agent('claude'), false);

    expect(buildInitialConversation(state, 'work')).toEqual(
      expect.objectContaining({ provider: 'claude', claudeAccountId: 'work' })
    );
    expect(buildInitialConversation(state)).not.toHaveProperty('claudeAccountId');
  });

  it('records the ChatGPT account only for a Codex conversation', () => {
    const codex = makeInitialConversationState(agent('codex'), false);
    const claude = makeInitialConversationState(agent('claude'), false);

    expect(buildInitialConversation(codex, undefined, 'work')).toEqual(
      expect.objectContaining({ provider: 'codex', codexAccountId: 'work' })
    );
    expect(buildInitialConversation(codex, undefined, 'work')).not.toHaveProperty(
      'claudeAccountId'
    );
    expect(buildInitialConversation(codex)).not.toHaveProperty('codexAccountId');
    expect(buildInitialConversation(claude, 'work', 'other')).not.toHaveProperty('codexAccountId');
  });

  it('records the preferred ChatGPT account only for an Oh My Pi conversation', () => {
    const omp = makeInitialConversationState(agent('oh-my-pi'), false);
    const codex = makeInitialConversationState(agent('codex'), false);

    expect(buildInitialConversation(omp, undefined, undefined, 'team')).toEqual(
      expect.objectContaining({ provider: 'oh-my-pi', ompAccountId: 'team' })
    );
    expect(buildInitialConversation(omp, undefined, 'work', 'team')).not.toHaveProperty(
      'codexAccountId'
    );
    expect(buildInitialConversation(omp)).not.toHaveProperty('ompAccountId');
    expect(buildInitialConversation(codex, undefined, 'work', 'team')).not.toHaveProperty(
      'ompAccountId'
    );
  });

  it('preserves a capability-gated false auto-approve value', () => {
    expect(buildInitialConversation(makeInitialConversationState(agent('jules'), false))).toEqual(
      expect.objectContaining({ provider: 'jules', autoApprove: false })
    );
  });

  it('builds an ACP initial queue from prompt and stashed mention contexts', () => {
    const conversation = buildInitialConversation(
      makeInitialConversationState(agent('claude'), false, {
        useChatUi: true,
        prompt: 'Check (issue:github:123)',
        issueContext: 'Pinned issue context',
        issueMentionContexts: {
          'issue:github:123': 'Mention issue context',
        },
      })
    );

    expect(conversation?.type).toBe('acp');
    expect(conversation?.initialPrompt).toBeUndefined();
    expect(conversation?.initialQueue).toEqual([
      {
        text: 'Check (issue:github:123)',
        hiddenContext: 'Pinned issue context\n\nMention issue context',
      },
    ]);
  });

  it('omits PTY initial prompt when the selected agent cannot receive one', () => {
    const conversation = buildInitialConversation(
      makeInitialConversationState(agent('jules'), false, {
        initialPromptSupported: false,
      })
    );

    expect(conversation?.type).toBe('pty');
    expect(conversation?.initialPrompt).toBeUndefined();
  });
});
