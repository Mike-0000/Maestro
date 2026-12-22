import { describe, expect, it } from 'vitest';
import { OMP_SYSTEM_PROMPT_APPEND, plugin, provider } from './index';

const launch = {
  configPath: 'C:\\Users\\dev\\AppData\\Roaming\\chorus\\agent-mcp\\conv_1\\mcp.json',
  servers: [
    {
      name: 'maestro',
      url: 'http://127.0.0.1:4100/mcp',
      tokenEnvVar: 'MAESTRO_CONDUCTOR_MCP_TOKEN',
    },
  ],
};

describe('oh-my-pi hooks', () => {
  it('reports turn starts from its extension, so status does not follow typed Enter', () => {
    expect(plugin.capabilities.hooks).toMatchObject({
      kind: 'plugin',
      supportedEvents: ['session', 'start', 'stop'],
    });
  });
});

describe('oh-my-pi session MCP', () => {
  it('declares MCP support so session servers reach the CLI', () => {
    expect(plugin.capabilities.mcp).toEqual({
      kind: 'supported',
      scope: 'global',
      supportedTransports: ['stdio', 'http'],
    });
  });

  it('loads the session directory as an extension package, in one argument', () => {
    expect(provider.behavior.mcp!.sessionArgs!(launch)).toEqual([
      '--extension=C:\\Users\\dev\\AppData\\Roaming\\chorus\\agent-mcp\\conv_1',
    ]);
    expect(
      provider.behavior.mcp!.sessionArgs!({ ...launch, configPath: '/data/agent-mcp/c1/mcp.json' })
    ).toEqual(['--extension=/data/agent-mcp/c1']);
  });

  it('never puts a token in argv', () => {
    const args = provider.behavior.mcp!.sessionArgs!(launch).join(' ');
    expect(args).not.toMatch(/Bearer|maestro_at_|MAESTRO_CONDUCTOR_MCP_TOKEN/);
  });

  it('keeps the prompt as the last positional argument after the extension flag', () => {
    const extraArgs = provider.behavior.mcp!.sessionArgs!(launch);
    const command = provider.behavior.prompt!.buildCommand({
      cli: 'omp',
      autoApprove: false,
      initialPrompt: 'fix the login page',
      sessionId: 'emdash-session-id',
      providerSessionId: undefined,
      isResuming: false,
      model: '',
      extraArgs,
    });
    expect(command.args.at(-1)).toBe('fix the login page');
    expect(command.args.slice(0, -1)).toEqual(expect.arrayContaining(extraArgs));
  });
});

describe('oh-my-pi Maestro guidance', () => {
  const base = {
    cli: 'omp',
    autoApprove: false,
    sessionId: 'emdash-session-id',
    providerSessionId: undefined,
    model: '',
  };
  const guidance = `--append-system-prompt=${OMP_SYSTEM_PROMPT_APPEND}`;

  it('is one line of plain text that survives a Windows command line', () => {
    expect(OMP_SYSTEM_PROMPT_APPEND).not.toMatch(/[\r\n"%^&|<>!@]/);
    expect(OMP_SYSTEM_PROMPT_APPEND).toMatch(/conductor_request/);
    expect(OMP_SYSTEM_PROMPT_APPEND).toMatch(/If you get stuck/);
    expect(OMP_SYSTEM_PROMPT_APPEND).toMatch(/agent:\/\/peers/);
    expect(OMP_SYSTEM_PROMPT_APPEND).toMatch(/open_file/);
    expect(OMP_SYSTEM_PROMPT_APPEND).toMatch(/show_markdown/);
    expect(OMP_SYSTEM_PROMPT_APPEND).toMatch(/chorus-browser/);
  });

  it('appends the guidance as one argument, with the prompt still last', () => {
    const command = provider.behavior.prompt!.buildCommand({
      ...base,
      initialPrompt: 'fix the login page',
      isResuming: false,
      extraArgs: ['--extension=C:\\x'],
    });
    expect(command.args).toEqual([guidance, '--extension=C:\\x', 'fix the login page']);
  });

  it('keeps the guidance on resume', () => {
    const command = provider.behavior.prompt!.buildCommand({
      ...base,
      providerSessionId: 'omp-1',
      isResuming: true,
    });
    expect(command.args).toEqual(['--session', 'omp-1', guidance]);
  });

  it("leaves the developer's own system prompt alone", () => {
    for (const own of [
      '--append-system-prompt=mine',
      '--system-prompt',
      '--system-prompt-template=x.md',
    ]) {
      const command = provider.behavior.prompt!.buildCommand({
        ...base,
        isResuming: false,
        extraArgs: [own],
      });
      expect(command.args).toEqual([own]);
    }
  });
});
