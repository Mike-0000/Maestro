import { resourceUriSchema } from '@emdash/core/primitives/path/api';
import { defineContract, eventStream, fallible, procedure } from '@emdash/wire/rpc';
import { z } from 'zod';

const editorBufferKeySchema = z.object({ uri: resourceUriSchema });

export const editorDomain = 'editor' as const;

/**
 * A file the developer is asked to edit: the workspace it was checked against and its canonical
 * path. Agents ask for it through their session's `open_file` tool; the conductor checks a path
 * with `checkFile` before it opens one.
 */
export const workspaceFileSchema = z.object({
  projectId: z.string().min(1),
  /** The workspace the file belongs to: the agent's working directory. */
  workspaceId: z.string().min(1),
  taskId: z.string().min(1),
  /**
   * Absolute path in the workspace registry's spelling: symlinks inside the workspace are
   * resolved, but the workspace or project folder keeps the path it was recorded with.
   */
  path: z.string().min(1),
  title: z.string().min(1),
});
export type WorkspaceFile = z.infer<typeof workspaceFileSchema>;

export const workspaceFileAccessErrorSchema = z.object({
  code: z.enum([
    'invalid-path',
    'outside-roots',
    'not-found',
    'not-a-file',
    'too-large',
    'binary',
    'unknown-workspace',
    'unreadable',
    'create-failed',
  ]),
  /** A full sentence: shown to the developer and returned to the agent. */
  message: z.string(),
});
export type WorkspaceFileAccessError = z.infer<typeof workspaceFileAccessErrorSchema>;

/** An agent's `open_file` call (or the conductor's), on its way to the window. */
export const fileOpenRequestSchema = z.object({
  id: z.string(),
  at: z.string(),
  /** The conversation whose agent asked; the editor opens beside it. Absent when the conductor asked. */
  conversationId: z.string().optional(),
  file: workspaceFileSchema,
  /** Open the editor now. False: offer the file and let the developer open it. */
  present: z.boolean(),
  /** 1-based line to put the cursor on. */
  line: z.number().int().positive().optional(),
});
export type FileOpenRequest = z.infer<typeof fileOpenRequestSchema>;

export const fileOpenAckSchema = z.object({
  outcome: z.enum(['opened', 'offered', 'failed']),
  /** Returned to the agent as the tool result. */
  message: z.string(),
});
export type FileOpenAck = z.infer<typeof fileOpenAckSchema>;

// File content, fs one-shots, trees, and mutations live in the `files` domain keyed by
// ResourceUri (spec §8). The editor domain owns the crash-recovery buffer store and the requests
// to put a workspace file in front of the developer.
export const editorContract = defineContract({
  saveBuffer: procedure({
    input: editorBufferKeySchema.extend({ content: z.string() }),
    output: z.void(),
  }),
  clearBuffer: procedure({
    input: editorBufferKeySchema,
    output: z.void(),
  }),
  // Recovery enumeration: `root` scopes to buffers under that root ResourceUri
  // prefix; omitting it lists every buffer, including files outside any root.
  listBuffers: procedure({
    input: z.object({ root: resourceUriSchema.optional() }),
    output: z.array(z.object({ uri: resourceUriSchema, content: z.string() })),
  }),
  /**
   * Checks that a file may be opened for editing: inside the workspace or project folder, a
   * regular text file. A relative path is read against the workspace folder. With `create`, a
   * missing file is created empty (its folder must exist).
   */
  checkFile: fallible({
    input: z.object({
      projectId: z.string().min(1),
      workspaceId: z.string().min(1),
      path: z.string(),
      create: z.boolean().optional(),
    }),
    data: z.object({ path: z.string(), name: z.string(), created: z.boolean() }),
    error: workspaceFileAccessErrorSchema,
  }),
  /** Files agents ask the window to open for the developer, through their session's MCP tool. */
  openRequests: eventStream({ key: z.void(), event: fileOpenRequestSchema }),
  /** What the window did with a request; the agent's tool call is waiting for it. */
  acknowledgeOpenRequest: procedure({
    input: z.object({ id: z.string(), ack: fileOpenAckSchema }),
    /** False when the tool call stopped waiting: the agent was told nothing happened. */
    output: z.object({ delivered: z.boolean() }),
  }),
});

export type EditorContract = typeof editorContract;
