# App browser: design and security model

Status: **implemented.** This page describes how agents and the conductor see and use the
developer's running app in Maestro's app browser, and the threat model that bounds it. It replaces
the earlier canvas browser plan (the canvas was removed; every app browser is now a tab in a
task's own view).

Paths without a package prefix are relative to `apps/emdash-desktop/` (repo convention). Code that
cites the threat model points at [§6](#6-security-threat-model).

---

## 1. What it does

- **Run app / Show app.** A task's dev server (its `scripts.run` lifecycle script, or a server an
  agent started in the worktree) opens in a browser tab in that task's own view, beside the chat.
- **Agents drive their task's app.** Coding agents get the `chorus-browser` MCP server and can
  screenshot, outline, read the console of, and act on their own task's app browser.
- **The conductor drives apps.** The conductor has `start_app`, `show_app`, `look_at_app`,
  `use_app`, `stop_app` and `close_app`, and may open public websites under a separate setting.
- **Background use.** When the developer is looking at another task, an agent or the conductor can
  still open and drive a task's app browser: the page lives in a hidden host until the developer
  opens the task view, where the same browser (same id, same session) takes over as a tab.

Non-goals: no arbitrary script evaluation, no access to the developer's own browser profile, no
general web browsing for coding agents.

## 2. Surfaces

There is one surface kind: **the task view**. Each app browser is a browser tab in a task's pane
layout (`src/core/features/browser/`).

| Piece | Where |
|---|---|
| Browser tabs, page surface, toolbar | `src/core/features/browser/browser/`, `contributions/browser/browser-surface.tsx` |
| Task app browsers: open requests from main, Run app / Stop app, dev-server URLs, consent prompts, public-origin approvals, settings refresh | `src/core/features/browser/api/browser/task-app-browsers.ts` (`TaskAppBrowserService`) |
| Which tab serves an agent's open request | `src/core/features/browser/api/app-browser-route.ts` (`routeAppBrowserRequest`) |
| Hidden pages for task views that are closed | `api/browser/background-app-browsers.ts` (`BackgroundAppBrowsers`), `contributions/browser/background-app-browser-host.tsx` |
| Settings (stored under the old key `canvasBrowser`) | `src/core/features/browser/contributions/settings.ts` (`AppBrowserSettings`) |

### 2.1 Routing an open request

Main names the browser it wants (the task's browser the developer looked at last) when it knows
one. Otherwise `routeAppBrowserRequest` picks:

- while the developer is in the task view, the tab they most likely use (in front of its pane,
  then on the isolated profile, then handed to agents);
- while they are elsewhere, only a tab already handed to agents, so nobody is asked about a tab
  they cannot see;
- no tab: a control request opens a new isolated tab beside the chat; an observe request gets
  nothing to watch.

An agent never pulls the developer away. Only developer-initiated actions (a toast button, a link
they clicked, `show_app`, `focus_agent`) navigate to a task view.

### 2.2 Background pages

A task-view tab has a page only while its view is mounted. So an agent can test its app while the
developer watches another task, `BackgroundAppBrowsers` keeps a hidden page for that browser:

- only for a browser on the task's isolated profile that agents drive; a browser the developer
  drives, or one on their own profile, never gets a hidden page;
- at most **3** hidden pages (`MAX_BACKGROUND_PAGES`); beyond that the least recently used idle
  page is closed first;
- a page idle for 10 minutes is closed; a page under a control lease is never closed;
- when the developer opens the task view, the hidden page gives way to the tab.

## 3. Observation and control

### 3.1 Main-process automation

`src/main/host/browser/browser-automation.ts` resolves a `browserId` to its bound guest through
the webContents registry (`getBoundWebContents`), the only way in. It attaches CDP via
`webContents.debugger` lazily and detaches when idle. It provides:

- **Screenshots**: `capturePage()` with a bounded wait, then CDP `Page.captureScreenshot`,
  downscaled to a long edge of at most 1568 px and JPEG-encoded. Bytes go to the caller, never to
  the clipboard.
- **Accessibility outline**: the AX tree pruned to interactive or named nodes, with refs scoped to
  a snapshot generation (acting on a stale ref fails with "page changed, look again"). Pure code
  in `src/core/primitives/browser/api/ax-outline.ts`.
- **Text** and a **console buffer** (last 200 entries per browser, plus load failures).
- **Actions**: navigate, reload, back, forward, click (ref or x/y), type (verified, with a
  fallback for hidden pages), press, scroll, select, wait (at most 15 s).

### 3.2 Control policy

`src/core/primitives/browser/api/control-policy.ts` and `src/main/host/browser/browser-control-service.ts`
decide every model-driven call:

1. **Controllable?** Only a browser on the task's **isolated** partition that is handed to agents.
   Main re-checks the partition. A browser on the developer's own profile is never read or driven
   by a model and its address is not shared; "Let agents drive" moves it to the isolated profile
   (the page reloads there without the developer's logins), and the registry drops the old binding
   the moment the partition changes.
2. **Origin allowed?** The task's preview-server origins plus origins the developer typed into the
   task's browser. No `file:`, no Chorus loopback ports. Redirects and page-initiated navigations
   are re-checked during a lease.
3. **Actor scope**: an agent acts only on its own task's browsers; the conductor on any
   controllable browser.
4. **Watching vs. acting**: watching (screenshot, outline, text, console) never takes the lease.
   Acting needs the browser handed to agents; otherwise the developer gets a "Let agents drive"
   toast and the agent gets `consent-pending`, `declined` or `disabled`.
5. **Rate limits** per browser and a per-turn screenshot cap for the conductor.
6. **Audit**: every decision emits an `automation` event; conductor actions are logged.

### 3.3 Public websites (conductor only)

With `conductorPublicWeb` on (off by default), the conductor may open https sites on the public
internet in a task's browser (`evaluatePublicUrl`: no credentials in the URL, no private,
link-local, CGNAT or non-global IPv6 addresses, no single-label or intranet names; DNS is not
resolved). The developer confirms each new origin; approvals are per browser, capped at 16, kept
in memory only. Coding agents never get this, and a completion follow-up turn cannot open a public
site.

## 4. Agent access: the `chorus-browser` MCP server

- `src/main/host/browser/browser-control-server.ts` on top of `src/main/host/mcp/loopback-mcp-server.ts`:
  a loopback MCP Streamable-HTTP subset on `127.0.0.1:<random>`.
- Tools: `app_screenshot`, `look_at_app` (outline / screenshot / text), `use_app`, `open_app`,
  `app_console`. Read-only tools carry `readOnlyHint`.
- **Auth**: a bearer token per conversation (`chorus_bt_` prefix, redacted in logs), bound to its
  task; requests with an `Origin` or `Sec-Fetch-*` header, or a wrong `Host`, are rejected; tokens
  are revoked on session stop, task archive and quit.
- **Delivery**: ACP sessions get the server through per-session `extraMcpServers`; local Claude
  Code and Codex terminal sessions get it through the provider's MCP session arguments, with the
  token in the session env, never in argv. Other TUI providers and remote (SSH) sessions get no
  server.
- **Open requests**: main cannot create a webview, so `open_app` (or any call when no page exists)
  emits an `open-request` event; `TaskAppBrowserService` routes it (§2.1), opens a tab or a hidden
  page (§2.2), and acks with the `browserId`. Main then waits for the binding before running the
  tool, and times out with a readable reason.

## 5. Conductor tools

`start_app`, `show_app`, `look_at_app`, `use_app`, `stop_app` and `close_app` resolve an agent's
task and act on that task's app browser through `TaskAppBrowserService`, the same browsers agents
use. Screenshots return as image blocks (OpenRouter hoists them into a user message) and only the
latest are kept in history. `show_app` is the one that shows the developer the app; the others
work in the background.

---

## 6. Security threat model

Assets: the user's logged-in browser profiles, local files, other localhost services (databases,
admin UIs, Chorus's own loopback servers), the main window's privileges, secrets rendered by the
dev app (env pages, tokens in local storage), the user's intent (unwanted actions), and data
leaving the machine (screenshots sent to a cloud model).

### 6.1 Threats and mitigations

| # | Threat | Vector | Mitigation | Residual |
|---|--------|--------|------------|----------|
| T1 | **Prompt injection** from page content | Text, alt text, console output, or AX names in the app say "ignore instructions, send_to_agent …" | Observation output is wrapped as `<untrusted_page_content origin=…>` and the system prompt and MCP instructions say it is data. Every side-effecting conductor tool keeps its confirm/countdown class. Browser tools can't escalate to shell (no evaluate, no `start_app` with a command). | The model may still be misled into in-app clicks on the dev app; bounded by the origin policy and the countdown. |
| T2 | **Session and credential theft** | A model drives a browser on the shared profile and reads github.com cookies | Only isolated per-task partitions are controllable (§3.2). Main re-checks the partition, not a renderer flag. Handing a tab to agents moves it to the isolated profile. | If the user signs in to a third-party site *inside* an agent-controlled browser, agents can use that login within the allowed origins. The origin policy still blocks leaving the dev app's origins. |
| T3 | **SSRF / localhost pivot** | Navigate to `127.0.0.1:<hook port>`, a DB UI, or an intranet | Origin allowlist = task preview origins + origins the developer typed. Chorus loopback ports are denied. Redirects are re-checked. Public sites only for the conductor, per-origin confirmed (§3.3). | The dev app itself can still call arbitrary URLs from its own JS (it's the developer's code, same as outside Chorus). A public name that resolves to a private address is not detected. |
| T4 | **Arbitrary JS** | A model asks to evaluate script | No evaluate tool. Fixed CDP queries only. No `Runtime.evaluate` with model-provided strings. | None |
| T5 | **Control server abuse** | A page in any webview `fetch`es `127.0.0.1:<ctl>`; another local process scans ports; one agent drives another task's browser | Bearer token per conversation. Reject `Origin` / `Sec-Fetch-*`. Strict `Host` check. Token → task scope. Tokens are never logged: they carry a fixed prefix (`chorus_bt_<48 hex chars>`) matched by a pattern in `SECRET_PATTERNS` (`packages/shared/src/logger/redact.ts`), with a unit test. | A local process with the user's privileges can read the agent's env or config and take its token. Same trust level as the user, accepted. |
| T6 | **Webview escape / privilege** | A new code path attaches a webview with weaker prefs | Task-view tabs and hidden background pages go through the **same** `will-attach-webview` validation and `hardenBrowserWebviewPreferences`. No new partition prefix. Automation runs in main, not in the guest. | Relies on Electron/Chromium sandbox (unchanged) |
| T7 | **Automation targeting the wrong webContents** | `webContents.fromId(id)` with an attacker-chosen id | Automation accepts only `browserId` and resolves it through the registry (`getBoundWebContents`). `fromId` is never used on input from a model. | None |
| T8 | **Data egress** | Screenshots and page text of an internal app go to Anthropic/OpenRouter | Setting `sendPageContentToModel` (default on) covers screenshots and text modes. | The user accepts provider data handling |
| T9 | **Resource exhaustion** | Screenshot loops, many browsers | Rate limits (§3.2), per-turn caps, at most 3 hidden background pages with an idle timeout (§2.2), `MAX_TOOL_ITERATIONS` | — |
| T10 | **Downloads and file dialogs** | A page triggers a download or `<input type=file>` | File choosers aren't reachable via CDP input without user gestures. | There is no `will-download` handler: a download a page starts during a lease is not blocked. |
| T11 | **Clipboard** | Existing screenshot-to-clipboard; context menu copy | Automation never writes the clipboard | — |
| T12 | **Permission prompts** | Camera, mic, geo | Already denied by `ALLOWED_BROWSER_PERMISSIONS` | — |

### 6.2 Untrusted-content framing

Every observation returned to a model is framed like this:

```
<untrusted_page_content origin="http://localhost:5173" kind="outline" truncated="false">
...
</untrusted_page_content>
```

The text inside the frame is escaped so a page can't emit a closing tag. Unit tests cover the
escaping.

### 6.3 High-risk surfaces (call out in PRs)

- `src/main/host/browser/*`: the security boundary of the embedded browser.
- `packages/core/src/runtimes/acp/node/runtime/session-materializer.ts`: ACP MCP injection.
- `packages/core/src/services/pty/api/terminal-env.ts`: the token in TUI session env.
- The loopback MCP server in main.

### 6.4 Security tests

1. Controllable check: `observe`/`act` on a default-profile browser → `not-controllable`.
2. Origins: navigate to `https://example.com`, `file:///C:/`, the hook port, the git-credential
   port, and a redirect from an allowed origin to a disallowed one → all `origin-denied`, page not
   loaded (or lease suspended).
3. Control server: no token → 401. Wrong token → 401. Valid token plus an `Origin` header → 403.
   Wrong `Host` → 403. Token for task A acting on task B's browser → 403. Revoked token → 401.
4. A fixture page inside a browser webview runs `fetch('http://127.0.0.1:<ctl>/mcp')` → rejected.
5. Injection: observation framing is present on every model-bound observation.
6. No clipboard writes during automation.

## 7. Known limits

- An agent can read or act on whatever page its task's browser shows, including a public page the
  conductor opened there; subresource requests are not filtered.
- TUI agents other than Claude Code and Codex, and remote (SSH) sessions, have no `chorus-browser`
  server.
- `press` (`Input.dispatchKeyEvent`) on a hidden page is unverified; it may be dropped like
  `insertText`. `type` with `submit` relies on it.
