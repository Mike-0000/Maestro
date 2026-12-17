import { describe, expect, it } from 'vitest';
import { CLAUDE_SYSTEM_PROMPT_APPEND } from './delegation';
import { plugin, provider } from './index';

describe('claude provider delegation policy', () => {
  const context = {
    cli: 'claude',
    autoApprove: false,
    sessionId: '6f1c2f0e-7d1b-4c43-9a55-2d4b0e1f3a10',
    providerSessionId: undefined,
    model: '',
  };
  const policyArgs = ['--append-system-prompt', CLAUDE_SYSTEM_PROMPT_APPEND];

  it('is one line, so a Windows command line carries it whole', () => {
    expect(CLAUDE_SYSTEM_PROMPT_APPEND).not.toMatch(/[\r\n"]/);
  });

  it('covers sub-agents and being stuck, and sends no work to separate agents', () => {
    expect(CLAUDE_SYSTEM_PROMPT_APPEND).toMatch(/sub-agents/);
    expect(CLAUDE_SYSTEM_PROMPT_APPEND).toMatch(/vibe skill/);
    expect(CLAUDE_SYSTEM_PROMPT_APPEND).toMatch(/If you get stuck/);
    expect(CLAUDE_SYSTEM_PROMPT_APPEND).toMatch(/spawn_agent only when the developer asks/);
    expect(CLAUDE_SYSTEM_PROMPT_APPEND).not.toMatch(/codex|computer use/i);
  });

  it('tells a new chat to fast-forward its branch, guarding local work', () => {
    const { args } = provider.behavior.prompt!.buildCommand({
      ...context,
      isResuming: false,
      initialPrompt: 'refactor the parser',
    });
    const appended = args[args.indexOf('--append-system-prompt') + 1];
    expect(appended).toMatch(/new conversation.*fast-forwarding it.*merge the base in/);
    expect(appended).toMatch(/uncommitted changes, in which case do not discard or overwrite/);
    // Local commits survive a merge, so they must not stop it.
    expect(appended).not.toMatch(/local commits/);
    expect(JSON.stringify(provider.behavior.acp!.sessionMeta!())).toMatch(/fast-forwarding it/);
  });

  it('is appended to the system prompt ahead of the prompt on a fresh session', () => {
    const { args } = provider.behavior.prompt!.buildCommand({
      ...context,
      isResuming: false,
      initialPrompt: 'refactor the parser',
    });
    expect(args.slice(-3)).toEqual([...policyArgs, 'refactor the parser']);
  });

  it('is sent again on resume, since Claude does not persist it', () => {
    const { args } = provider.behavior.prompt!.buildCommand({ ...context, isResuming: true });
    expect(args).toEqual(['--resume', context.sessionId, ...policyArgs]);
  });

  it.each([['--append-system-prompt', 'mine'], ['--system-prompt-file=/tmp/prompt.md']])(
    "leaves the user's own system prompt alone (%s)",
    (...extraArgs) => {
      const { args } = provider.behavior.prompt!.buildCommand({
        ...context,
        isResuming: false,
        extraArgs,
      });
      expect(args).not.toContain(CLAUDE_SYSTEM_PROMPT_APPEND);
      expect(args.slice(-extraArgs.length)).toEqual(extraArgs);
    }
  );

  it('reaches ACP sessions through the adapter system prompt', () => {
    expect(provider.behavior.acp!.sessionMeta!()).toEqual({
      systemPrompt: { append: CLAUDE_SYSTEM_PROMPT_APPEND },
    });
  });
});

describe('claude provider session MCP', () => {
  const launch = {
    configPath: '/home/me/.config/Chorus/chorus/agent-mcp/c1.json',
    servers: [
      {
        name: 'chorus-browser',
        url: 'http://127.0.0.1:4100/mcp',
        tokenEnvVar: 'CHORUS_BROWSER_MCP_TOKEN',
      },
    ],
  };

  it('points --mcp-config at the session file in one argument', () => {
    expect(provider.behavior.mcp!.sessionArgs!(launch)).toEqual([
      `--mcp-config=${launch.configPath}`,
    ]);
  });

  it('keeps the prompt as its own positional argument after the flag', () => {
    const extraArgs = provider.behavior.mcp!.sessionArgs!(launch);
    const command = provider.behavior.prompt!.buildCommand({
      cli: 'claude',
      autoApprove: false,
      initialPrompt: 'check the app',
      sessionId: '6f1c2f0e-7d1b-4c43-9a55-2d4b0e1f3a10',
      providerSessionId: undefined,
      isResuming: false,
      model: '',
      extraArgs,
    });
    const flagIndex = command.args.indexOf(`--mcp-config=${launch.configPath}`);
    expect(flagIndex).toBeGreaterThanOrEqual(0);
    expect(command.args.at(-1)).toBe('check the app');
    expect(flagIndex).toBeLessThan(command.args.length - 1);
  });
});

describe('claude provider effort', () => {
  const context = {
    cli: 'claude',
    autoApprove: true,
    sessionId: '6f1c2f0e-7d1b-4c43-9a55-2d4b0e1f3a10',
    providerSessionId: undefined,
    isResuming: false,
    model: 'claude-opus-5',
    initialPrompt: 'run the nightly review',
  };

  it('offers the claude --effort levels in ascending order', () => {
    expect(plugin.capabilities.effort).toEqual({
      kind: 'selectable',
      effortOptions: {
        low: { label: 'Low', level: 1 },
        medium: { label: 'Medium', level: 2 },
        high: { label: 'High', level: 3 },
        xhigh: { label: 'Extra high', level: 4 },
        max: { label: 'Max', level: 5 },
      },
    });
  });

  it('passes the effort after the model, keeping the prompt as the last positional argument', () => {
    const { command, args } = provider.behavior.prompt!.buildCommand({
      ...context,
      effort: 'max',
    });
    expect(command).toBe('claude');
    const effortIndex = args.indexOf('--effort');
    expect(args.slice(effortIndex - 2, effortIndex + 2)).toEqual([
      '--model',
      'claude-opus-5',
      '--effort',
      'max',
    ]);
    expect(args.at(-1)).toBe('run the nightly review');
  });

  it('builds the same command as before when no effort is set', () => {
    const { args } = provider.behavior.prompt!.buildCommand(context);
    expect(args).not.toContain('--effort');
    expect(args).toEqual([
      '--session-id',
      context.sessionId,
      '--dangerously-skip-permissions',
      '--model',
      'claude-opus-5',
      '--append-system-prompt',
      CLAUDE_SYSTEM_PROMPT_APPEND,
      'run the nightly review',
    ]);
  });
});
