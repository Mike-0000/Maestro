import { hostRef, LOCAL_HOST_REF } from '@emdash/core/primitives/host/api';
import { err, ok } from '@emdash/shared';
import { deferred } from '@emdash/shared/testing';
import { createLiveJobReplicaCache, LiveJobCancelledError } from '@emdash/wire/live';
import { encodeTopic, type LiveSource } from '@emdash/wire/rpc';
import { createTestWire } from '@emdash/wire/testing';
import { describe, expect, it, vi } from 'vitest';
import { agentsContract } from '../api';
import { createAgentsWireController } from './wire-controller';

const legacyOperations = vi.hoisted(() => ({
  list: vi.fn(async () => []),
}));

const remoteHost = hostRef('remote', 'ssh-1');

describe('createAgentsWireController', () => {
  it('carries override validation results and errors across Wire on the selected host', async () => {
    const resolved = {
      id: 'claude',
      command: 'wrapper',
      path: '/remote/wrapper',
      realpath: '/remote/wrapper',
      source: { kind: 'cli' as const, command: 'wrapper' },
    };
    const resolveInstallation = vi.fn(async () => ok(resolved));
    const failure = { type: 'invalid-selection' as const, id: 'claude', message: 'Not executable' };
    const setUsedInstallation = vi.fn(async () => err(failure));
    const hostDependencies = {};
    const controller = createAgentsWireController({
      operations: { resolveInstallation, setUsedInstallation } as never,
      runtimes: { client: async () => ok({ hostDependencies }) } as never,
    });
    const wire = createTestWire(agentsContract, controller);
    try {
      expect(
        await wire.client.resolveInstallation({
          host: remoteHost,
          id: 'claude',
          selection: { kind: 'cli', command: 'wrapper' },
        })
      ).toEqual(ok(resolved));
      expect(resolveInstallation).toHaveBeenCalledWith(
        'claude',
        { kind: 'cli', command: 'wrapper' },
        'ssh-1',
        hostDependencies
      );
      expect(
        await wire.client.setUsedInstallation({
          host: remoteHost,
          id: 'claude',
          selection: { kind: 'cli', command: 'wrapper' },
        })
      ).toEqual(err(failure));
    } finally {
      await wire.dispose();
    }
  });
  it('maps a remote HostRef to the existing SSH connection identity', async () => {
    const hostDependencies = {};
    const client = vi.fn(async () => ok({ hostDependencies }));
    const controller = createAgentsWireController({
      operations: legacyOperations as never,
      runtimes: { client } as never,
    });

    await expect(controller.call('list', { host: remoteHost })).resolves.toEqual(ok([]));

    expect(client).toHaveBeenCalledWith(remoteHost);
    expect(legacyOperations.list).toHaveBeenCalledWith('ssh-1', hostDependencies);
  });

  it('serves static agent metadata without resolving a host runtime', async () => {
    const metadata = [{ id: 'claude', name: 'Claude Code' }];
    const listMetadata = vi.fn(async () => metadata);
    const client = vi.fn(async () => ok({}));
    const controller = createAgentsWireController({
      operations: { listMetadata } as never,
      runtimes: { client } as never,
    });

    await expect(controller.call('listMetadata', undefined)).resolves.toEqual(metadata);

    expect(listMetadata).toHaveBeenCalledOnce();
    expect(client).not.toHaveBeenCalled();
  });

  it('routes login procedures by HostRef', async () => {
    const refreshAuthStatus = vi.fn(async () => ok({ kind: 'unknown' as const }));
    const startLogin = vi.fn(async () => ok(undefined));
    const client = vi.fn(async () => ok({ agentConfig: { refreshAuthStatus, startLogin } }));
    const controller = createAgentsWireController({
      operations: legacyOperations as never,
      runtimes: { client } as never,
    });

    await expect(
      controller.call('refreshAuthStatus', { host: remoteHost, providerId: 'claude' })
    ).resolves.toEqual(ok({ kind: 'unknown' }));
    await expect(
      controller.call('startLogin', {
        host: remoteHost,
        providerId: 'claude',
        methodId: 'browser',
        cols: 137,
        rows: 41,
      })
    ).resolves.toEqual(ok(undefined));

    expect(client).toHaveBeenNthCalledWith(1, remoteHost);
    expect(client).toHaveBeenNthCalledWith(2, remoteHost);
    expect(refreshAuthStatus).toHaveBeenCalledWith({ providerId: 'claude' }, {});
    expect(startLogin).toHaveBeenCalledWith(
      { providerId: 'claude', methodId: 'browser', cols: 137, rows: 41 },
      {}
    );
  });

  describe('signing in to an extra Claude account', () => {
    const accountLogin = {
      env: { CLAUDE_CONFIG_DIR: '/data/claude-accounts/account-1' },
      unsetEnv: ['ANTHROPIC_API_KEY'],
    };
    const setup = (resolve: (accountId: string) => Promise<typeof accountLogin | null>) => {
      const startLogin = vi.fn(async () => ok(undefined));
      const resolveClaudeAccountLogin = vi.fn(resolve);
      const controller = createAgentsWireController({
        operations: legacyOperations as never,
        runtimes: { client: async () => ok({ agentConfig: { startLogin } }) } as never,
        resolveClaudeAccountLogin,
      });
      return { controller, startLogin, resolveClaudeAccountLogin };
    };
    const login = { host: LOCAL_HOST_REF, providerId: 'claude', methodId: 'claude-login' };

    it('starts the login with the environment main resolved for the account', async () => {
      const { controller, startLogin, resolveClaudeAccountLogin } = setup(async () => accountLogin);

      await expect(
        controller.call('startLogin', { ...login, claudeAccountId: 'account-1' })
      ).resolves.toEqual(ok(undefined));

      expect(resolveClaudeAccountLogin).toHaveBeenCalledWith('account-1');
      expect(startLogin).toHaveBeenCalledWith(
        { providerId: 'claude', methodId: 'claude-login', ...accountLogin },
        {}
      );
    });

    it('is the ordinary login for the primary account', async () => {
      const { controller, startLogin } = setup(async () => null);

      await controller.call('startLogin', { ...login, claudeAccountId: 'primary' });

      expect(startLogin).toHaveBeenCalledWith(
        { providerId: 'claude', methodId: 'claude-login' },
        {}
      );
    });

    it("is the ordinary login for 'primary' on another host or provider too", async () => {
      const { controller, startLogin, resolveClaudeAccountLogin } = setup(async () => accountLogin);

      for (const input of [
        { ...login, host: remoteHost, claudeAccountId: 'primary' },
        { ...login, providerId: 'codex', methodId: 'login', claudeAccountId: 'primary' },
      ]) {
        await expect(controller.call('startLogin', input)).resolves.toEqual(ok(undefined));
      }

      expect(resolveClaudeAccountLogin).not.toHaveBeenCalled();
      expect(startLogin).toHaveBeenNthCalledWith(
        1,
        { providerId: 'claude', methodId: 'claude-login' },
        {}
      );
      expect(startLogin).toHaveBeenNthCalledWith(2, { providerId: 'codex', methodId: 'login' }, {});
    });

    it('does not let the renderer pass variables of its own', async () => {
      const { controller, startLogin } = setup(async () => null);

      await controller.call('startLogin', {
        ...login,
        env: { CLAUDE_CONFIG_DIR: '/somewhere/else' },
        unsetEnv: ['PATH'],
      } as never);

      expect(startLogin).toHaveBeenCalledWith(
        { providerId: 'claude', methodId: 'claude-login' },
        {}
      );
    });

    it('refuses an account that is gone, another provider, or another host', async () => {
      const gone = setup(async () => {
        throw new Error('That Claude account no longer exists');
      });
      await expect(
        gone.controller.call('startLogin', { ...login, claudeAccountId: 'removed' })
      ).resolves.toEqual(
        err({ type: 'invalid-state', message: 'That Claude account no longer exists' })
      );

      const other = setup(async () => accountLogin);
      for (const input of [
        { ...login, providerId: 'codex', claudeAccountId: 'account-1' },
        { ...login, host: remoteHost, claudeAccountId: 'account-1' },
      ]) {
        await expect(other.controller.call('startLogin', input)).resolves.toMatchObject({
          success: false,
          error: { type: 'invalid-state' },
        });
      }
      expect(other.resolveClaudeAccountLogin).not.toHaveBeenCalled();
      expect(gone.startLogin).not.toHaveBeenCalled();
      expect(other.startLogin).not.toHaveBeenCalled();
    });
  });

  describe('signing in to an extra ChatGPT (Codex) account', () => {
    const accountLogin = {
      env: { CODEX_HOME: '/data/codex-accounts/codex-1', CODEX_SQLITE_HOME: '/home/user/.codex' },
      unsetEnv: ['OPENAI_API_KEY', 'CODEX_API_KEY', 'CODEX_ACCESS_TOKEN'],
    };
    const setup = () => {
      const startLogin = vi.fn(async () => ok(undefined));
      const resolveCodexAccountLogin = vi.fn(async (_accountId: string) => accountLogin);
      const resolveClaudeAccountLogin = vi.fn(async (_accountId: string) => null);
      const controller = createAgentsWireController({
        operations: legacyOperations as never,
        runtimes: { client: async () => ok({ agentConfig: { startLogin } }) } as never,
        resolveClaudeAccountLogin,
        resolveCodexAccountLogin,
      });
      return { controller, startLogin, resolveCodexAccountLogin, resolveClaudeAccountLogin };
    };
    const login = { host: LOCAL_HOST_REF, providerId: 'codex', methodId: 'login' };

    it('starts the login with the environment main resolved for the account', async () => {
      const { controller, startLogin, resolveCodexAccountLogin, resolveClaudeAccountLogin } =
        setup();

      await expect(
        controller.call('startLogin', { ...login, codexAccountId: 'codex-1' })
      ).resolves.toEqual(ok(undefined));

      expect(resolveCodexAccountLogin).toHaveBeenCalledWith('codex-1');
      expect(resolveClaudeAccountLogin).not.toHaveBeenCalled();
      expect(startLogin).toHaveBeenCalledWith(
        { providerId: 'codex', methodId: 'login', ...accountLogin },
        {}
      );
    });

    it('is the ordinary login for the primary account', async () => {
      const { controller, startLogin, resolveCodexAccountLogin } = setup();

      await controller.call('startLogin', { ...login, codexAccountId: 'primary' });

      expect(resolveCodexAccountLogin).not.toHaveBeenCalled();
      expect(startLogin).toHaveBeenCalledWith({ providerId: 'codex', methodId: 'login' }, {});
    });

    it('refuses another provider or another host', async () => {
      const { controller, startLogin, resolveCodexAccountLogin } = setup();

      for (const input of [
        { ...login, providerId: 'claude', codexAccountId: 'codex-1' },
        { ...login, host: remoteHost, codexAccountId: 'codex-1' },
      ]) {
        await expect(controller.call('startLogin', input)).resolves.toEqual(
          err({
            type: 'invalid-state',
            message: 'ChatGPT accounts can only be signed in to with Codex on this computer',
          })
        );
      }
      expect(resolveCodexAccountLogin).not.toHaveBeenCalled();
      expect(startLogin).not.toHaveBeenCalled();
    });

    it('refuses a sign-in that names both a Claude and a ChatGPT account', async () => {
      const { controller, startLogin, resolveCodexAccountLogin, resolveClaudeAccountLogin } =
        setup();

      await expect(
        controller.call('startLogin', {
          ...login,
          claudeAccountId: 'primary',
          codexAccountId: 'codex-1',
        })
      ).resolves.toMatchObject({ success: false, error: { type: 'invalid-state' } });

      expect(resolveCodexAccountLogin).not.toHaveBeenCalled();
      expect(resolveClaudeAccountLogin).not.toHaveBeenCalled();
      expect(startLogin).not.toHaveBeenCalled();
    });
  });

  it('returns RuntimeResolveError from fallible login procedures', async () => {
    const resolveError = {
      type: 'host-unavailable' as const,
      host: remoteHost,
      reason: 'runtime-unavailable' as const,
      message: 'Remote runtime sessions are not enabled',
    };
    const controller = createAgentsWireController({
      operations: legacyOperations as never,
      runtimes: {
        client: async () => err(resolveError),
      } as never,
    });

    await expect(
      controller.call('startLogin', {
        host: remoteHost,
        providerId: 'claude',
        methodId: 'browser',
      })
    ).resolves.toEqual(err(resolveError));
  });

  it('returns RuntimeResolveError from installation status procedures', async () => {
    const resolveError = {
      type: 'host-unavailable' as const,
      host: remoteHost,
      reason: 'runtime-unavailable' as const,
      message: 'Remote runtime sessions are not enabled',
    };
    const controller = createAgentsWireController({
      operations: legacyOperations as never,
      runtimes: {
        client: async () => err(resolveError),
      } as never,
    });

    await expect(
      controller.call('listAgentInstallationStatus', { host: remoteHost })
    ).resolves.toEqual(err(resolveError));
  });

  it('forwards remote hook status', async () => {
    const status = {
      state: 'installed' as const,
      resolvedRoot: '/remote/home/.claude',
    };
    const hooksStatus = vi.fn(async () => status);
    const client = vi.fn(async () => ok({ agentConfig: { hooksStatus } }));
    const controller = createAgentsWireController({
      operations: legacyOperations as never,
      runtimes: { client } as never,
    });

    await expect(
      controller.call('hooksStatus', { host: remoteHost, providerId: 'claude' })
    ).resolves.toEqual(ok(status));
    expect(hooksStatus).toHaveBeenCalledWith({ providerId: 'claude' }, {});
  });

  it('forwards local hook status', async () => {
    const status = {
      state: 'pending-install' as const,
      resolvedRoot: '/home/user/.claude',
    };
    const hooksStatus = vi.fn(async () => status);
    const client = vi.fn(async () => ok({ agentConfig: { hooksStatus } }));
    const controller = createAgentsWireController({
      operations: legacyOperations as never,
      runtimes: { client } as never,
    });

    await expect(
      controller.call('hooksStatus', { host: LOCAL_HOST_REF, providerId: 'claude' })
    ).resolves.toEqual(ok(status));
    expect(hooksStatus).toHaveBeenCalledWith({ providerId: 'claude' }, {});
  });

  it('passes the active host dependency client to install operations', async () => {
    const hostDependencies = {};
    const status = { id: 'claude' };
    const install = vi.fn(async () => ok(status));
    const client = vi.fn(async () => ok({ hostDependencies }));
    const controller = createAgentsWireController({
      operations: { install } as never,
      runtimes: { client } as never,
    });
    const wire = createTestWire(agentsContract, controller);
    const jobs = createLiveJobReplicaCache(agentsContract.install, wire.client.install);
    const lease = await jobs.start({
      host: remoteHost,
      id: 'claude',
      method: 'curl',
      elevate: true,
    });
    const job = await lease.ready();

    await expect(job.result).resolves.toEqual(status);

    expect(client).toHaveBeenCalledWith(remoteHost);
    expect(install).toHaveBeenCalledWith(
      'claude',
      'ssh-1',
      'curl',
      true,
      hostDependencies,
      expect.objectContaining({
        signal: expect.any(AbortSignal),
        progress: expect.any(Function),
      })
    );

    await lease.release();
    await jobs.dispose();
    await wire.dispose();
  });

  it('forwards live job cancellation to agent install operations', async () => {
    const receivedSignal = deferred<AbortSignal>();
    const install = vi.fn(async (_id, _connectionId, _method, _elevate, _manager, context) => {
      receivedSignal.resolve(context.signal);
      await new Promise<void>((resolve) =>
        context.signal.addEventListener('abort', () => resolve(), { once: true })
      );
      return err({ type: 'command-failed', message: 'cancelled', output: '' });
    });
    const controller = createAgentsWireController({
      operations: { install } as never,
      runtimes: {
        client: async () => ok({ hostDependencies: {} }),
      } as never,
    });
    const wire = createTestWire(agentsContract, controller);
    const jobs = createLiveJobReplicaCache(agentsContract.install, wire.client.install);
    const lease = await jobs.start({ host: remoteHost, id: 'claude' });
    const job = await lease.ready();
    const signal = await receivedSignal.promise;

    await job.cancel();

    expect(signal.aborted).toBe(true);
    await expect(job.result).rejects.toBeInstanceOf(LiveJobCancelledError);
    await lease.release();
    await jobs.dispose();
    await wire.dispose();
  });

  it('forwards login output without copying', async () => {
    const update = {
      generation: 1,
      sequence: 1,
      timestamp: 1,
      data: { baseOffset: 0, append: 'login output' },
    };
    const source = loginSource(update);
    const asLiveSource = vi.fn(() => source);
    const handle = vi.fn(() => ({ asLiveSource }));
    const client = vi.fn(async () => ok({ agentConfig: { loginOutput: { handle } } }));
    const controller = createAgentsWireController({
      operations: legacyOperations as never,
      runtimes: { client } as never,
    });
    const key = { host: remoteHost, providerId: 'claude' };
    const lease = controller.acquireLive(encodeTopic(agentsContract.loginOutput.id, key));

    const output = await lease?.ready();
    const received: unknown[] = [];
    const unsubscribe = await output?.subscribe((next) => received.push(next));

    expect(client).toHaveBeenCalledWith(remoteHost);
    expect(handle).toHaveBeenCalledWith({ providerId: 'claude' });
    expect(asLiveSource).toHaveBeenCalledOnce();
    expect(received[0]).toBe(update);

    unsubscribe?.();
    await lease?.release();
  });
});

function loginSource(update: unknown): LiveSource {
  return {
    snapshot: async () => ({
      generation: 1,
      sequence: 0,
      timestamp: 0,
      data: { baseOffset: 0, text: '', truncated: false },
    }),
    subscribe: (callback) => {
      callback(update as never);
      return () => {};
    },
  };
}
