import type * as ExecApi from '@emdash/core/services/exec/api';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const exec = vi.fn();
const created: Array<{ file: string; env: Record<string, string> }> = [];

vi.mock('@emdash/core/services/exec/api', async (importOriginal) => {
  const actual = await importOriginal<typeof ExecApi>();
  return {
    ...actual,
    createBoundExec: (options: { file: string; env: Record<string, string> }) => {
      created.push(options);
      return { exec };
    },
  };
});

const { createOmpCliRunner, OMP_CLI_COMMANDS } = await import('./omp-cli');
const { ExecError } = await import('@emdash/core/services/exec/api');

function runner(cli: string | null = '/bin/omp') {
  return createOmpCliRunner({
    resolveCli: async () => cli,
    processEnv: { PATH: '/bin', PI_CONFIG_FILES: '/user/one.yml', SECRET_THING: 'x' },
    providerEnv: async () => ({ PI_CODING_AGENT_DIR: '/agent' }),
    homeDir: '/home/someone',
    platform: 'linux',
  });
}

beforeEach(() => {
  exec.mockReset();
  created.length = 0;
});

describe('createOmpCliRunner', () => {
  it('runs only the fixed commands, with their arguments and time limits', async () => {
    exec.mockResolvedValue({ stdout: 'out', stderr: '' });
    const cli = runner();
    for (const [command, spec] of Object.entries(OMP_CLI_COMMANDS)) {
      await cli.run(command as keyof typeof OMP_CLI_COMMANDS);
      expect(exec).toHaveBeenLastCalledWith([...spec.args], {
        timeoutMs: spec.timeoutMs,
        windowsHide: true,
        killSignal: 'SIGKILL',
      });
    }
    expect(Object.values(OMP_CLI_COMMANDS).map((spec) => spec.args.join(' '))).toEqual([
      'usage --json -p openai-codex',
      'usage invalidate -p openai-codex',
      '--version',
      'dry-balance --count 1 --json',
      'config get auth.accountPolicies --json',
    ]);
  });

  it('never runs another subcommand', async () => {
    const cli = runner();
    for (const command of ['login', 'token', 'auth', 'toString', '__proto__']) {
      await expect(cli.run(command as never)).rejects.toThrow('Not an Oh My Pi command');
    }
    expect(exec).not.toHaveBeenCalled();
  });

  it('builds the environment from the allowlist and the provider settings', async () => {
    exec.mockResolvedValue({ stdout: '', stderr: '' });
    await runner().run('usage');
    const env = created[0]!.env;
    expect(env.PI_CODING_AGENT_DIR).toBe('/agent');
    expect(env.SECRET_THING).toBeUndefined();
    expect(env.PI_CONFIG_FILES).toBeUndefined();
  });

  it('adds an overlay after the inherited configuration files', async () => {
    exec.mockResolvedValue({ stdout: '', stderr: '' });
    await runner().run('dry-balance', { overlayPath: '/root/overlays/x.check.yml' });
    expect(created[0]!.env.PI_CONFIG_FILES).toBe('/user/one.yml:/root/overlays/x.check.yml');
  });

  it('returns a non-zero exit as an answer and rejects a timeout or a missing CLI', async () => {
    exec.mockRejectedValueOnce(new ExecError('/bin/omp', [], 1, 'o', 'ConfigurationError: bad'));
    expect(await runner().run('dry-balance')).toEqual({
      exitCode: 1,
      stdout: 'o',
      stderr: 'ConfigurationError: bad',
    });
    exec.mockRejectedValueOnce(new ExecError('/bin/omp', [], null, '', 'Timed out'));
    await expect(runner().run('usage')).rejects.toThrow('could not be run');
    await expect(runner(null).run('usage')).rejects.toThrow('not installed');
  });
});
