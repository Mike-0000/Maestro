# Markdown viewer

A read-only viewer for Markdown files that agents produce. An agent hands a file to the app
through an MCP tool, or the developer clicks the file's path in the agent's terminal or chat. The
viewer opens as a tab in the agent's own task view and reloads when the file changes on disk.

Claude Code is the target for now. Any agent that gets the session's `maestro` MCP server (see
[agent-requests.md](agent-requests.md)) has the tool: today that is Claude and Codex in a
terminal, and ACP chat sessions. Agents on a remote machine do not get the server.

## The tool: `show_markdown`

It is a second tool on the `maestro` MCP server, next to `conductor_request`. Claude Code lists it
as `mcp__maestro__show_markdown`.

| Argument  | Type    | Meaning                                                                      |
| --------- | ------- | ---------------------------------------------------------------------------- |
| `path`    | string  | Required. Absolute, or relative to the agent's working directory.            |
| `present` | boolean | `true` opens the viewer now. Left out, the file is only offered.             |
| `title`   | string  | Optional tab title. Defaults to the file name.                               |

```json
{ "path": "docs/plan.md", "present": true }
```

There is no argument for the agent or task. The caller is the conversation the session token was
issued for, so an agent can only show files from its own workspace.

Without `present`, the developer gets a toast, "Nova has a file for you", with an Open button, and
the tool returns "offered". With `present: true` the viewer opens at once and the tool returns
where it opened. It returns "opened" only once the window is on screen; otherwise it returns an
error. A refused path returns an error that says why. If no window answers within 8 seconds the
tool reports that nothing was shown.

`path` may also be written the Git Bash way on Windows (`/c/repo/docs/plan.md`).

## Where the viewer opens

`placeMarkdown` (`api/placement.ts`) decides from the view on screen. The viewer is always a
`markdown` tab in the agent's **own** task view, in the pane to the right of the chat (split if
there is none); it never opens beside another task that happens to be on screen.

| View on screen                    | What happens                                                       |
| --------------------------------- | ------------------------------------------------------------------ |
| The agent's own task view         | The tab opens there                                                |
| Another task's view               | The tab opens in the agent's task view, which stays off screen; the developer gets a toast, "Nova presented a file", whose Show button takes them there |
| Home, settings and other views    | The agent's task view is opened, then the tab as above             |

An agent never pulls the developer away from the task they are watching. Only something the
developer does (a link they click, the Open or Show button of a toast) brings the task view on
screen. The agent is told where the file opened and, when it waits in its own task view, that the
developer was told it is ready.

The first file splits a pane to the right; later files open as tabs in that same pane. One file
has one tab: showing it again brings that tab forward.

## Links

- Terminals (`file-link-detection.ts`): Ctrl+click (Cmd on macOS) on a Markdown path. Detection
  now also finds Windows paths (`docs\plan.md`, `C:\repo\README.md`), bare names (`PLAN.md`) and
  a Windows path split over two rows, for `.md`, `.mdx` and `.markdown` only. This applies to
  every terminal with file links; in a plain task terminal such a link opens the editor.
- ACP chat: Markdown links, file rows and file mentions. A link with a line number and a diff
  header still open the editor.
- Inside a document: a link to another Markdown file opens that file; a web link opens outside the
  app.

A Markdown path the viewer may not show (outside the allowed folders, missing) falls back to what
the link did before: the editor pane, or the OS for an absolute POSIX path.

## What may be shown

`MarkdownAccess` (`node/markdown-access.ts`) is the only reader. A file is shown when all of
these hold:

1. Its name ends in `.md`, `.mdx` or `.markdown` (an image extension for a picture a document
   embeds).
2. Its real path, with symlinks and junctions resolved, is inside the agent's working directory or
   the project folder.
3. It is a regular file of at most 2 MB (10 MB for an image).
4. The workspace is on this computer.

The check runs in the main process on every read, including each reload and each restored window,
so the renderer never chooses what is read. Embedded HTML goes through the sanitizer of the shared
`Markdown` component.

## Where it lives

All under `apps/emdash-desktop/src/`.

| Part                              | Path                                                              |
| --------------------------------- | ----------------------------------------------------------------- |
| Slice                             | `core/features/markdown-viewer/`                                  |
| Tool definition and argument parsing | `api/show-markdown-tool.ts`                                    |
| Wire contract                     | `api/contract.ts` (domain `markdownViewer`)                       |
| Access check                      | `node/markdown-access.ts`                                         |
| Tool handler, request hub         | `node/show-markdown-handler.ts`, `node/show-markdown-hub.ts`      |
| MCP registration                  | `main/host/agent-requests/show-markdown-tool.ts`                  |
| Placement and opening             | `api/placement.ts`, `api/browser/open-markdown-doc.ts`            |
| Requests from agents, in the window | `api/browser/show-request-bridge.ts`                            |
| Viewer component                  | `contributions/browser/markdown-doc-view.tsx`                     |
| Task tab                          | `browser/markdown-tab-provider.tsx`                               |

Another tool can share the `maestro` server the same way: pass an `AgentSessionTool` to
`AgentRequestServer` in `agent-session-mcp.ts`.

## Limits

- Files in a remote (SSH) workspace are not shown.
- A path with a space or another unusual character in a folder name is not a link in the
  terminal. The agent can still show the file with the tool.
- A file over 200 KB reloads only when its size changes: the files runtime that reports changes
  stops reading content above that size.
- Paths written as plain text or inline code in ACP chat are not links; only Markdown links, file
  rows and mentions are.
- Headings have no anchors, so `#section` links do nothing.
