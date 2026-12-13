/**
 * The MCP tool an agent calls to open a file in Maestro's editor in front of the developer: a text
 * file so they can type values into it themselves (secrets in `.env.local`, config values), or a
 * file the editor renders (an HTML page, an image, SVG, Markdown, CSV) so they can look at it. The
 * tool lives on the session's `maestro` server, so the caller is the conversation its token was
 * issued for: nothing in the arguments can name another agent, task or project. The tool never
 * returns the file's contents.
 */

export const OPEN_FILE_TOOL_NAME = 'open_file';

const PATH_CHARS = 4096;
const TITLE_CHARS = 80;

/**
 * Raster images the editor shows as a picture, though they are binary. Mirrors `RASTER_EXTS` in
 * api/browser/renderers/fileKind.ts (the editor's own classification; a test keeps them equal),
 * spelled here so the node-side access check needs no browser module.
 */
export const VIEWABLE_IMAGE_EXTENSIONS: ReadonlySet<string> = new Set([
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'ico',
  'bmp',
]);

/** True when the editor shows the file at `path` as an image rather than as text. */
export function isViewableImagePath(path: string): boolean {
  const name = path.split(/[\\/]/).pop() ?? '';
  const dot = name.lastIndexOf('.');
  return dot > 0 && VIEWABLE_IMAGE_EXTENSIONS.has(name.slice(dot + 1).toLowerCase());
}

export type OpenFileArguments = {
  readonly path: string;
  /** Open the editor in front of the developer now. False only offers the file. */
  readonly present: boolean;
  /** Create an empty file when there is none. Its folder must already exist. */
  readonly create: boolean;
  /** 1-based line to put the cursor on. */
  readonly line?: number;
  readonly title?: string;
};

export type ParsedOpenFileArguments =
  | { readonly ok: true; readonly value: OpenFileArguments }
  | { readonly ok: false; readonly error: string };

export function parseOpenFileArguments(args: Record<string, unknown>): ParsedOpenFileArguments {
  const path = typeof args.path === 'string' ? args.path.trim() : '';
  if (!path) {
    return { ok: false, error: 'Pass path: the file to open, absolute or relative.' };
  }
  if (path.length > PATH_CHARS || path.includes('\0')) {
    return { ok: false, error: 'path is not a usable file path.' };
  }
  if (args.present !== undefined && typeof args.present !== 'boolean') {
    return { ok: false, error: 'present must be true or false.' };
  }
  if (args.create !== undefined && typeof args.create !== 'boolean') {
    return { ok: false, error: 'create must be true or false.' };
  }
  if (
    args.line !== undefined &&
    (typeof args.line !== 'number' || !Number.isInteger(args.line) || args.line < 1)
  ) {
    return { ok: false, error: 'line must be a whole number of 1 or more.' };
  }
  const title =
    typeof args.title === 'string' && args.title.trim()
      ? args.title.trim().slice(0, TITLE_CHARS)
      : undefined;
  return {
    ok: true,
    value: {
      path,
      present: args.present !== false,
      create: args.create === true,
      ...(typeof args.line === 'number' ? { line: args.line } : {}),
      ...(title ? { title } : {}),
    },
  };
}

export function openFileToolDefinition(): {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
} {
  return {
    name: OPEN_FILE_TOOL_NAME,
    description: [
      "Open a file from your workspace in Maestro's editor, in a panel beside you in front of the developer. Use it to show the developer a file without the app browser: an HTML page, an image (png, jpg, gif, webp, ico, bmp), SVG, Markdown or CSV opens rendered for them to look at. The chorus-browser tools are only for your task's running app. For a Markdown document to read, show_markdown is the better fit.",
      'Also use it whenever the developer needs to fill in a file by hand, such as API keys and other secrets in .env.local or .env, or config values, instead of asking them to open an editor or an SSH session. Never ask the developer to paste secrets into the chat: open the file with this tool and let them type the values there. Pass create: true to create an empty text file first when it does not exist yet (its folder must already exist), and line to put the cursor on the line to fill in.',
      "The tool does not return the file's contents. When the developer says they saved it, you may read the file if the work needs it, but do not print secret values back into the chat.",
      'Only files inside your working directory or the project folder can be opened: text files, and the images listed above. By default the editor opens right away; pass present: false to only offer the file. The result says whether the file was opened, offered or refused.',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'The file: an absolute path, or one relative to your working directory.',
        },
        line: {
          type: 'integer',
          minimum: 1,
          description: 'The line to put the cursor on, counting from 1.',
        },
        create: {
          type: 'boolean',
          description:
            'true creates an empty text file when there is none. The folder it goes in must already exist.',
        },
        present: {
          type: 'boolean',
          description:
            'Defaults to true, which opens the editor now. false only offers the file to the developer.',
        },
        title: {
          type: 'string',
          description: 'A short name for the editor window. Defaults to the file name.',
        },
      },
      required: ['path'],
    },
  };
}

/** Added to the MCP server's instructions, which an agent reads once per session. */
export const OPEN_FILE_INSTRUCTIONS =
  "open_file opens a file from your workspace in a panel beside you in front of the developer: use it to show them an HTML page, an image, SVG, Markdown or CSV rendered, instead of the app browser (the chorus-browser tools are only for your task's running app), and to let them type values such as API keys into .env.local themselves; use it instead of asking them to paste secrets into the chat, and do not print those values back afterwards.";
