import path from 'node:path';
import {
  formatHostRef,
  hostRef,
  LOCAL_HOST_REF,
  type HostRef,
} from '@emdash/core/primitives/host/api';
import { err, ok, type Result } from '@emdash/shared';
import { deferred } from '@emdash/shared/testing';
import type { LiveSource } from '@emdash/wire/rpc';
import { encodeTopic, isDownloadFileOpenResult, WireError, type WireFile } from '@emdash/wire/rpc';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProjectAttachmentError } from '@core/features/projects/api';
import type { ProjectProvider } from '@core/features/projects/api/node/project-provider';
import { appDbPokes } from '@core/services/app-db/node/pokes';
import { conversationsContract } from '../api';
import type { ConversationsRuntimeResolveError as RuntimeResolveError } from '../api/runtime-adapter';
import {
  createCodexAccountMover,
  createOmpAccountMover,
  type CodexAccountMover,
  type OmpAccountMover,
} from './claude-account-move';
import {
  createConversationsWireController,
  type ConversationRuntimeTarget,
  type CreateConversationsWireControllerOptions,
} from './wire-controller';

vi.mock('@core/features/conversations/node/controller', () => ({
  createConversationOperations: () => ({
    getConversations: vi.fn(),
    createConversation: vi.fn(),
    deleteConversation: vi.fn(),
    hydrateConversation: vi.fn(),
    dehydrateConversation: vi.fn(),
    renameConversation: vi.fn(),
    getConversationsForTask: vi.fn(),
    getConversationsForProject: vi.fn(),
    markConversationSeen: vi.fn(),
  }),
}));
const target = {
  conversationId: 'conversation-1',
  projectId: 'project-1',
  taskId: 'task-1',
  conversationType: 'acp',
  providerId: 'claude',
  sessionId: null,
  model: null,
  modeId: null,
  effort: null,
  collaborationMode: null,
  workspacePath: '/repo',
  host: LOCAL_HOST_REF,
  acpInput: {
    conversationId: 'conversation-1',
    providerId: 'claude',
    cwd: '/repo',
    sessionId: null,
    model: null,
    modeId: null,
    collaborationMode: null,
  },
} as const;
type TestRuntimeTarget = typeof target;

describe('createConversationsWireController', () => {
  it('adds project environment variables to trusted ACP spawn input', async () => {
    const attach = vi.fn(async () => ok(undefined));
    const getProviderEnv = vi.fn(async () => ({
      CLAUDE_CONFIG_DIR: '/provider/config',
      PROVIDER_ONLY: 'provider',
    }));
    const resolveLaunchContext = vi.fn(async () =>
      ok({
        workspace: {
          workspaceId: 'workspace-1',
          projectId: target.projectId,
          host: LOCAL_HOST_REF,
          path: target.workspacePath,
        },
        tmux: false,
        env: {
          CLAUDE_CONFIG_DIR: '/project/config',
          PROJECT_ONLY: 'project',
        },
      })
    );
    const db = {
      select: vi.fn(() => ({
        from: () => ({
          leftJoin: () => ({
            where: () => ({
              limit: async () => [
                {
                  projectId: target.projectId,
                  taskId: target.taskId,
                  providerId: target.providerId,
                  sessionId: null,
                  config: null,
                  type: 'acp',
                  workspaceId: 'workspace-1',
                },
              ],
            }),
          }),
        }),
      })),
    };
    const controller = createConversationsWireController({
      terminalFileSources: { prepare: vi.fn() },
      db: db as never,
      logger: { warn: vi.fn() } as never,
      runtimes: { client: async () => ok({ acp: { attach } }) } as never,
      workspaceIdentity: {
        resolve: vi.fn(async () => ({ host: LOCAL_HOST_REF, path: target.workspacePath })),
      },
      getProviderEnv,
      sessionLaunchContexts: { resolve: resolveLaunchContext },
      telemetry: { capture: vi.fn() } as never,
      projects: { requireAttached: vi.fn(() => ok({} as never)) },
      taskSessions: { getTask: vi.fn() },
      withCompensation: async ({ action }) => action(),
      hostIsReachable: () => true,
    });

    await expect(
      controller.call('acp.attach', { conversationId: target.conversationId })
    ).resolves.toEqual(ok(undefined));

    expect(attach).toHaveBeenCalledWith(
      expect.objectContaining({
        env: {
          CLAUDE_CONFIG_DIR: '/project/config',
          PROVIDER_ONLY: 'provider',
          PROJECT_ONLY: 'project',
        },
      }),
      {}
    );
    expect(resolveLaunchContext).toHaveBeenCalledWith({
      projectId: target.projectId,
      taskId: target.taskId,
      workspaceId: 'workspace-1',
    });
  });

  describe('Claude accounts on ACP sessions', () => {
    const extra = { accountId: 'account-1', configDir: '/data/claude-accounts/account-1' };
    type AcpAttachInput = { env?: Record<string, string>; unsetEnv?: string[] };

    function attachWith(options: {
      launch: typeof extra | null;
      config?: Record<string, unknown> | null;
      providerId?: string;
      host?: HostRef;
      prepare?: () => Promise<void>;
    }) {
      const attach = vi.fn(async (_input: AcpAttachInput) => ok(undefined));
      const host = options.host ?? LOCAL_HOST_REF;
      const claudeAccounts = {
        resolve: vi.fn(async (_accountId: string | undefined) => options.launch),
        prepare: vi.fn(options.prepare ?? (async () => {})),
        resolveAccountId: vi.fn(async () => 'primary'),
      };
      const db = {
        select: vi.fn(() => ({
          from: () => ({
            leftJoin: () => ({
              where: () => ({
                limit: async () => [
                  {
                    projectId: target.projectId,
                    taskId: target.taskId,
                    providerId: options.providerId ?? 'claude',
                    sessionId: null,
                    config: options.config ?? null,
                    type: 'acp',
                    workspaceId: 'workspace-1',
                  },
                ],
              }),
            }),
          }),
        })),
      };
      const controller = createConversationsWireController({
        terminalFileSources: { prepare: vi.fn() },
        db: db as never,
        logger: { warn: vi.fn() } as never,
        runtimes: { client: async () => ok({ acp: { attach } }) } as never,
        workspaceIdentity: { resolve: vi.fn(async () => ({ host, path: target.workspacePath })) },
        getProviderEnv: async () => ({
          ANTHROPIC_API_KEY: 'sk-settings',
          CLAUDE_CONFIG_DIR: '/user/config',
          ANTHROPIC_BASE_URL: 'https://proxy',
        }),
        claudeAccounts,
        sessionLaunchContexts: {
          resolve: async () =>
            ok({
              workspace: {
                workspaceId: 'workspace-1',
                projectId: target.projectId,
                host,
                path: target.workspacePath,
              },
              tmux: false,
              env: { ANTHROPIC_AUTH_TOKEN: 'project-token', PROJECT_ONLY: 'project' },
            }),
        },
        telemetry: { capture: vi.fn() } as never,
        projects: { requireAttached: vi.fn(() => ok({} as never)) },
        taskSessions: { getTask: vi.fn() },
        withCompensation: async ({ action }) => action(),
        hostIsReachable: () => true,
      });
      const attached = controller.call('acp.attach', { conversationId: target.conversationId });
      const attachedWith = () => {
        const input = attach.mock.calls[0]?.[0];
        if (!input) throw new Error('Expected the session to attach');
        return input;
      };
      return { attach, attached, attachedWith, claudeAccounts };
    }

    it('runs an extra account from its prepared folder, without credentials that outrank it', async () => {
      const { attached, attachedWith, claudeAccounts } = attachWith({
        launch: extra,
        config: { version: '1', type: 'acp', claudeAccountId: 'account-1' },
      });
      await attached;

      expect(claudeAccounts.resolve).toHaveBeenCalledWith('account-1');
      expect(claudeAccounts.prepare).toHaveBeenCalledWith(extra);
      const input = attachedWith();
      expect(input.env).toEqual({
        ANTHROPIC_BASE_URL: 'https://proxy',
        PROJECT_ONLY: 'project',
        CLAUDE_CONFIG_DIR: '/data/claude-accounts/account-1',
        CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG: '1',
      });
      expect(input.unsetEnv).toEqual([
        'ANTHROPIC_API_KEY',
        'ANTHROPIC_AUTH_TOKEN',
        'CLAUDE_CODE_OAUTH_TOKEN',
      ]);
    });

    it('only answers the account check for a conversation recorded on the primary account', async () => {
      const { attached, attachedWith, claudeAccounts } = attachWith({
        launch: null,
        config: { version: '1', type: 'acp', claudeAccountId: 'primary' },
      });
      await attached;

      const input = attachedWith();
      expect(input.env).toEqual({
        ANTHROPIC_API_KEY: 'sk-settings',
        CLAUDE_CONFIG_DIR: '/user/config',
        ANTHROPIC_BASE_URL: 'https://proxy',
        ANTHROPIC_AUTH_TOKEN: 'project-token',
        PROJECT_ONLY: 'project',
        CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG: '1',
      });
      expect(input.unsetEnv).toEqual([]);
      expect(claudeAccounts.prepare).not.toHaveBeenCalled();
    });

    it('passes on what the conversation recorded, whether nothing or a removed account', async () => {
      // The resolver keeps an unrecorded conversation on primary and sends a removed account
      // to the current default; here it answers primary for the first and an extra for the
      // second.
      const unstamped = attachWith({ launch: null, config: null });
      await unstamped.attached;
      const removed = attachWith({
        launch: extra,
        config: { version: '1', type: 'acp', claudeAccountId: 'removed' },
      });
      await removed.attached;

      expect(unstamped.claudeAccounts.resolve).toHaveBeenCalledWith(undefined);
      expect(unstamped.attachedWith().env?.CLAUDE_CONFIG_DIR).toBe('/user/config');
      expect(unstamped.attachedWith().env).not.toHaveProperty('CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG');
      expect(unstamped.claudeAccounts.prepare).not.toHaveBeenCalled();
      expect(removed.claudeAccounts.resolve).toHaveBeenCalledWith('removed');
      expect(removed.attachedWith().env?.CLAUDE_CONFIG_DIR).toBe(extra.configDir);
    });

    it('does not attach when the account folder cannot be prepared', async () => {
      const { attach, attached } = attachWith({
        launch: extra,
        prepare: async () => {
          throw new Error('Could not prepare the Claude account folder: disk full');
        },
      });

      await expect(attached).rejects.toThrow(/disk full/);
      expect(attach).not.toHaveBeenCalled();
    });

    it('leaves other providers and other hosts alone', async () => {
      const codex = attachWith({ launch: extra, providerId: 'codex' });
      await codex.attached;
      const remote = attachWith({ launch: extra, host: hostRef('remote', 'ssh-1') });
      await remote.attached;

      for (const { attachedWith, claudeAccounts } of [codex, remote]) {
        expect(claudeAccounts.resolve).not.toHaveBeenCalled();
        expect(attachedWith().env?.CLAUDE_CONFIG_DIR).toBe('/user/config');
        expect(attachedWith()).not.toHaveProperty('unsetEnv');
      }
    });
  });

  describe('ChatGPT (Codex) accounts on ACP sessions', () => {
    const extra = {
      accountId: 'codex-1',
      configDir: '/data/codex-accounts/codex-1',
      sqliteHome: '/home/user/.codex',
    };
    type AcpAttachInput = { env?: Record<string, string>; unsetEnv?: string[] };

    function attachWith(options: {
      launch: typeof extra | null;
      config?: Record<string, unknown> | null;
      providerId?: string;
      host?: HostRef;
    }) {
      const attach = vi.fn(async (_input: AcpAttachInput) => ok(undefined));
      const host = options.host ?? LOCAL_HOST_REF;
      const codexAccounts = {
        resolve: vi.fn(async (_accountId: string | undefined) => options.launch),
        prepare: vi.fn(async () => {}),
        resolveAccountId: vi.fn(async () => 'primary'),
      };
      const claudeAccounts = {
        resolve: vi.fn(async () => null),
        prepare: vi.fn(async () => {}),
        resolveAccountId: vi.fn(async () => 'primary'),
      };
      const row = {
        projectId: target.projectId,
        taskId: target.taskId,
        providerId: options.providerId ?? 'codex',
        sessionId: null,
        config: options.config ?? null,
        type: 'acp',
        workspaceId: 'workspace-1',
      };
      const db = {
        select: vi.fn(() => ({
          from: () => ({ leftJoin: () => ({ where: () => ({ limit: async () => [row] }) }) }),
        })),
      };
      const controller = createConversationsWireController({
        terminalFileSources: { prepare: vi.fn() },
        db: db as never,
        logger: { warn: vi.fn() } as never,
        runtimes: { client: async () => ok({ acp: { attach } }) } as never,
        workspaceIdentity: { resolve: vi.fn(async () => ({ host, path: target.workspacePath })) },
        getProviderEnv: async () => ({
          OPENAI_API_KEY: 'sk-settings',
          CODEX_HOME: '/user/codex',
          OPENAI_BASE_URL: 'https://proxy',
        }),
        claudeAccounts,
        codexAccounts,
        sessionLaunchContexts: {
          resolve: async () =>
            ok({
              workspace: {
                workspaceId: 'workspace-1',
                projectId: target.projectId,
                host,
                path: target.workspacePath,
              },
              tmux: false,
              env: { CODEX_API_KEY: 'project-key', PROJECT_ONLY: 'project' },
            }),
        },
        telemetry: { capture: vi.fn() } as never,
        projects: { requireAttached: vi.fn(() => ok({} as never)) },
        taskSessions: { getTask: vi.fn() },
        withCompensation: async ({ action }) => action(),
        hostIsReachable: () => true,
      });
      const attached = controller.call('acp.attach', { conversationId: target.conversationId });
      const attachedWith = () => {
        const input = attach.mock.calls[0]?.[0];
        if (!input) throw new Error('Expected the session to attach');
        return input;
      };
      return { attach, attached, attachedWith, codexAccounts, claudeAccounts };
    }

    it('starts the adapter with the account homes and without inherited API keys', async () => {
      const { attached, attachedWith, codexAccounts, claudeAccounts } = attachWith({
        launch: extra,
        config: { version: '1', type: 'acp', codexAccountId: 'codex-1' },
      });
      await attached;

      expect(codexAccounts.resolve).toHaveBeenCalledWith('codex-1');
      expect(codexAccounts.prepare).toHaveBeenCalledWith(extra);
      expect(claudeAccounts.resolve).not.toHaveBeenCalled();
      const input = attachedWith();
      // This env is layered over the adapter's allowlisted env, and the adapter hands its own
      // env on to `codex app-server`.
      expect(input.env).toEqual({
        OPENAI_BASE_URL: 'https://proxy',
        PROJECT_ONLY: 'project',
        CODEX_HOME: '/data/codex-accounts/codex-1',
        CODEX_SQLITE_HOME: '/home/user/.codex',
      });
      // Removed from the allowlisted env the spawn would otherwise inherit from the user's shell.
      expect(input.unsetEnv).toEqual(['OPENAI_API_KEY', 'CODEX_API_KEY', 'CODEX_ACCESS_TOKEN']);
    });

    it('changes nothing for the primary account', async () => {
      const { attached, attachedWith, codexAccounts } = attachWith({ launch: null });
      await attached;

      expect(codexAccounts.resolve).toHaveBeenCalledWith(undefined);
      expect(codexAccounts.prepare).not.toHaveBeenCalled();
      const input = attachedWith();
      expect(input.env).toMatchObject({ OPENAI_API_KEY: 'sk-settings', CODEX_HOME: '/user/codex' });
      expect(input).not.toHaveProperty('unsetEnv');
    });

    it('leaves other hosts alone', async () => {
      const remote = attachWith({ launch: extra, host: hostRef('remote', 'ssh-1') });
      await remote.attached;

      expect(remote.codexAccounts.resolve).not.toHaveBeenCalled();
      expect(remote.attachedWith().env?.CODEX_HOME).toBe('/user/codex');
      expect(remote.attachedWith()).not.toHaveProperty('unsetEnv');
    });
  });

  describe('Oh My Pi accounts on ACP sessions', () => {
    const preferred = { accountId: 'a'.repeat(64), overlayPath: '/data/omp-accounts/plus.yml' };
    type AcpAttachInput = { env?: Record<string, string>; unsetEnv?: string[] };

    afterEach(() => {
      vi.unstubAllEnvs();
    });

    function attachWith(options: {
      launch: typeof preferred | null;
      config?: Record<string, unknown> | null;
      providerId?: string;
      host?: HostRef;
    }) {
      const attach = vi.fn(async (_input: AcpAttachInput) => ok(undefined));
      const host = options.host ?? LOCAL_HOST_REF;
      const ompAccounts = {
        resolve: vi.fn(async (_accountId: string | undefined) => options.launch),
        prepare: vi.fn(async () => {}),
        resolveAccountId: vi.fn(async () => 'primary'),
      };
      const codexAccounts = {
        resolve: vi.fn(async () => null),
        prepare: vi.fn(async () => {}),
        resolveAccountId: vi.fn(async () => 'primary'),
      };
      const row = {
        projectId: target.projectId,
        taskId: target.taskId,
        providerId: options.providerId ?? 'oh-my-pi',
        sessionId: null,
        config: options.config ?? null,
        type: 'acp',
        workspaceId: 'workspace-1',
      };
      const db = {
        select: vi.fn(() => ({
          from: () => ({ leftJoin: () => ({ where: () => ({ limit: async () => [row] }) }) }),
        })),
      };
      const controller = createConversationsWireController({
        terminalFileSources: { prepare: vi.fn() },
        db: db as never,
        logger: { warn: vi.fn() } as never,
        runtimes: { client: async () => ok({ acp: { attach } }) } as never,
        workspaceIdentity: { resolve: vi.fn(async () => ({ host, path: target.workspacePath })) },
        getProviderEnv: async () => ({ PI_CODING_AGENT_DIR: '/user/omp-agent' }),
        codexAccounts,
        ompAccounts,
        sessionLaunchContexts: {
          resolve: async () =>
            ok({
              workspace: {
                workspaceId: 'workspace-1',
                projectId: target.projectId,
                host,
                path: target.workspacePath,
              },
              tmux: false,
              env: { PROJECT_ONLY: 'project' },
            }),
        },
        telemetry: { capture: vi.fn() } as never,
        projects: { requireAttached: vi.fn(() => ok({} as never)) },
        taskSessions: { getTask: vi.fn() },
        withCompensation: async ({ action }) => action(),
        hostIsReachable: () => true,
      });
      const attached = controller.call('acp.attach', { conversationId: target.conversationId });
      const attachedWith = () => {
        const input = attach.mock.calls[0]?.[0];
        if (!input) throw new Error('Expected the session to attach');
        return input;
      };
      return { attached, attachedWith, ompAccounts, codexAccounts };
    }

    it('starts omp with the overlay last in PI_CONFIG_FILES, after an inherited value', async () => {
      vi.stubEnv('PI_CONFIG_FILES', '/user/own.yml');
      const { attached, attachedWith, ompAccounts, codexAccounts } = attachWith({
        launch: preferred,
        config: { version: '1', type: 'acp', ompAccountId: preferred.accountId },
      });
      await attached;

      expect(ompAccounts.resolve).toHaveBeenCalledWith(preferred.accountId);
      expect(ompAccounts.prepare).toHaveBeenCalledWith(preferred);
      expect(codexAccounts.resolve).not.toHaveBeenCalled();
      const input = attachedWith();
      expect(input.env).toEqual({
        PI_CODING_AGENT_DIR: '/user/omp-agent',
        PROJECT_ONLY: 'project',
        PI_CONFIG_FILES: ['/user/own.yml', '/data/omp-accounts/plus.yml'].join(path.delimiter),
      });
      expect(input.unsetEnv).toEqual([]);
    });

    it('changes nothing for Automatic', async () => {
      const { attached, attachedWith, ompAccounts } = attachWith({ launch: null });
      await attached;

      expect(ompAccounts.resolve).toHaveBeenCalledWith(undefined);
      expect(ompAccounts.prepare).not.toHaveBeenCalled();
      const input = attachedWith();
      expect(input.env).toEqual({
        PI_CODING_AGENT_DIR: '/user/omp-agent',
        PROJECT_ONLY: 'project',
      });
      expect(input).not.toHaveProperty('unsetEnv');
    });

    it('leaves other hosts and other providers alone', async () => {
      const remote = attachWith({ launch: preferred, host: hostRef('remote', 'ssh-1') });
      await remote.attached;
      expect(remote.ompAccounts.resolve).not.toHaveBeenCalled();
      expect(remote.attachedWith().env).not.toHaveProperty('PI_CONFIG_FILES');

      const codex = attachWith({
        launch: preferred,
        providerId: 'codex',
        config: { version: '1', type: 'acp', ompAccountId: preferred.accountId },
      });
      await codex.attached;
      expect(codex.ompAccounts.resolve).not.toHaveBeenCalled();
      expect(codex.attachedWith().env).not.toHaveProperty('PI_CONFIG_FILES');
    });
  });

  it('attaches with the trusted descriptor and activates while loading history', async () => {
    const attach = vi.fn(async () => ok(undefined));
    const loadHistory = vi.fn(async () => ok({ turns: [], nextCursor: null }));
    const controller = setupController({ client: { acp: { attach, loadHistory } } });

    await expect(
      controller.call('acp.attach', { conversationId: target.conversationId })
    ).resolves.toEqual(ok(undefined));
    await expect(
      controller.call('acp.loadHistory', { conversationId: target.conversationId, limit: 100 })
    ).resolves.toEqual(ok({ turns: [], nextCursor: null }));

    expect(attach).toHaveBeenCalledWith(target.acpInput, {});
    expect(loadHistory).toHaveBeenCalledWith(
      { conversationId: target.conversationId, limit: 100 },
      {}
    );
  });

  it('records delivery work before the first attach sends an initial prompt queue', async () => {
    const order: string[] = [];
    const release = vi.fn(() => order.push('release'));
    const recordWorkStarted = vi.fn(async () => {
      order.push('record');
      return release;
    });
    const attach = vi.fn(async () => {
      order.push('attach');
      return ok(undefined);
    });
    const queued = { ...target.acpInput, initialQueue: [{ text: 'Build the feature' }] };
    const controller = setupController({
      client: { acp: { attach } },
      acpInput: queued,
      localUpdates: { recordWorkStarted },
    });

    await expect(
      controller.call('acp.attach', { conversationId: target.conversationId })
    ).resolves.toEqual(ok(undefined));

    expect(recordWorkStarted).toHaveBeenCalledWith(target.projectId, target.taskId);
    expect(attach).toHaveBeenCalledWith(queued, {});
    expect(order).toEqual(['record', 'attach', 'release']);
  });

  it('does not record delivery work when attaching without an initial prompt queue', async () => {
    const recordWorkStarted = vi.fn(async () => () => undefined);
    const attach = vi.fn(async () => ok(undefined));
    const controller = setupController({
      client: { acp: { attach } },
      localUpdates: { recordWorkStarted },
    });

    await controller.call('acp.attach', { conversationId: target.conversationId });

    expect(recordWorkStarted).not.toHaveBeenCalled();
    expect(attach).toHaveBeenCalledWith(target.acpInput, {});
  });

  it('acknowledges config mutations only after host config persistence succeeds', async () => {
    const setOption = vi.fn(async () => ok(undefined));
    const persistAcpConfigOption = vi.fn(async () => {});
    const controller = setupController({
      client: { acp: { setOption } },
      hooks: { persistAcpConfigOption },
    });
    const input = {
      conversationId: target.conversationId,
      key: 'effort' as const,
      value: 'high',
    };

    await expect(controller.call('acp.setOption', input)).resolves.toEqual(ok(undefined));
    expect(persistAcpConfigOption).toHaveBeenCalledWith(target, 'effort', 'high');

    persistAcpConfigOption.mockRejectedValueOnce(new Error('host rejected write'));
    await expect(controller.call('acp.setOption', input)).resolves.toMatchObject({
      success: false,
      error: { type: 'set_config_failed', cause: { message: 'host rejected write' } },
    });
  });

  it('clears unsupported selections reported by activation from host config', async () => {
    const loadHistory = vi.fn(async () =>
      ok({
        turns: [],
        nextCursor: null,
        clearedConfiguration: ['model', 'modeId', 'collaborationMode'] as const,
      })
    );
    const persistAcpConfigOption = vi.fn(async () => {});
    const controller = setupController({
      client: { acp: { loadHistory } },
      hooks: { persistAcpConfigOption },
    });

    await controller.call('acp.loadHistory', {
      conversationId: target.conversationId,
      limit: 50,
    });

    expect(persistAcpConfigOption.mock.calls).toEqual([
      [target, 'model', null],
      [target, 'modeId', null],
      [target, 'collaborationMode', null],
    ]);
  });

  it('allows activation to finish before acknowledging prompt acceptance', async () => {
    const sendPrompt = vi.fn(async () => ok({ queued: false }));
    const controller = setupController({
      client: { acp: { sendPrompt } },
    });
    const input = {
      conversationId: target.conversationId,
      promptId: crypto.randomUUID(),
      prompt: { text: 'hello' },
    };

    await expect(controller.call('acp.sendPrompt', input)).resolves.toEqual(ok({ queued: false }));

    expect(sendPrompt).toHaveBeenCalledWith(input, { timeoutMs: 0 });
  });

  it.each(['UNKNOWN_PROCEDURE', 'DISCONNECTED', 'TIMEOUT'] as const)(
    'does not resend a prompt after %s',
    async (code) => {
      const sendPrompt = vi.fn().mockRejectedValue(new WireError(code, 'submission failed'));
      const controller = setupController({ client: { acp: { sendPrompt } } });
      const input = {
        conversationId: target.conversationId,
        promptId: crypto.randomUUID(),
        prompt: { text: 'hello' },
      };
      await expect(controller.call('acp.sendPrompt', input)).rejects.toMatchObject({ code });
      expect(sendPrompt).toHaveBeenCalledOnce();
    }
  );

  describe('Enter', () => {
    function deferred<T>() {
      let resolve: (value: T) => void = () => {};
      const promise = new Promise<T>((done) => (resolve = done));
      return { promise, resolve };
    }

    it('takes only the install check on its way to the agent, and then says it arrived', async () => {
      const order: string[] = [];
      const recordWorkStarted = vi.fn(async () => () => undefined);
      const recordInputSubmitted = vi.fn(async () => {
        order.push('check');
        return () => order.push('delivered');
      });
      const sendInput = vi.fn(async () => {
        order.push('send');
        return ok(undefined);
      });
      const controller = setupController({
        client: { tuiAgents: { sendInput } },
        localUpdates: { recordWorkStarted, recordInputSubmitted },
      });

      await controller.call('tui.sendInput', {
        conversationId: target.conversationId,
        data: '\r',
      });

      expect(order).toEqual(['check', 'send', 'delivered']);
      expect(recordInputSubmitted).toHaveBeenCalledWith(target.projectId, target.taskId);
      expect(recordWorkStarted).not.toHaveBeenCalled();
    });

    it('does not touch delivery for ordinary keys', async () => {
      const recordInputSubmitted = vi.fn(async () => () => undefined);
      const sendInput = vi.fn(async () => ok(undefined));
      const controller = setupController({
        client: { tuiAgents: { sendInput } },
        localUpdates: { recordInputSubmitted },
      });

      await controller.call('tui.sendInput', {
        conversationId: target.conversationId,
        data: 'a',
      });

      expect(recordInputSubmitted).not.toHaveBeenCalled();
      expect(sendInput).toHaveBeenCalledOnce();
    });

    it('blocks the key when an install has paused new work', async () => {
      const sendInput = vi.fn(async () => ok(undefined));
      const controller = setupController({
        client: { tuiAgents: { sendInput } },
        localUpdates: {
          recordInputSubmitted: async () => {
            throw new Error('new sessions are paused');
          },
        },
      });

      await expect(
        controller.call('tui.sendInput', { conversationId: target.conversationId, data: '\r' })
      ).rejects.toThrow('new sessions are paused');
      expect(sendInput).not.toHaveBeenCalled();
    });

    it('is not overtaken by keys typed after it, and a failure does not hold them up', async () => {
      const check = deferred<() => void>();
      const sent: string[] = [];
      const sendInput = vi.fn(async (input: { data: string }) => {
        sent.push(input.data);
        return ok(undefined);
      });
      const controller = setupController({
        client: { tuiAgents: { sendInput } },
        localUpdates: { recordInputSubmitted: () => check.promise },
      });
      const send = (data: string) =>
        controller.call('tui.sendInput', { conversationId: target.conversationId, data });

      const enter = send('\r');
      const typed = send('next');
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(sent).toEqual([]);

      check.resolve(() => undefined);
      await Promise.all([enter, typed]);
      expect(sent).toEqual(['\r', 'next']);
    });

    it('logs where the time went when Enter is slow', async () => {
      const warn = vi.fn();
      vi.useFakeTimers();
      try {
        const controller = setupController({
          client: {
            tuiAgents: {
              sendInput: async () => {
                vi.setSystemTime(Date.now() + 1_500);
                return ok(undefined);
              },
            },
          },
          logger: { warn },
        });

        await controller.call('tui.sendInput', {
          conversationId: target.conversationId,
          data: '\r',
        });
      } finally {
        vi.useRealTimers();
      }

      expect(warn).toHaveBeenCalledWith(
        'conversations: Enter reached the agent slowly',
        expect.objectContaining({ conversationId: target.conversationId, sendMs: 1_500 })
      );
    });

    it('does not log a quick Enter', async () => {
      const warn = vi.fn();
      const controller = setupController({
        client: { tuiAgents: { sendInput: async () => ok(undefined) } },
        logger: { warn },
      });

      await controller.call('tui.sendInput', {
        conversationId: target.conversationId,
        data: '\r',
      });

      expect(warn).not.toHaveBeenCalled();
    });
  });

  describe('live TUI input routing', () => {
    function setupLive(localUpdates?: {
      recordInputSubmitted(projectId: string, taskId: string): Promise<() => void>;
    }) {
      let current: ConversationRuntimeTarget = { ...target, conversationType: 'pty' };
      let attached = {};
      let detached = false;
      const sendInput = vi.fn(async (_input: { data: string }) => ok(undefined));
      const resolveTarget = vi.fn(async () => current);
      const beforeRuntime = vi.fn(async () => {});
      const resolvedHosts: HostRef[] = [];
      const source: LiveSource = {
        snapshot: async () => ({
          generation: 1,
          sequence: 0,
          timestamp: 0,
          data: { baseOffset: 0, text: '', truncated: false },
        }),
        subscribe: () => () => {},
      };
      const controller = setupController({
        client: {
          tuiAgents: { sendInput, output: { handle: () => ({ asLiveSource: () => source }) } },
        },
        resolveTarget,
        resolvedHosts,
        beforeRuntime,
        localUpdates,
        projects: {
          requireAttached: (): Result<ProjectProvider, ProjectAttachmentError> =>
            detached
              ? err({ type: 'project-missing', projectId: target.projectId })
              : ok(attached as ProjectProvider),
        },
      });
      const open = async () => {
        const lease = controller.acquireLive(
          encodeTopic(conversationsContract.tui.output.id, {
            conversationId: target.conversationId,
          })
        );
        if (!lease) throw new Error('Missing output lease');
        try {
          const live = await lease.ready();
          const unsubscribe = await live.subscribe(() => {});
          return async () => {
            unsubscribe();
            await lease.release();
          };
        } catch (error) {
          await lease.release();
          throw error;
        }
      };
      return {
        controller,
        open,
        sendInput,
        resolveTarget,
        resolvedHosts,
        beforeRuntime,
        send: (data = 'a') =>
          controller.call('tui.sendInput', {
            conversationId: target.conversationId,
            data,
          }),
        changeHost: () => {
          current = { ...current, host: hostRef('remote', 'other-host') };
        },
        assignProviderSession: (sessionId: string) => {
          current = { ...current, sessionId };
        },
        detach: () => {
          detached = true;
        },
        reattach: () => {
          detached = false;
          attached = {};
        },
      };
    }

    it('uses the subscribed route for concurrent keys and resolves again after the last viewer leaves', async () => {
      const test = setupLive();
      const closeFirst = await test.open();
      const closeSecond = await test.open();
      test.resolveTarget.mockClear();
      await Promise.all([test.send('a'), test.send('b'), test.send('\r')]);
      expect(test.resolveTarget).not.toHaveBeenCalled();
      await closeFirst();
      await test.send('c');
      expect(test.resolveTarget).not.toHaveBeenCalled();
      await closeSecond();
      await test.send('d');
      expect(test.resolveTarget).toHaveBeenCalledOnce();
      expect(test.sendInput.mock.calls.map(([input]) => input.data)).toEqual([
        'a',
        'b',
        '\r',
        'c',
        'd',
      ]);
    });

    it.each(['projects', 'tasks', 'workspaces', 'conversations'] as const)(
      'invalidates routing when %s identity changes and never sends to the old host',
      async (channel) => {
        const test = setupLive();
        const close = await test.open();
        test.resolveTarget.mockClear();
        test.changeHost();
        appDbPokes[channel].poke({ projectId: target.projectId });
        await expect(test.send()).rejects.toThrow('Conversation input target changed');
        expect(test.resolveTarget).toHaveBeenCalledOnce();
        expect(test.sendInput).not.toHaveBeenCalled();
        await close();
        await test.send();
        expect(test.resolvedHosts.at(-1)).toEqual(hostRef('remote', 'other-host'));
      }
    );

    it('preserves the running-session fence on the worker input', async () => {
      const test = setupLive();
      const close = await test.open();
      const input = {
        conversationId: target.conversationId,
        data: 'paste',
        guard: { sessionStartedAt: 1234 },
      };
      await test.controller.call('tui.sendInput', input);
      expect(test.sendInput).toHaveBeenCalledWith(input, {});
      await close();
    });

    it('keeps typing when the same live PTY receives or changes its provider session ID', async () => {
      const test = setupLive();
      const close = await test.open();
      test.resolveTarget.mockClear();
      test.assignProviderSession('first-provider-session');
      appDbPokes.conversations.poke({ projectId: target.projectId });
      await test.send('first');
      await test.send('still-first');
      test.assignProviderSession('resumed-provider-session');
      appDbPokes.conversations.poke({ projectId: target.projectId });
      await test.send('resumed');
      await test.send('still-resumed');
      expect(test.resolveTarget).toHaveBeenCalledTimes(2);
      expect(test.sendInput.mock.calls.map(([input]) => input.data)).toEqual([
        'first',
        'still-first',
        'resumed',
        'still-resumed',
      ]);
      await close();
    });

    it('renews an unchanged live identity after a poke without retaining repeated key lookups', async () => {
      const test = setupLive();
      const close = await test.open();
      test.resolveTarget.mockClear();
      appDbPokes.conversations.poke({ projectId: target.projectId });
      await test.send('a');
      await test.send('b');
      expect(test.resolveTarget).toHaveBeenCalledOnce();
      expect(test.sendInput.mock.calls.map(([input]) => input.data)).toEqual(['a', 'b']);
      await close();
    });

    it('does not invalidate another project and refuses a detached project', async () => {
      const test = setupLive();
      const close = await test.open();
      test.resolveTarget.mockClear();
      appDbPokes.projects.poke({ projectId: 'unrelated-project' });
      await test.send();
      expect(test.resolveTarget).not.toHaveBeenCalled();
      test.detach();
      await expect(test.send()).rejects.toThrow('Conversation input target changed');
      expect(test.sendInput).toHaveBeenCalledOnce();
      test.reattach();
      await expect(test.send()).rejects.toThrow('Conversation input target changed');
      await close();
      await test.send();
      expect(test.resolveTarget).toHaveBeenCalledOnce();
    });

    it('rejects a changed host during Enter and never routes queued keys away from the active viewer', async () => {
      const { promise: checked, resolve: checking } = deferred<void>();
      const { promise: gate, resolve: allow } = deferred<() => void>();
      const release = vi.fn();
      const test = setupLive({
        recordInputSubmitted: () => {
          checking();
          return gate;
        },
      });
      const close = await test.open();
      const enter = test.send('\r');
      const rejected = expect(enter).rejects.toThrow('Conversation input target changed');
      const next = expect(test.send('next')).rejects.toThrow('Conversation input target changed');
      await checked;
      test.changeHost();
      appDbPokes.workspaces.poke({ projectId: target.projectId });
      allow(release);
      await rejected;
      await next;
      expect(release).toHaveBeenCalledOnce();
      expect(test.sendInput).not.toHaveBeenCalled();
      await close();
      await test.send('fresh');
      expect(test.resolvedHosts.at(-1)).toEqual(hostRef('remote', 'other-host'));
    });

    it('delivers Enter and later keys after a non-conflicting poke during the install check', async () => {
      const checking = deferred<void>();
      const gate = deferred<() => void>();
      const release = vi.fn();
      const test = setupLive({
        recordInputSubmitted: () => {
          checking.resolve();
          return gate.promise;
        },
      });
      const close = await test.open();
      const enter = test.send('\r');
      const next = test.send('next');
      await checking.promise;
      appDbPokes.conversations.poke({ projectId: target.projectId, taskId: 'another-task' });
      gate.resolve(release);
      await Promise.all([enter, next]);
      expect(test.sendInput.mock.calls.map(([input]) => input.data)).toEqual(['\r', 'next']);
      expect(release).toHaveBeenCalledOnce();
      await close();
    });

    it('revalidates a harmless poke during runtime lookup without dropping the key', async () => {
      const test = setupLive();
      const close = await test.open();
      const lookingUp = deferred<void>();
      const runtimeReady = deferred<void>();
      test.beforeRuntime.mockImplementationOnce(() => {
        lookingUp.resolve();
        return runtimeReady.promise;
      });
      const sent = test.send('key');
      await lookingUp.promise;
      appDbPokes.conversations.poke({ projectId: target.projectId });
      runtimeReady.resolve();
      await sent;
      expect(test.sendInput).toHaveBeenCalledWith(
        { conversationId: target.conversationId, data: 'key' },
        {}
      );
      await close();
    });

    it('does not mix a fallback target with a different live viewer established during its lookup', async () => {
      const test = setupLive();
      const resolving = deferred<void>();
      const resolved = deferred<ConversationRuntimeTarget>();
      test.resolveTarget.mockImplementationOnce(() => {
        resolving.resolve();
        return resolved.promise;
      });
      const rejected = expect(test.send()).rejects.toThrow('Conversation input target changed');
      await resolving.promise;
      test.changeHost();
      const close = await test.open();
      resolved.resolve({ ...target, conversationType: 'pty' });
      await rejected;
      expect(test.sendInput).not.toHaveBeenCalled();
      await close();
    });

    it('fails closed when a second poke supersedes an identity re-resolution', async () => {
      const test = setupLive();
      const close = await test.open();
      const resolving = deferred<void>();
      const resolved = deferred<ConversationRuntimeTarget>();
      test.resolveTarget.mockImplementationOnce(() => {
        resolving.resolve();
        return resolved.promise;
      });
      appDbPokes.conversations.poke({ projectId: target.projectId });
      const rejected = expect(test.send()).rejects.toThrow('Conversation input target changed');
      await resolving.promise;
      appDbPokes.workspaces.poke({ projectId: target.projectId });
      resolved.resolve({ ...target, conversationType: 'pty' });
      await rejected;
      expect(test.sendInput).not.toHaveBeenCalled();
      await close();
    });

    it('rejects conflicting active output targets instead of choosing another host', async () => {
      const test = setupLive();
      const close = await test.open();
      test.changeHost();
      await expect(test.open()).rejects.toThrow(/target/i);
      await close();
    });
  });

  it('records submitted TUI input only after a successful carriage return', async () => {
    const sendInput = vi.fn(async () => ok(undefined));
    const recordTuiInput = vi.fn(async () => {});
    const controller = setupController({
      client: { tuiAgents: { sendInput } },
      hooks: { recordTuiInput },
    });

    await controller.call('tui.sendInput', {
      conversationId: target.conversationId,
      data: 'hello',
    });
    expect(recordTuiInput).not.toHaveBeenCalled();

    await controller.call('tui.sendInput', {
      conversationId: target.conversationId,
      data: '\r',
    });
    expect(recordTuiInput).toHaveBeenCalledOnce();
    expect(recordTuiInput).toHaveBeenCalledWith(target);
  });

  it.each(['acp', 'pty'] as const)(
    'routes %s attachments to the conversation host',
    async (conversationType) => {
      const remoteHost = hostRef('remote', 'ssh-attachments');
      const resolvedHosts: HostRef[] = [];
      const uploadAttachment = vi.fn(async (_input: { conversationId: string }, _file: WireFile) =>
        ok({
          id: 'attachment-1',
          name: 'image.png',
          mimeType: 'image/png' as const,
          pathStyle: 'posix' as const,
          targetPath: '/host/attachments/image.png',
        })
      );
      const downloadAttachment = vi.fn(async () =>
        ok({
          meta: {
            id: 'attachment-1',
            name: 'image.png',
            mimeType: 'image/png' as const,
            pathStyle: 'posix' as const,
            targetPath: '/host/attachments/image.png',
          },
          chunks: async function* () {
            yield new Uint8Array([1, 2, 3]);
          },
        })
      );
      const controller = setupController({
        conversationType,
        host: remoteHost,
        resolvedHosts,
        client: {
          conversations: {
            attachments: { upload: uploadAttachment, download: downloadAttachment },
          },
        },
      });
      const file = fakeWireFile();

      await controller.call(
        'attachments.upload',
        { conversationId: target.conversationId },
        { uploadFile: file }
      );
      expect(uploadAttachment).toHaveBeenCalledWith(
        { conversationId: target.conversationId },
        expect.objectContaining({ name: file.name, mimeType: file.mimeType, size: file.size }),
        {}
      );
      expect(resolvedHosts).toEqual([remoteHost]);
      expect(await uploadAttachment.mock.calls[0][1].bytes()).toEqual(await file.bytes());

      const result = await controller.call('attachments.download', {
        conversationId: target.conversationId,
        attachmentId: 'attachment-1',
      });
      expect(downloadAttachment).toHaveBeenCalledWith(
        { conversationId: target.conversationId, attachmentId: 'attachment-1' },
        {}
      );
      expect(isDownloadFileOpenResult(result)).toBe(true);
      if (!isDownloadFileOpenResult(result)) throw new Error('Expected a download result');
      const chunks: Uint8Array[] = [];
      for await (const chunk of result.data.source as AsyncIterable<Uint8Array>) {
        chunks.push(chunk);
      }
      expect(chunks).toEqual([new Uint8Array([1, 2, 3])]);

      const cancelled = await controller.call('attachments.download', {
        conversationId: target.conversationId,
        attachmentId: 'attachment-1',
      });
      if (!isDownloadFileOpenResult(cancelled)) throw new Error('Expected a download result');
      const iterator = (cancelled.data.source as AsyncIterable<Uint8Array>)[Symbol.asyncIterator]();
      await iterator.return?.();
    }
  );

  it('resolves the client for each attached ACP session state', async () => {
    const source: LiveSource = {
      snapshot: async () => ({
        generation: 1,
        sequence: 0,
        timestamp: 0,
        data: { lifecycle: 'active' },
      }),
      subscribe: () => () => {},
    };
    const state = vi.fn(() => ({ asLiveSource: () => source }));
    const controller = setupController({
      client: { acp: { session: { state } } },
    });
    const topic = encodeTopic(conversationsContract.acp.session.states.state.id, {
      conversationId: target.conversationId,
    });

    const lease = controller.acquireLive(topic);
    expect(lease).not.toBeNull();
    await expect(lease?.ready()).resolves.toBe(source);

    await lease?.release();
  });

  it('forwards aggregate ACP sessions through the host encoded in the desktop key', async () => {
    const remoteHost = hostRef('remote', 'ssh-1');
    const resolvedHosts: HostRef[] = [];
    const source: LiveSource = {
      snapshot: async () => ({ generation: 1, sequence: 0, timestamp: 0, data: {} }),
      subscribe: () => () => {},
    };
    const state = vi.fn(() => ({ asLiveSource: () => source }));
    const controller = setupController({
      client: { acp: { sessions: { state } } },
      resolvedHosts,
    });
    const topic = encodeTopic(conversationsContract.acp.sessions.states.list.id, {
      host: formatHostRef(remoteHost),
      projectId: target.projectId,
    });

    const lease = controller.acquireLive(topic);
    await expect(lease?.ready()).resolves.toBe(source);

    expect(resolvedHosts).toEqual([remoteHost]);
    expect(state).toHaveBeenCalledWith(undefined, 'list');
    await lease?.release();
  });

  it('forwards aggregate TUI sessions through the host encoded in the desktop key', async () => {
    const remoteHost = hostRef('remote', 'ssh-2');
    const resolvedHosts: HostRef[] = [];
    const source: LiveSource = {
      snapshot: async () => ({ generation: 1, sequence: 0, timestamp: 0, data: {} }),
      subscribe: () => () => {},
    };
    const state = vi.fn(() => ({ asLiveSource: () => source }));
    const controller = setupController({
      client: { tuiAgents: { sessions: { state } } },
      resolvedHosts,
    });
    const topic = encodeTopic(conversationsContract.tui.sessions.states.list.id, {
      host: formatHostRef(remoteHost),
      projectId: target.projectId,
    });

    const lease = controller.acquireLive(topic);
    await expect(lease?.ready()).resolves.toBe(source);

    expect(resolvedHosts).toEqual([remoteHost]);
    expect(state).toHaveBeenCalledWith(undefined, 'list');
    await lease?.release();
  });

  it('returns RuntimeResolveError from fallible conversation procedures and downloads', async () => {
    const resolveError: RuntimeResolveError = {
      type: 'host-unavailable',
      host: LOCAL_HOST_REF,
      reason: 'runtime-unavailable',
      message: 'Runtime unavailable',
    };
    const controller = setupController({
      client: {},
      runtimeError: resolveError,
    });

    await expect(
      controller.call('acp.loadHistory', {
        conversationId: target.conversationId,
        limit: 50,
      })
    ).resolves.toEqual(err(resolveError));
    await expect(
      controller.call('attachments.download', {
        conversationId: target.conversationId,
        attachmentId: 'attachment-1',
      })
    ).resolves.toEqual(err(resolveError));
  });

  it('requires effective project attachment before live conversation calls', async () => {
    const resolvedHosts: HostRef[] = [];
    const attachmentError = {
      type: 'project-missing' as const,
      projectId: target.projectId,
    };
    const controller = setupController({
      client: {},
      attachmentError,
      resolvedHosts,
    });

    await expect(
      controller.call('acp.sendPrompt', {
        conversationId: target.conversationId,
        promptId: '00000000-0000-4000-8000-000000000001',
        prompt: { text: 'hello' },
      })
    ).resolves.toEqual(err(attachmentError));
    await expect(
      controller.call('dehydrateConversation', {
        projectId: target.projectId,
        taskId: target.taskId,
        conversationId: target.conversationId,
      })
    ).resolves.toEqual(err(attachmentError));
    const topic = encodeTopic(conversationsContract.acp.sessions.states.list.id, {
      host: formatHostRef(LOCAL_HOST_REF),
      projectId: target.projectId,
    });
    const lease = controller.acquireLive(topic);
    await expect(lease?.ready()).rejects.toThrow('project-missing');
    await lease?.release();
    expect(resolvedHosts).toEqual([]);
  });
});

function setupController(options: {
  client: object;
  resolveTarget?: CreateConversationsWireControllerOptions['resolveTarget'];
  beforeRuntime?: () => Promise<void>;
  projects?: CreateConversationsWireControllerOptions['projects'];
  host?: HostRef;
  conversationType?: 'acp' | 'pty';
  runtimeError?: RuntimeResolveError;
  attachmentError?: { type: 'project-missing'; projectId: string };
  resolvedHosts?: HostRef[];
  acpInput?: object;
  localUpdates?: {
    recordWorkStarted?(projectId: string, taskId: string): Promise<() => void>;
    recordInputSubmitted?(projectId: string, taskId: string): Promise<() => void>;
  };
  logger?: { warn: (...args: unknown[]) => void };
  hooks?: Partial<{
    persistAcpConfigOption: (
      target: TestRuntimeTarget,
      key: 'model' | 'modeId' | 'effort' | 'collaborationMode',
      value: string | null
    ) => Promise<void>;
    recordTuiInput: (target: TestRuntimeTarget) => Promise<void>;
  }>;
}) {
  const attached = {} as never;
  const hooks = {
    persistAcpConfigOption: async () => {},
    recordTuiInput: async () => {},
    ...options.hooks,
  };
  return createConversationsWireController({
    terminalFileSources: { prepare: vi.fn() },
    db: {} as never,
    logger: (options.logger ?? { warn: vi.fn() }) as never,
    runtimes: {
      client: async (host: HostRef) => {
        options.resolvedHosts?.push(host);
        await options.beforeRuntime?.();
        return options.runtimeError ? err(options.runtimeError) : ok(options.client);
      },
    } as never,
    workspaceIdentity: {} as never,
    sessionLaunchContexts: {} as never,
    telemetry: { capture: vi.fn() } as never,
    projects: options.projects ?? {
      requireAttached: vi.fn(() =>
        options.attachmentError ? err(options.attachmentError) : ok(attached)
      ),
    },
    taskSessions: { getTask: vi.fn() },
    withCompensation: async ({ action }) => action(),
    hostIsReachable: () => true,
    localUpdates: options.localUpdates as never,
    resolveTarget:
      options.resolveTarget ??
      (async () => ({
        ...target,
        host: options.host ?? target.host,
        conversationType: options.conversationType ?? target.conversationType,
        acpInput: (options.acpInput ?? target.acpInput) as typeof target.acpInput,
      })),
    hooks,
  });
}

function fakeWireFile(): WireFile {
  const data = new Uint8Array([1, 2, 3]);
  return {
    name: 'image.png',
    mimeType: 'image/png',
    size: data.byteLength,
    stream: async function* () {
      yield data;
    },
    bytes: async () => data,
    file: async () => ({
      name: 'image.png',
      mimeType: 'image/png',
      size: data.byteLength,
      stream: async function* () {
        yield data;
      },
    }),
    cancel: () => {},
  };
}

describe('moveClaudeAccount', () => {
  function controllerWith(claudeAccountMoves?: { move: ReturnType<typeof vi.fn> }) {
    return createConversationsWireController({
      terminalFileSources: { prepare: vi.fn() },
      db: {} as never,
      logger: { warn: vi.fn() } as never,
      runtimes: { client: vi.fn() } as never,
      workspaceIdentity: {} as never,
      sessionLaunchContexts: {} as never,
      telemetry: { capture: vi.fn() } as never,
      projects: { requireAttached: vi.fn(() => ok({} as never)) },
      taskSessions: { getTask: vi.fn() },
      withCompensation: async ({ action }) => action(),
      hostIsReachable: () => true,
      ...(claudeAccountMoves ? { claudeAccountMoves: claudeAccountMoves as never } : {}),
    });
  }

  it('hands the move to the shared mover as a manual move', async () => {
    const moved = ok({
      conversationId: 'conversation-1',
      fromAccountId: 'primary',
      toAccountId: 'account-1',
      restarted: true,
      followUp: 'none',
    });
    const move = vi.fn(async () => moved);

    await expect(
      controllerWith({ move }).call('moveClaudeAccount', {
        conversationId: 'conversation-1',
        accountId: 'account-1',
      })
    ).resolves.toEqual(moved);
    expect(move).toHaveBeenCalledWith({
      conversationId: 'conversation-1',
      accountId: 'account-1',
      reason: 'manual',
    });
  });

  it('refuses where accounts are not wired', async () => {
    await expect(
      controllerWith().call('moveClaudeAccount', {
        conversationId: 'conversation-1',
        accountId: 'account-1',
      })
    ).resolves.toEqual(
      err({ type: 'unsupported', message: 'Claude accounts are not available here' })
    );
  });
});

describe('moveCodexAccount', () => {
  function controllerWith(codexAccountMoves?: Pick<CodexAccountMover, 'move'>) {
    return createConversationsWireController({
      terminalFileSources: { prepare: vi.fn() },
      db: {} as never,
      logger: { warn: vi.fn() } as never,
      runtimes: { client: vi.fn() } as never,
      workspaceIdentity: {} as never,
      sessionLaunchContexts: {} as never,
      telemetry: { capture: vi.fn() } as never,
      projects: { requireAttached: vi.fn(() => ok({} as never)) },
      taskSessions: { getTask: vi.fn() },
      withCompensation: async ({ action }) => action(),
      hostIsReachable: () => true,
      ...(codexAccountMoves ? { codexAccountMoves } : {}),
    });
  }

  function codexMover(providerId: string) {
    const restart = vi.fn(async () => ok() as Result<void, string>);
    const mover = createCodexAccountMover({
      load: async () => ({
        conversationId: 'conversation-1',
        projectId: 'project-1',
        taskId: 'task-1',
        providerId,
        type: 'pty',
        host: LOCAL_HOST_REF,
        recordedAccountId: undefined,
        sessionId: 'thread-1',
        automationRun: false,
        inWsl: false,
      }),
      accounts: {
        list: async () => ({
          accounts: [
            { id: 'primary', label: 'primary', kind: 'primary', loggedIn: true },
            { id: 'codex-1', label: 'work', kind: 'extra', loggedIn: true },
          ],
          defaultAccountId: 'primary',
        }),
        resolveAccountId: async (explicit) => explicit ?? 'primary',
      },
      writeAccount: async () => ok(),
      session: {
        available: async () => ok(),
        isRunning: async () => true,
        restart,
        sendPrompt: async () => ok(),
      },
      logger: { info: vi.fn(), warn: vi.fn() },
    });
    return { mover, restart };
  }

  it('moves a running Codex conversation and resumes it on the new account', async () => {
    const { mover, restart } = codexMover('codex');

    await expect(
      controllerWith(mover).call('moveCodexAccount', {
        conversationId: 'conversation-1',
        accountId: 'codex-1',
      })
    ).resolves.toEqual(
      ok({
        conversationId: 'conversation-1',
        fromAccountId: 'primary',
        toAccountId: 'codex-1',
        restarted: true,
        followUp: 'none',
      })
    );
    expect(restart).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'thread-1' }),
      'codex-1',
      'restart'
    );
  });

  it('refuses a conversation of another provider', async () => {
    const { mover, restart } = codexMover('claude');

    await expect(
      controllerWith(mover).call('moveCodexAccount', {
        conversationId: 'conversation-1',
        accountId: 'codex-1',
      })
    ).resolves.toEqual(err({ type: 'not-codex-conversation' }));
    expect(restart).not.toHaveBeenCalled();
  });

  it('refuses where accounts are not wired', async () => {
    await expect(
      controllerWith().call('moveCodexAccount', {
        conversationId: 'conversation-1',
        accountId: 'codex-1',
      })
    ).resolves.toEqual(
      err({ type: 'unsupported', message: 'ChatGPT accounts are not available here' })
    );
  });
});

describe('moveOmpAccount', () => {
  const plus = 'a'.repeat(64);

  function controllerWith(ompAccountMoves?: Pick<OmpAccountMover, 'move'>) {
    return createConversationsWireController({
      terminalFileSources: { prepare: vi.fn() },
      db: {} as never,
      logger: { warn: vi.fn() } as never,
      runtimes: { client: vi.fn() } as never,
      workspaceIdentity: {} as never,
      sessionLaunchContexts: {} as never,
      telemetry: { capture: vi.fn() } as never,
      projects: { requireAttached: vi.fn(() => ok({} as never)) },
      taskSessions: { getTask: vi.fn() },
      withCompensation: async ({ action }) => action(),
      hostIsReachable: () => true,
      ...(ompAccountMoves ? { ompAccountMoves } : {}),
    });
  }

  function ompMover(providerId: string) {
    const restart = vi.fn(async () => ok() as Result<void, string>);
    const mover = createOmpAccountMover({
      load: async () => ({
        conversationId: 'conversation-1',
        projectId: 'project-1',
        taskId: 'task-1',
        providerId,
        type: 'pty',
        host: LOCAL_HOST_REF,
        recordedAccountId: undefined,
        sessionId: '/home/user/.omp/agent/sessions/x/1_session.jsonl',
        automationRun: false,
        inWsl: false,
      }),
      accounts: {
        list: async () => ({
          accounts: [
            { id: 'primary', label: 'Automatic', kind: 'primary', loggedIn: true },
            { id: plus, label: 'plus', kind: 'extra', loggedIn: true },
          ],
          defaultAccountId: 'primary',
        }),
        resolveAccountId: async (explicit) => explicit ?? 'primary',
      },
      writeAccount: async () => ok(),
      session: {
        available: async () => ok(),
        isRunning: async () => true,
        restart,
        sendPrompt: async () => ok(),
      },
      logger: { info: vi.fn(), warn: vi.fn() },
    });
    return { mover, restart };
  }

  it('moves a running Oh My Pi conversation and resumes its session file', async () => {
    const { mover, restart } = ompMover('oh-my-pi');

    await expect(
      controllerWith(mover).call('moveOmpAccount', {
        conversationId: 'conversation-1',
        accountId: plus,
      })
    ).resolves.toEqual(
      ok({
        conversationId: 'conversation-1',
        fromAccountId: 'primary',
        toAccountId: plus,
        restarted: true,
        followUp: 'none',
      })
    );
    expect(restart).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: '/home/user/.omp/agent/sessions/x/1_session.jsonl' }),
      plus,
      'restart'
    );
  });

  it('refuses a conversation of another provider', async () => {
    const { mover, restart } = ompMover('codex');

    await expect(
      controllerWith(mover).call('moveOmpAccount', {
        conversationId: 'conversation-1',
        accountId: plus,
      })
    ).resolves.toEqual(err({ type: 'not-omp-conversation' }));
    expect(restart).not.toHaveBeenCalled();
  });

  it('refuses where accounts are not wired', async () => {
    await expect(
      controllerWith().call('moveOmpAccount', {
        conversationId: 'conversation-1',
        accountId: plus,
      })
    ).resolves.toEqual(
      err({ type: 'unsupported', message: 'Oh My Pi accounts are not available here' })
    );
  });
});
