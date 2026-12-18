# Media generation and review boards

Agents generate images and short videos through OpenRouter, look at them, and show candidates to
the developer on a review board. The developer rates each item (thumbs up or down), comments, and
sends the feedback, which reaches the agent as a message or as a tool result. The agent then
generates the next round, linked to the last.

Any agent that gets the session's `maestro` MCP server (see [agent-requests.md](agent-requests.md))
has the tools: Claude and Codex in a terminal, and ACP chat sessions. Agents on a remote machine
do not get the server, and remote (SSH) workspaces are refused.

## Turning it on

Settings > Media generation (tab `media`):

- OpenRouter API key. It is the same key Voice & Conductor uses (credential id `openrouter`,
  env fallback `OPENROUTER_API_KEY`), stored OS-encrypted.
- "Let agents generate images and video". The seven tools are listed to an agent only while this
  is on and a key is set. The list is read when a session asks for it, so the change applies to
  agent sessions started afterwards.
- Default image and video model (no default video model: an agent must pass one, or the developer
  picks one), daily limit in USD (0 = none), max images per call, max video seconds.
- The frame extraction engine in use.

## The tools

All are tools of the `maestro` server, next to `conductor_request` and `show_markdown`. The caller
is the conversation the session token was issued for; no argument names a workspace, task or
conversation, so an agent only reads and writes in its own workspace.

| Tool | What it does |
| --- | --- |
| `media_generate_image` | Generates `n` variants of a prompt, optionally from reference images, into the media folder. Waits up to `wait_seconds` (max 50), then returns a job id. |
| `media_generate_video` | Starts a video job (prompt, duration, first and last frame, references). Contact sheets of the result are written when it finishes. `notify: true` sends a message when the job ends. |
| `media_job` | Waits for a job (max 50 s per call) or cancels it. |
| `media_list_models` | Image or video models on OpenRouter with their options and prices. |
| `media_extract_frames` | Writes contact sheets and frames of a video, so a model that cannot read video can look at it. |
| `media_present_review` | Stores a review board of images and videos and shows it to the developer. `parent_review_id` links it to the previous round. |
| `media_get_feedback` | Reads a review's feedback, or waits for it up to `wait_seconds`. |

No tool call blocks for more than 50 seconds, because Codex times a tool call out at 60.

## How a board reaches the developer

- The agent's task view is on screen: a `media-review` tab opens in the pane beside the agent.
- Any other view: a toast "<agent> has <n> items for you to review" with a Review button that
  opens the task view and the tab.
- No window answers within 8 seconds: the tool says the review is saved but nobody saw it yet.

## How feedback reaches the agent

Feedback is always stored first. If the agent is waiting in `media_get_feedback`, the call returns
it. Otherwise the brain window (the one page that runs the conductor) types it into the agent as a
message starting with `[Maestro media review <id>`. It waits while the agent sits at a permission
prompt (up to 10 minutes), and it never starts a stopped agent. A message that could not be
delivered shows "Not delivered" on the board with a "Send again" button; the agent can still read
the feedback with `media_get_feedback`.

## Storage

Everything is written inside the workspace, in a folder git ignores (its own `.gitignore` holds
`*`), so nothing touches the repository's `.gitignore`:

```text
<workspace>/.maestro/media/
  generations/<genId>/generation.json, <genId>-1.png ...
  frames/<video>-<hex>/frames.json, sheet-1.jpg, frame-001.jpg ...
  reviews/<reviewId>.json
```

Removing a worktree removes its media. The tool texts tell agents to copy the files they keep into
the project's own asset folder.

## Limits and safety

- Local workspaces only.
- Spend: a daily USD limit, a cap on images per call and on video seconds, and cost in every
  result. The key is only ever sent to `openrouter.ai` hosts.
- Every path an agent passes, and every file the board reads, is checked in the main process
  (`MediaAccess`): its real path must be inside the agent's workspace or the project folder, with
  an image or video extension and within the size limit.
- Frame extraction decodes the video in a hidden, sandboxed window (in-memory partition
  `media-frames`) and falls back to `ffmpeg` on PATH. When neither works the tool says so.

## Where it lives

All under `apps/emdash-desktop/src/`.

| Part | Path |
| --- | --- |
| Slice | `core/features/media-gen/` |
| Types, Wire contract (domain `mediaGen`) | `api/types.ts`, `api/contract.ts` |
| Tool definitions and argument parsing | `api/tools/` |
| OpenRouter client | `node/openrouter/media-client.ts` |
| Generation, settings, access check, storage | `node/generation-service.ts`, `node/media-settings.ts`, `node/media-access.ts`, `node/media-store.ts` |
| Reviews and feedback delivery | `node/review-service.ts`, `node/review-hub.ts`, `node/notice-hub.ts` |
| Tool handlers, shared runtime, Wire controller | `node/tool-handlers.ts`, `node/media-gen-runtime.ts`, `node/wire-controller.ts` |
| MCP registration | `main/host/agent-requests/media-tools.ts` |
| Frame extraction | `main/host/media/` |
| Review board tab, settings page | `browser/review-board/`, `browser/settings/` |
| Bridges in the window | `api/browser/review-request-bridge.ts`, `api/browser/agent-notice-bridge.ts` |
| Typing a message into an agent | `core/features/conductor/browser/agent-message-delivery.ts`, seeded through `conductor/api/browser/agent-message-seam.ts` |
