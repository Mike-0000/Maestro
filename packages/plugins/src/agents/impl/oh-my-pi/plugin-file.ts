export const OH_MY_PI_EXTENSION_CONTENT = `\
import type { ExtensionAPI } from '@oh-my-pi/pi-coding-agent';

async function notifyEmdash(
  eventType: 'start' | 'stop' | 'error' | 'notification' | 'session',
  body: Record<string, unknown> = {}
) {
  const port = process.env.EMDASH_HOOK_PORT;
  const token = process.env.EMDASH_HOOK_NONCE ?? process.env.EMDASH_HOOK_TOKEN;
  const ptyId = process.env.EMDASH_PTY_ID;

  if (!port || !token || !ptyId) return;

  try {
    await fetch(\`http://127.0.0.1:\${port}/hook\`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Emdash-Token': token,
        'X-Emdash-Pty-Id': ptyId,
        'X-Emdash-Event-Type': eventType,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(2000),
    });
  } catch {
    // Emdash may not be running when omp is launched directly; ignore hook failures.
  }
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  return 'Oh My Pi exited with an error';
}

type HookContext = {
  hasUI?: boolean;
  agent?: { kind?: string };
  sessionManager?: {
    getSessionFile?: () => string | null | undefined;
    getHeader?: () => { forkTrigger?: string } | null | undefined;
  };
};

// omp runs task subagents (and its advisor) inside the same process, with this extension loaded
// into each of their sessions. Only the root session speaks for the Maestro conversation: a
// subagent's turn end is not the conversation's, and its session file must never replace the
// root's as the session Maestro resumes.
function isSubagent(ctx: HookContext | undefined): boolean {
  const kind = ctx?.agent?.kind;
  if (kind === 'sub') return true;
  if (kind === 'main') return false;
  try {
    if (ctx?.sessionManager?.getHeader?.()?.forkTrigger === 'task') return true;
  } catch {
    // An older session manager without a readable header: fall back to the UI flag.
  }
  return ctx?.hasUI === false;
}

type MessagePart = { type?: unknown; text?: unknown };
type AgentMessage = { role?: unknown; content?: unknown };

/** The text of the turn's last assistant message, when it has any. */
function lastAssistantText(messages: unknown): string | undefined {
  if (!Array.isArray(messages)) return undefined;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index] as AgentMessage | null | undefined;
    if (!message || message.role !== 'assistant') continue;
    const { content } = message;
    const text =
      typeof content === 'string'
        ? content
        : Array.isArray(content)
          ? (content as MessagePart[])
              .filter((part) => part?.type === 'text' && typeof part.text === 'string')
              .map((part) => part.text as string)
              .join('\\n\\n')
          : '';
    return text.trim() ? text : undefined;
  }
  return undefined;
}

// One stop per root turn: set when the stop is posted, cleared when the root starts a turn.
let stopNotified = false;

async function notifyStopOnce(message: string, reply?: string) {
  if (stopNotified) return;
  stopNotified = true;
  await notifyEmdash('stop', reply ? { message, last_assistant_message: reply } : { message });
}

let processHandlersInstalled = false;

export default function (pi: ExtensionAPI) {
  pi.on('session_start', async (_event, ctx) => {
    if (isSubagent(ctx)) return;
    const sessionFile = ctx.sessionManager?.getSessionFile?.();
    if (!sessionFile) return;
    await notifyEmdash('session', { providerSessionId: sessionFile });
  });

  pi.on('agent_start', async (_event, ctx) => {
    if (isSubagent(ctx)) return;
    stopNotified = false;
    await notifyEmdash('start');
  });

  // omp raises session_stop for the root session only, just before a turn would end; background
  // work can still hold the turn open after it, so the stop itself comes from agent_end.
  pi.on('session_stop', async (event, ctx) => {
    if (isSubagent(ctx)) return;
    if (typeof event.session_file === 'string' && event.session_file.trim()) {
      await notifyEmdash('session', { providerSessionId: event.session_file });
    }
  });

  pi.on('agent_end', async (event, ctx) => {
    if (isSubagent(ctx)) return;
    // A paused turn (waiting on async jobs) resumes on its own and ends with a later agent_end.
    if ((event as { willContinue?: boolean }).willContinue) return;
    await notifyStopOnce('Task completed', lastAssistantText(event.messages));
  });

  pi.on('session_shutdown', async (_event, ctx) => {
    if (isSubagent(ctx)) return;
    await notifyStopOnce('Session ended');
  });

  // The factory runs again for every subagent session in this process; listen once.
  if (processHandlersInstalled) return;
  processHandlersInstalled = true;

  process.once('uncaughtException', (error) => {
    void notifyEmdash('error', { message: errorMessage(error) });
  });

  process.once('unhandledRejection', (reason) => {
    void notifyEmdash('error', { message: errorMessage(reason) });
  });
}
`;
