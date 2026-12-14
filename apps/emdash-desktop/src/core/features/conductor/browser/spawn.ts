import { getAgentsClient } from '@core/features/agents/api/browser/client';
import {
  defaultTitleAvoidance,
  nextDefaultConversationTitle,
} from '@core/features/conversations/api/browser/conversation-title-utils';
import { conversationRegistry } from '@core/features/conversations/api/browser/stores/conversation-registry';
import { PROJECT_LIVE_ACCESS_REQUIRED_MESSAGE } from '@core/features/projects/api/attachments';
import {
  asAvailableProject,
  getProjectHostAccess,
  getProjectManagerStore,
  getProjectStore,
  projectData,
} from '@core/features/projects/api/browser/stores/project-selectors';
import {
  getAppSettingValueSnapshot,
  prefetchAppSettingsKey,
} from '@core/features/settings/api/browser/app-settings-client';
import { getGitRepositoryStore } from '@core/features/source-control/api/browser/stores/source-control-selectors';
import {
  getTaskManagerStore,
  getTaskStore,
} from '@core/features/tasks/api/browser/task-state/task-selectors';
import { forgetDeveloperTyping } from '@core/features/terminals/api/browser/pty/developer-typing';
import {
  agentSupportsInitialPromptDelivery,
  type AgentMetadata,
} from '@core/primitives/agents/api';
import { resolveTaskBranchName, type CreateTaskParams } from '@core/primitives/tasks/api';
import { matchProject, projectMatchError } from '../api/project-match';
import { matchInstalledProvider } from '../api/provider-match';
import { busyInFolderNote, safeTaskName, type SpawnPeer } from '../api/spawn-notes';
import { buildSpawnWorkspaceConfig } from '../api/spawn-workspace';

export type SpawnRequest = {
  projectId: string;
  providerId: string;
  taskName: string;
  prompt: string;
  /** Pre-generated id, so a spoken name can be claimed for the agent before it exists. */
  conversationId?: string;
  /** Agent window title; defaults to the first roster name. */
  title?: string;
  /** Give the agent its own branch and worktree instead of the project directory. */
  worktree?: boolean;
  /** The Claude account a claude agent runs on; the default account when absent. */
  claudeAccountId?: string;
  /** The ChatGPT account a codex agent runs on; the default account when absent. */
  codexAccountId?: string;
  /** The ChatGPT account an oh-my-pi agent prefers; the default account when absent. */
  ompAccountId?: string;
  /** The agents already running, to keep the task name apart from theirs and to flag clashes. */
  peers?: readonly SpawnPeer[];
};

export type SpawnResult = {
  taskId: string;
  conversationId: string;
  promptDeferred: boolean;
  /** The task name used; differs from the request when it would read as another agent's name. */
  taskName: string;
  /** Short facts for the tool result (a renamed task, another agent busy in the folder). */
  notes: string[];
};

let metadataCache: Promise<AgentMetadata[]> | null = null;

export function agentMetadata(): Promise<AgentMetadata[]> {
  metadataCache ??= getAgentsClient()
    .then((client) => client.listMetadata())
    .catch((error: unknown) => {
      metadataCache = null;
      throw error;
    });
  return metadataCache;
}

/**
 * The provider id a loose reference ("Claude", "Claude Code") means among every known provider,
 * installed or not, or the reference itself when none matches (spawnAgentTask then reports it).
 */
export async function resolveProviderId(reference: string): Promise<string> {
  const metadata = await agentMetadata().catch(() => []);
  return matchInstalledProvider(reference, metadata)?.id ?? reference.trim();
}

/** Lowercase kebab-case, ASCII only, for branch names. */
export function slugify(text: string): string {
  const slug = text
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '');
  return slug || 'task';
}

function availableProjects() {
  return [...getProjectManagerStore().projects.values()].filter((project) =>
    asAvailableProject(project)
  );
}

/** Open projects by id and name, `first` (by name) leading when it is open. */
export function openProjects(first?: string): { id: string; name: string }[] {
  const open = availableProjects().map((project) => ({
    id: project.id,
    name: project.name ?? project.id,
  }));
  const lead = open.filter((project) => project.name === first);
  return [...lead, ...open.filter((project) => project.name !== first)];
}

/**
 * The project a spoken reference names, or why it names none. With no reference: the preferred
 * project when it is open, else the first. A reference that matches no open project, or several,
 * is an error to put to the developer, never a silent pick.
 */
export function resolveSpokenProject(
  reference: string | undefined,
  preferredId?: string
): { ok: true; id: string } | { ok: false; reason: string } {
  const available = availableProjects();
  if (available.length === 0) return { ok: false, reason: 'No project is open.' };
  if (reference?.trim()) {
    const named = available.map((project) => ({ id: project.id, name: project.name ?? '' }));
    const match = matchProject(reference, named);
    if (match.kind === 'match') return { ok: true, id: match.id };
    return { ok: false, reason: projectMatchError(reference.trim(), match, named) };
  }
  if (preferredId && available.some((project) => project.id === preferredId)) {
    return { ok: true, id: preferredId };
  }
  const first = available[0];
  return first ? { ok: true, id: first.id } : { ok: false, reason: 'No project is open.' };
}

/** The default project: the preferred one when it is open, else the first open project. */
export function resolveProjectId(preferredId?: string): string | null {
  const result = resolveSpokenProject(undefined, preferredId);
  return result.ok ? result.id : null;
}

/**
 * Creates a task with one agent conversation, exactly like the create-task modal. By default the
 * task uses the project directory itself; with `worktree` it gets a fresh worktree on a new branch
 * from the default branch, published only when a push remote exists.
 */
export async function spawnAgentTask(request: SpawnRequest): Promise<SpawnResult> {
  const taskManager = getTaskManagerStore(request.projectId);
  if (!taskManager) throw new Error('That project is not open.');
  const repository = getGitRepositoryStore(request.projectId);

  if (request.worktree) await prefetchAppSettingsKey('project').catch(() => {});
  // The default branch is unknown until the repository's branches have loaded.
  if (request.worktree && repository && !repository.defaultBranchRef) {
    await repository.resync().catch(() => {});
  }
  const workspaceConfig = buildSpawnWorkspaceConfig(request.worktree, {
    repositoryWorkspaceId: projectData(getProjectStore(request.projectId))?.repositoryWorkspaceId,
    fromBranch: repository?.defaultBranchRef,
    pushBranch: repository?.pushRemote != null,
    ...(repository
      ? {
          branches: {
            defaultName: repository.effectiveGitSettings.defaultBranch.value?.branch ?? null,
            count: repository.branches.length,
            loading: repository.loading,
          },
        }
      : {}),
    branchName: () => {
      const projectSettings = getAppSettingValueSnapshot('project');
      return resolveTaskBranchName({
        rawBranch: slugify(request.taskName),
        branchPrefix: projectSettings?.branchPrefix ?? '',
        suffix: Math.random().toString(36).slice(2, 7),
        appendRandomSuffix: projectSettings?.appendRandomBranchSuffix ?? true,
      });
    },
  });

  const metadata = await agentMetadata();
  // Models and speech name providers loosely ("Claude", "Claude Code"); match id or name in any case.
  const agent = matchInstalledProvider(request.providerId, metadata);
  if (!agent) {
    const known = metadata.map((candidate) => candidate.id).join(', ');
    throw new Error(`Unknown agent provider "${request.providerId}". Known providers: ${known}.`);
  }
  const canDeliverPrompt = agentSupportsInitialPromptDelivery(agent.capabilities);

  const taskId = crypto.randomUUID();
  const conversationId = request.conversationId ?? crypto.randomUUID();
  const prompt = request.prompt.trim();
  const peers = request.peers ?? [];
  const safe = safeTaskName(request.taskName, peers);
  const busy = request.worktree ? null : busyInFolderNote(request.projectId, peers);
  const notes = [safe.note, busy].filter((note): note is string => Boolean(note));
  const params: CreateTaskParams = {
    id: taskId,
    projectId: request.projectId,
    taskConfig: {
      version: '1',
      name: safe.name,
      initialConversation: {
        id: conversationId,
        provider: agent.id,
        title: request.title ?? nextDefaultConversationTitle([], defaultTitleAvoidance()),
        autoApprove: false,
        type: 'pty',
        ...(prompt && canDeliverPrompt ? { initialPrompt: prompt } : {}),
        ...(request.claudeAccountId ? { claudeAccountId: request.claudeAccountId } : {}),
        ...(request.codexAccountId ? { codexAccountId: request.codexAccountId } : {}),
        ...(request.ompAccountId ? { ompAccountId: request.ompAccountId } : {}),
      },
    },
    workspaceConfig,
  };
  await waitForLiveHost(request.projectId);
  try {
    await taskManager.createTask(params);
  } catch (error) {
    // Refused for want of live project access: nothing was created, so there is nothing to wait for.
    if (error instanceof Error && error.message.includes(PROJECT_LIVE_ACCESS_REQUIRED_MESSAGE)) {
      throw new Error(PROJECT_RECONNECTING_MESSAGE, { cause: error });
    }
    // A timed-out createTask call can still have created the task in the main process. Starting
    // that task beats reporting a failure and leaving it idle on the canvas, where a retry would
    // add a second one.
    if (!(await taskWasCreated(request.projectId, taskId))) throw error;
  }
  return {
    taskId,
    conversationId,
    promptDeferred: Boolean(prompt) && !canDeliverPrompt,
    taskName: safe.name,
    notes,
  };
}

export type AddChatRequest = {
  projectId: string;
  taskId: string;
  providerId: string;
  prompt: string;
  /** The chat's name; the next free roster name when absent. */
  title?: string;
  /** The Claude account a claude agent runs on; the default account when absent. */
  claudeAccountId?: string;
  /** The ChatGPT account a codex agent runs on; the default account when absent. */
  codexAccountId?: string;
  /** The ChatGPT account an oh-my-pi agent prefers; the default account when absent. */
  ompAccountId?: string;
  /** Pre-generated id, so a spoken name can be claimed for the agent before it exists. */
  conversationId?: string;
};

export type AddChatResult = {
  conversationId: string;
  title: string;
  providerId: string;
  /** The provider cannot take a prompt at start: it is typed in once the agent is up. */
  promptDeferred: boolean;
};

/**
 * Adds an agent chat to an existing task, the way the task's "New chat" does: a terminal
 * conversation in the task's workspace, with `prompt` as its first message where the provider can
 * start with one. The chat stays inside the task: no new task appears in the sidebar.
 */
export async function addAgentChat(request: AddChatRequest): Promise<AddChatResult> {
  const manager = conversationRegistry.get(request.taskId);
  if (!manager) throw new Error('This task is not loaded, so no chat can be added to it.');
  const metadata = await agentMetadata();
  const agent = matchInstalledProvider(request.providerId, metadata);
  if (!agent) {
    const known = metadata.map((candidate) => candidate.id).join(', ');
    throw new Error(`Unknown agent provider "${request.providerId}". Known providers: ${known}.`);
  }
  const canDeliverPrompt = agentSupportsInitialPromptDelivery(agent.capabilities);
  const prompt = request.prompt.trim();
  const id = request.conversationId ?? crypto.randomUUID();
  const title =
    request.title?.trim() ||
    nextDefaultConversationTitle(
      Array.from(manager.conversations.values(), (conversation) => conversation.data),
      defaultTitleAvoidance()
    );
  await manager.createConversation({
    id,
    projectId: request.projectId,
    taskId: request.taskId,
    provider: agent.id,
    title,
    autoApprove: false,
    type: 'pty',
    ...(prompt && canDeliverPrompt ? { initialPrompt: prompt } : {}),
    ...(request.claudeAccountId ? { claudeAccountId: request.claudeAccountId } : {}),
    ...(request.codexAccountId ? { codexAccountId: request.codexAccountId } : {}),
    ...(request.ompAccountId ? { ompAccountId: request.ompAccountId } : {}),
  });
  return {
    conversationId: id,
    title,
    providerId: agent.id,
    promptDeferred: Boolean(prompt) && !canDeliverPrompt,
  };
}

const START_POLL_MS = 400;
const START_TIMEOUT_MS = 90_000;
const CREATED_CHECK_TIMEOUT_MS = 15_000;
const LIVE_WAIT_MS = 10_000;
const LIVE_POLL_MS = 250;
const PROJECT_RECONNECTING_MESSAGE =
  'The project is reconnecting, so the agent could not be started yet. Try again in a few seconds.';

/**
 * Waits up to `timeoutMs` for the project's host to be live, since a task can only be created
 * then. Returns at once when it is live or the project has no available context.
 */
async function waitForLiveHost(projectId: string, timeoutMs = LIVE_WAIT_MS): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const host = getProjectHostAccess(projectId);
    if (!host || host.state.kind === 'ready' || Date.now() >= deadline) return;
    await new Promise((resolve) => setTimeout(resolve, LIVE_POLL_MS));
  }
}

/** Whether the task list from the main process shows the task, waiting a little for it to arrive. */
async function taskWasCreated(
  projectId: string,
  taskId: string,
  timeoutMs = CREATED_CHECK_TIMEOUT_MS
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const task = getTaskStore(projectId, taskId);
    if (task && task.state !== 'unregistered') return true;
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, START_POLL_MS));
  }
}

/**
 * Starts an agent's terminal session without opening its task view: provisions the task workspace
 * when it is asleep, waits for it and the conversation to load, then hydrates the conversation
 * (which launches or resumes the CLI in the task's workspace). Resolves false if it never becomes ready.
 */
export async function startAgentSession(
  projectId: string,
  taskId: string,
  conversationId: string
): Promise<boolean> {
  const deadline = Date.now() + START_TIMEOUT_MS;
  const initial = getTaskStore(projectId, taskId);
  if (initial && initial.state === 'unprovisioned') {
    void getTaskManagerStore(projectId)?.provisionTask(taskId);
  }
  while (Date.now() < deadline) {
    const task = getTaskStore(projectId, taskId);
    const manager = conversationRegistry.get(taskId);
    if (task?.state === 'provisioned' && manager?.conversations.has(conversationId)) {
      if (manager.isSessionActive(conversationId)) return true;
      // A new session has an empty input: what was typed into the last one is gone.
      forgetDeveloperTyping(conversationId);
      await manager.hydrateConversation(conversationId);
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, START_POLL_MS));
  }
  return false;
}
