import { describe, expect, it } from 'vitest';
import { plugin, provider } from './index';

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
