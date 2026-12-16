import { z } from 'zod';
import { gitCredentialsSessionSpecSchema } from '#primitives/git-credentials/api';
import { tuiEffortIdSchema } from '#services/session-start/api';
import { runtimeUnavailableErrorSchema } from '#workspace-server/shared/schemas';

export const tuiAgentStartInputSchema = z.object({
  /** Logical session key — used as the PTY registry key and emitted on events. */
  conversationId: z.string(),
  providerId: z.string(),
  cwd: z.string(),
  /** Provider-native session id; drives resume routing per provider. */
  sessionId: z.string().nullable(),
  /**
   * Emdash-chosen resume handle for fresh spawns (spec §3.1, emdash-chosen regime): the
   * caller's convention for resuming this session when no provider-native id is captured.
   * Reported to the conversation index as the spawned session's provider session id.
   */
  chosenSessionId: z.string().nullable().optional(),
  model: z.string().nullable(),
  /**
   * Reasoning effort id passed to the provider CLI's effort flag (for example Claude's
   * `--effort high`). Absent or null: no flag, the CLI's own default.
   */
  effort: tuiEffortIdSchema.nullable().optional(),
  initialPrompt: z.string().optional(),
  autoApprove: z.boolean().optional(),
  trustWorkspace: z.boolean().optional(),
  extraArgs: z.array(z.string()).optional(),
  providerVars: z.record(z.string(), z.string()).optional(),
  /**
   * Variables removed from this session's environment after every layer is merged, so an
   * inherited value cannot reach the agent (for example an API key that would outrank the
   * sign-in this session is meant to use).
   */
  unsetEnv: z.array(z.string()).optional(),
  /**
   * Per-session git credential behavior, resolved desktop-side from project
   * settings (spec: github-git-settings §4). Absent = native behavior.
   */
  gitCredentials: gitCredentialsSessionSpecSchema.optional(),
  cols: z.number().int(),
  rows: z.number().int(),
  shellSetup: z.string().optional(),
  tmux: z.object({ identity: z.string().min(1) }).optional(),
  /**
   * Run the agent inside WSL2 when the host is Windows and its default distro has the CLI;
   * otherwise it runs natively. `configRoot` names the agent's configuration directory (the
   * variable that overrides it, and its name under the home directory), so hooks can be
   * installed where the agent inside the distro reads them.
   */
  wsl: z
    .object({
      configRoot: z.object({ env: z.string().min(1), directory: z.string().min(1) }).optional(),
      /**
       * What replaces `providerVars` and `unsetEnv` when the session ends up starting natively
       * after all (no distro has the CLI). For variables that only make sense on this
       * computer, such as a Windows configuration directory, which the caller cannot apply
       * itself because only the runtime knows where the session really runs.
       */
      native: z
        .object({
          providerVars: z.record(z.string(), z.string()).optional(),
          unsetEnv: z.array(z.string()).optional(),
        })
        .optional(),
    })
    .optional(),
  /**
   * Loopback MCP servers for this session only (Maestro's browser tools and conductor requests).
   * Tokens are not part of the input: each server names the `providerVars` entry holding it.
   */
  sessionMcp: z
    .object({
      configPath: z.string(),
      servers: z.array(
        z.object({
          name: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
          url: z.string().url(),
          tokenEnvVar: z.string().regex(/^[A-Z_][A-Z0-9_]*$/),
        })
      ),
    })
    .optional(),
});

export type TuiAgentStartInput = z.infer<typeof tuiAgentStartInputSchema>;

export const tuiStartOutcomeSchema = z.enum(['started', 'attached']);

export type TuiStartOutcome = z.infer<typeof tuiStartOutcomeSchema>;

export const tuiResumeOutcomeSchema = z.enum(['resumed', 'attached', 'fresh-fallback']);

export type TuiResumeOutcome = z.infer<typeof tuiResumeOutcomeSchema>;

export const tuiOutputEventSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('chunk'),
    data: z.string(),
    /** Monotonic byte offset of the first byte of this chunk in the full output log. */
    offset: z.number().int(),
  }),
  z.object({
    kind: z.literal('reset'),
    /** Full retained ring-buffer content, delivered when the requested offset is stale. */
    data: z.string(),
    offset: z.number().int(),
  }),
  z.object({
    kind: z.literal('exit'),
    exitCode: z.number().int().nullable(),
    signal: z.union([z.number().int(), z.string()]).optional(),
  }),
]);

export type TuiOutputEvent = z.infer<typeof tuiOutputEventSchema>;

export const tuiSessionResumeStateSchema = z.object({
  requested: z.boolean(),
  outcome: z.enum(['pending', 'resumed', 'fresh-fallback']),
  reason: z.string().optional(),
});

export type TuiSessionResumeState = z.infer<typeof tuiSessionResumeStateSchema>;

/** A delayed Enter also needs the unbroken input sequence of its paste. */
export const tuiInputGuardSchema = z.object({
  sessionStartedAt: z.number().int(),
  promptId: z.string().uuid().optional(),
});
export type TuiInputGuard = z.infer<typeof tuiInputGuardSchema>;

export const tuiSessionStateSchema = z.object({
  conversationId: z.string(),
  providerId: z.string().optional(),
  cwd: z.string().optional(),
  /** Provider-native session id, published from the provider hook stream. */
  sessionId: z.string().nullable(),
  status: z.enum(['starting', 'running', 'exited']),
  pid: z.number().int().optional(),
  cols: z.number().int(),
  rows: z.number().int(),
  isRemote: z.boolean().optional(),
  title: z.string().optional(),
  resume: tuiSessionResumeStateSchema.nullable(),
  /** Older runtimes ignore sendInput.guard; never use guarded delivery unless advertised. */
  guardedInput: z.literal(true).optional(),
  /** Unix ms timestamp when the session was started. */
  startedAt: z.number().int(),
  /**
   * Unix ms when the agent last reported its session as started (a session-start hook), which
   * it does once it has loaded, also when it resumed under the same id. Absent until then.
   */
  sessionReportedAt: z.number().int().optional(),
  lastInputAt: z.number().int().optional(),
  lastOutputAt: z.number().int().optional(),
  exit: z
    .object({
      exitCode: z.number().int().nullable(),
      signal: z.union([z.number().int(), z.string()]).optional(),
    })
    .optional(),
});

export type TuiSessionState = z.infer<typeof tuiSessionStateSchema>;

export const tuiSessionListSchema = z.record(z.string(), tuiSessionStateSchema);

export type TuiSessionList = z.infer<typeof tuiSessionListSchema>;

/**
 * A dev server an agent session started itself: a loopback socket answering HTTP whose owning
 * process is the session's process or one of its descendants. Found by watching the process
 * tree, since such a server often runs in the background and prints into no Maestro terminal.
 */
export const tuiAgentDevServerSchema = z.object({
  conversationId: z.string(),
  /** The session's working directory, which names its workspace. */
  cwd: z.string(),
  protocol: z.enum(['http:', 'https:']),
  host: z.enum(['localhost', '127.0.0.1', '::1']),
  port: z.number().int().min(1).max(65535),
  urlPath: z.string(),
  /** The process that owns the listening socket. */
  pid: z.number().int(),
  detectedAt: z.number().int(),
});

export type TuiAgentDevServer = z.infer<typeof tuiAgentDevServerSchema>;

export const tuiAgentDevServerListSchema = z.record(z.string(), tuiAgentDevServerSchema);

export type TuiAgentDevServerList = z.infer<typeof tuiAgentDevServerListSchema>;

export const tuiAgentStateStatusSchema = z.enum([
  'idle',
  'working',
  'awaiting-input',
  'error',
  'completed',
]);

export type TuiAgentStateStatus = z.infer<typeof tuiAgentStateStatusSchema>;

export const tuiNotificationTypeSchema = z.enum([
  'permission_prompt',
  'idle_prompt',
  'auth_success',
  'elicitation_dialog',
]);

export type TuiNotificationType = z.infer<typeof tuiNotificationTypeSchema>;

/** Notification types that require explicit user attention before the agent can continue. */
export const ATTENTION_NOTIFICATION_TYPES: ReadonlySet<TuiNotificationType> = new Set([
  'permission_prompt',
  'idle_prompt',
  'elicitation_dialog',
]);

export function isAttentionNotification(
  nt: TuiNotificationType | undefined
): nt is TuiNotificationType {
  return nt != null && ATTENTION_NOTIFICATION_TYPES.has(nt);
}

/** Whether a reply ends by asking something: its last sentence ends in a question mark. */
export function endsInQuestion(reply: string): boolean {
  // Closing quotes, brackets and Markdown emphasis may follow the mark.
  const text = reply.replace(/[\s*_`"'”’)\]]+$/u, '');
  return text.endsWith('?') || text.endsWith('？');
}

/**
 * A sub-agent running inside the agent's session. Lenient on purpose (no length limits): one bad
 * entry must not fail the parse of every agent's state; producers bound and redact the label.
 */
export const tuiSubAgentSchema = z.object({
  /** The provider's id for the sub-agent, stable while it runs. */
  id: z.string(),
  /** What it is doing, in a few words (its task, else its type); redacted and bounded. */
  label: z.string(),
  /** Its type, such as "Explore", when the provider reports one. */
  agentType: z.string().optional(),
  /** Unix ms when it was first seen running. */
  startedAt: z.number(),
});

export type TuiSubAgent = z.infer<typeof tuiSubAgentSchema>;

export const tuiAgentStateSchema = z.object({
  conversationId: z.string(),
  providerId: z.string().optional(),
  status: tuiAgentStateStatusSchema,
  source: z.enum(['hook', 'input']).optional(),
  notificationType: tuiNotificationTypeSchema.optional(),
  title: z.string().optional(),
  message: z.string().optional(),
  lastAssistantMessage: z.string().optional(),
  /**
   * Set on `working` when the provider's turn ended but background work it launched (a shell,
   * a subagent, a scheduled wakeup) is still in flight and will wake the session.
   */
  awaitingBackgroundWork: z.boolean().optional(),
  /**
   * How many subagents (delegated work that reports back) the agent is waiting on, while
   * `working`; absent for none. Unlike other background work, they hold through any turn.
   */
  backgroundAgents: z.number().int().positive().optional(),
  /**
   * The sub-agents running inside the session right now, oldest first: foreground ones within a
   * turn as well as background ones. Absent for none, and for providers that do not report them.
   * A change to it alone is the same turn going on: `updatedAt` keeps the last status change.
   */
  subAgents: z.array(tuiSubAgentSchema).optional(),
  updatedAt: z.number().int(),
});

export type TuiAgentState = z.infer<typeof tuiAgentStateSchema>;

export const tuiAgentStateListSchema = z.record(z.string(), tuiAgentStateSchema);

export type TuiAgentStateList = z.infer<typeof tuiAgentStateListSchema>;

export const persistedTuiAgentStartInputSchema = tuiAgentStartInputSchema.extend({
  lastAgentState: tuiAgentStateSchema.optional(),
  tmuxSessionName: z.string().optional(),
});

export type PersistedTuiAgentStartInput = z.infer<typeof persistedTuiAgentStartInputSchema>;

export const tuiUnknownProviderErrorSchema = z.object({
  type: z.literal('unknown-provider'),
  providerId: z.string(),
});
/** Provider plugin has no TUI prompt capability. */
export const tuiNoCommandErrorSchema = z.object({
  type: z.literal('no-command'),
  providerId: z.string(),
});
export const tuiNotFoundErrorSchema = z.object({
  type: z.literal('not-found'),
  conversationId: z.string(),
});
export const tuiSpawnFailedErrorSchema = z.object({
  type: z.literal('spawn-failed'),
  conversationId: z.string(),
  message: z.string(),
});

export const tuiStartErrorSchema = z.discriminatedUnion('type', [
  tuiUnknownProviderErrorSchema,
  tuiNoCommandErrorSchema,
  tuiSpawnFailedErrorSchema,
  runtimeUnavailableErrorSchema,
]);
export const tuiResumeErrorSchema = tuiStartErrorSchema;
export const tuiSessionControlErrorSchema = runtimeUnavailableErrorSchema;
export const tuiInputErrorSchema = z.discriminatedUnion('type', [
  tuiNotFoundErrorSchema,
  runtimeUnavailableErrorSchema,
]);
export const tuiAgentErrorSchema = z.discriminatedUnion('type', [
  tuiUnknownProviderErrorSchema,
  tuiNoCommandErrorSchema,
  tuiNotFoundErrorSchema,
  tuiSpawnFailedErrorSchema,
  runtimeUnavailableErrorSchema,
]);

export type TuiAgentError = z.infer<typeof tuiAgentErrorSchema>;
export type TuiStartError = z.infer<typeof tuiStartErrorSchema>;
export type TuiResumeError = z.infer<typeof tuiResumeErrorSchema>;
export type TuiSessionControlError = z.infer<typeof tuiSessionControlErrorSchema>;
export type TuiInputError = z.infer<typeof tuiInputErrorSchema>;
