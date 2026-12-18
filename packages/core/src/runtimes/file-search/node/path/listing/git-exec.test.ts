import { describe, expect, it } from 'vitest';
import type { BoundExec } from '#services/exec/api';
import { createListingGitExec, LISTING_GIT_CONFIG_ARGS, withListingGitConfig } from './git-exec';

function recordingExec(calls: { cwd: string; args: string[] }[], cwd = '/repo'): BoundExec {
  const record = async (args: string[]) => {
    calls.push({ cwd, args });
  };
  return {
    file: 'git',
    cwd,
    exec: async (args) => {
      await record(args);
      return { stdout: '', stderr: '' };
    },
    execStreaming: async (args) => record(args),
    execBuffer: async (args) => {
      await record(args);
      return { stdout: Buffer.alloc(0), stderr: '' };
    },
    spawn: () => {
      throw new Error('not used');
    },
    withCwd: (next) => recordingExec(calls, next),
  } as BoundExec;
}

describe('listing git exec', () => {
  it('disables fsmonitor hooks on every invocation, including withCwd copies', async () => {
    const calls: { cwd: string; args: string[] }[] = [];
    const git = withListingGitConfig(recordingExec(calls));

    await git.exec(['rev-parse', '--show-toplevel']);
    await git.execStreaming(['ls-files', '-z'], () => true);
    await git.withCwd('/repo/nested').exec(['check-ignore', '--stdin']);

    expect(calls).toEqual([
      { cwd: '/repo', args: ['-c', 'core.fsmonitor=false', 'rev-parse', '--show-toplevel'] },
      { cwd: '/repo', args: ['-c', 'core.fsmonitor=false', 'ls-files', '-z'] },
      {
        cwd: '/repo/nested',
        args: ['-c', 'core.fsmonitor=false', 'check-ignore', '--stdin'],
      },
    ]);
    expect(LISTING_GIT_CONFIG_ARGS).toEqual(['-c', 'core.fsmonitor=false']);
  });

  it('reaches real git as a command-line config override', async () => {
    const git = createListingGitExec({ cwd: process.cwd(), env: async () => process.env });
    const { stdout } = await git.exec(['config', '--get', 'core.fsmonitor']);
    expect(stdout.trim()).toBe('false');
  });
});
