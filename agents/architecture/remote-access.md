# Remote Access

Remote access lets other devices reach a running Maestro app: another computer's Maestro adds it
as a machine, and a phone or any browser opens a small web app to watch and steer its agents.
Agents run in the app's own workers on that computer. Nothing is started over SSH and no
workspace-server daemon is involved, so a conversation started from elsewhere is an ordinary
task in the host's window, already running when it is clicked.

```
phone browser ──┐
                ├─ HTTPS (Tailscale serve, or cloudflared) ─► 127.0.0.1:7462  Maestro main process
other Maestro ──┘                                               ├ /api/*   pairing, session
                                                                ├ /wire    Wire over WebSocket
                                                                ├ /v1/*    on-demand agent API
                                                                └ /*       web app (out/remote-web)
```

The app must be open and signed in for any of this to work. Quitting it, including for an
update, ends the agents it hosts.

## Listener

`src/main/host/remote-access/` owns one `node:http` server, off by default, started by
`remoteAccessService.attach` from the gateway boot phase.

- It binds `127.0.0.1` and speaks plain HTTP. TLS and reachability come from whatever fronts it:
  `tailscale serve` on a tailnet, or a Cloudflare tunnel. A phone needs an HTTPS origin to
  install the web app, which both provide.
- Settings and the paired-device list live in `<userData>/remote-access.json`
  (`device-store.ts`). Device and trigger tokens are stored only as SHA-256 digests.
- `GET /api/info` identifies the host. `POST /api/pair` exchanges a one-time code for a device
  credential. `GET /api/session` and `POST /api/signout` serve the web app.
- `GET /wire` upgrades to a WebSocket carrying Wire (`@emdash/wire/node`, the same framing as the
  socket and stdio transports).

### Pairing and credentials

A device pairs with an 8-character code shown under Settings → Remote access (`pairing.ts`): one
code is live at a time, it is single-use, it expires after ten minutes, and ten wrong attempts in
five minutes stop the listener answering pair requests. The counter is global because every
caller behind a tunnel arrives from loopback.

| Device kind | Credential | Served contract |
| --- | --- | --- |
| `desktop` (another Maestro) | `Authorization: Bearer <deviceId>.<token>` | `maestroHostWireContract`: every workspace runtime plus remote control |
| `browser` | HttpOnly, `SameSite=Strict` cookie; the page never sees the token | `remoteDeviceWireContract`: remote control only |
| `owner` (a client-mode Maestro) | Bearer token, owner pairing route only | `ownerHostWireContract` at `/owner/wire`; refused on `/wire` |

A cookie-authenticated upgrade or POST must carry an `Origin` matching the request's `Host`.
Revoking a device drops its live connections.

Do not widen what a `browser` device is served without review: a browser session is the most
exposed credential in the system, and the workspace runtimes include terminals and file access.

### Cloudflare Access

When the listener is published through a Cloudflare tunnel, put an Access application in front
with two policies: **Service Auth** for Maestro clients and an identity policy (your own email)
for browsers. A Maestro client stores the service token on its host entry and sends
`CF-Access-Client-Id` and `CF-Access-Client-Secret` on every request. A browser cannot send those
headers; Access signs it in with a cookie instead. The device credential is still required
behind either policy.

## Owner Tier

Owner access (`ownerAccess` in `remote-access.json`, off by default, Settings → Remote access)
lets a [client-mode](client-mode.md) Maestro drive this app as its own: the full desktop Wire
contract filtered by `clientModeRouting`, plus loopback tunnels. `src/main/host/remote-access/owner/`
adds `POST /api/owner/pair`, `POST /api/owner/pairing-code` (loopback plus
`<userData>/owner-setup.token`, for headless hosts), `GET /owner/wire`, and `GET /owner/tunnel`;
all answer 404 while owner access is off. Owner requests carry no `Origin` and, with
`tailscaleOnly` (the default), must arrive through `tailscale serve` or direct loopback. Owner
devices use owner-only pairing codes; an ordinary code can never create one. Details are in
[client mode](client-mode.md#host-owner-tier).

## What a paired Maestro is served

`host-controller.ts` builds `maestroHostWireContract`: `health`, `initialize`, every entry of
`hostRuntimesDefinitions`, `portForwards`, and `remote`. Paths match `workspaceWireContract`
exactly, and each runtime is forwarded to the app's own worker client
(`DesktopRuntimeClients`), so a client reaches this computer with the code it uses for a daemon.
The protocol version and negotiation are the workspace server's.

## Remote control

`remoteControlContract` (`packages/core/src/services/remote-control/api/`) is the host's own view
of its work, mounted at `remote.*`:

- `overview`: every project and every task-linked agent, with live status, kept current from
  app-db pokes and the TUI agent-status bridge.
- `startAgent`, `openAgent`: create a task with one agent in the project directory, or make
  sure an existing agent's session is live.
- `output`, `sendInput`, `resize`: a terminal agent's retained output log and its input.
- `adoptConversation`: gives a conversation another Maestro started on this host a task in the
  host's own project.

`remote-control.ts` implements these through the same verbs the window uses (an in-process
client of the desktop Wire contract), so remote actions take the code paths local ones do.

Task membership is client-local (see [state ownership](state-ownership.md)): the Maestro that
starts a conversation on this host links it to a task in its own database only. It therefore
calls `remote.adoptConversation` after creating one, and the host creates its own task on the
workspace the conversation runs in. Adoption is idempotent per conversation and waits briefly
for the conversation and its worktree to reach the host's mirrors.

### Voice

The conductor (grammar, routing, tools) runs in the brain viewer (see
[many viewers](client-mode.md#many-viewers)): the host's window, or an attached desktop client,
which outranks it. A paired device is its remote microphone, speaker, and heads-up display
(`remote.voice.*`, `remote-voice.ts`); paired devices are not viewers and cannot take the lease:

- The brain publishes the conductor's display through `remoteAccess.publishConductorState`
  (`conductor/browser/remote-voice-bridge.ts`); devices read it as `voice.state`.
- A device's words reach the window as `remoteAccess.conductorCommands` events and run through
  `handleUtterance` as typed input, so the reply is shown, not spoken, on the host, and the
  device voices it. "Yes" and "no" take the same path, so confirmations and plan
  approval are the conductor's own.
- Transcription and synthesis use the host's voice service; no key reaches a device. Partial
  transcripts and synthesized audio are forwarded only for streams and requests a device opened.
  When the host's spoken output is the system voice, devices use their own speech synthesis.

Voice needs the window to exist: with the app running but no window loaded, `voice.state`
reports `available: false`.

## Client side: Maestro hosts

A machine whose connection metadata has `transport: 'maestro'` is reached without SSH. Its
host service dials the WebSocket, runs the usual `initialize` handshake, and health-checks over
Wire; there is nothing to install, probe, or update on the other side. SSH-only features
(preview port forwarding, workspace-server management) are unavailable for these machines.

## Web app

`src/remote-web/` is a standalone Vite build (`remote-web.vite.config.ts`) emitted to
`out/remote-web` and served by the listener. It talks only to `remote.*` over
`webSocketTransport`. `pnpm run build` builds it; `pnpm run dev:remote-web` serves it with a
proxy to a running listener.

### Reopening and signing out on a phone

The service worker caches only the installed app shell, never session checks, API responses or
Wire traffic. An update takes effect on the next navigation without reloading an open recording
or draft. After pairing, the browser can also reopen the last agent list, selected agent, filters,
scroll position and open sheet without waiting for the computer. The header shows when the view
was saved. A saved view is not proof of authorization: controls that affect the computer wait for
the same host and device to be verified and a fresh overview to arrive. A lost connection keeps
the current page mounted and retries automatically; lightweight `remote.ping` checks do not
download the agent list.

On browsers that support Web Crypto and IndexedDB, Maestro encrypts this local data with a
non-extractable, per-pairing AES-GCM key in the browser profile. The workspace preview and view
settings expire after 24 hours; saved drafts, waiting messages and voice data expire after seven
days from their last save. Expired records are ignored and cleaned up when opening the app.
The preview includes agent and project names and status, not project paths, conversation text,
permission prompts or terminal output. The session token stays in its HttpOnly cookie. This
protects stored records, not an unlocked browser or code running on the same origin. Private
browsing or blocked storage can prevent restoration; there is no plaintext fallback.

Signing out closes the workspace and clears the local records and key. If the computer cannot
confirm sign-out, the app says so and offers **Retry sign-out**; it does not silently pair again.
A pending sign-out marker contains the host and device IDs, not a credential. The device can also
be revoked on the computer under **Settings → Remote access**. When the app learns that a pairing
was revoked or that the host or device changed, it discards the previous pairing's local data.
A disconnected device cannot learn of a remote revocation until it reconnects.

## Web client (full UI in a browser)

The web client is the desktop UI itself in a browser: a tablet opens `<listener>/app/` and gets
what a [client-mode](client-mode.md) Maestro window gets, driving the host as an owner client
beside the host window, other browsers and desktop clients.
It is off unless owner access and `ownerAccess.webClients` ("Also allow browsers") are both on;
until then every path below falls through to the listener's own handling.

```
browser /app/ ── same page ──────────────────────────────────────────────────────────────┐
  web-boot.js  (out/web-client)   window.electronAPI + in-page Wire port                │
  renderer     (out/renderer, unchanged, run as ?maestroClient=1)                       │
  └ web link ── WebSocket /owner/web/wire, structured codec ─► owner sessions (shared) ─┘
```

- `src/main/host/remote-access/owner/web-client-routes.ts` serves `out/renderer` at `/app/` with
  the boot module injected ahead of the renderer's own (and a CSP that admits the page's inline
  scripts by hash), `out/web-client` at `/app/web-boot/`, `GET /api/owner/web/status`,
  `POST /api/owner/web/pair` and `/signout`, and the `/owner/web/wire` upgrade.
- The credential is an owner device's, paired with an owner-only code and kept in an HttpOnly,
  `SameSite=Strict` cookie (`maestro_owner`). Unlike the owner tier, which refuses any `Origin`,
  these routes require one naming the request's own host; the owner network rule
  (`tailscaleOnly`, `allowedLogins`) applies unchanged. Connections join the same
  `OwnerSessions` as a Maestro client's: every attached owner is served at once (tabs of one
  browser coexist), the host window stays open, and revocation, signing out and turning the
  setting off close the sockets and drop those viewers at once. Each tab is a `web-client`
  viewer: the weakest holder of the brain lease, so normally a view that mirrors the conductor
  and forwards input to the brain (see [many viewers](client-mode.md#many-viewers)).
- A browser has no V8 serializer, so the link uses `core/features/web-client/api/structured-codec.ts`:
  JSON with tagged values (`undefined`, `Date`, `Map`, `Set`, `BigInt`, errors) and typed arrays in
  a binary tail, with the structured-clone failure rules of the V8 transport.
- `core/features/web-client/browser/` is the page's stand-in for the client's thin main process:
  `web-boot.ts` installs `window.electronAPI` and serves the desktop Wire port in the page;
  `web-controllers.ts` builds the bundle from `clientModeRouting` (forward domains go to the
  host; `browser`, `updates`, `devPerf`, `clientProfiles`, `logging` and window/OS parts of
  `host` answer "not available"; `voice` drops the host's talk-key events); `web-link.ts` mirrors
  the client host link and `web-session-controller.ts` serves `clientSession`, so the client gate,
  overlay and pill work unchanged. A browser cannot read a refused upgrade's status, so the link
  asks `/api/owner/web/status` before each dial.
- `pnpm run build:remote-web` also builds `out/web-client` (`web-client.vite.config.ts`).

Not available in a browser: the embedded browser (Electron webviews), window controls, OS
dialogs and "open in" apps, global talk keys, the updater, and local file paths (files are the
host's; dropped blobs upload).

## On-demand agent API

The trigger routes from [cloud agents](../../apps/workspace-server/docs/cloud-agents.md)
(`POST /v1/requests`, status, cancel, `/healthz`) are mounted on the same listener by
`trigger-route.ts` and answered by the app's own automations runtime, which now delivers pull
requests itself. They use a separate bearer token and a trigger-name allowlist, both set under
Settings → Remote access, and do not exist until a token has been generated. The handler
and status mapping are shared with the daemon from
`packages/core/src/runtimes/automations/node/trigger/`, and delivery from
`packages/core/src/services/runtime-broker/node/automation-delivery/`.

## Unattended host updates

A headless host (the Linux VM a client-mode Maestro drives, [remote-rig.md](../../docs/chorus/remote-rig.md))
updates itself. `RemoteAccessService.attach` builds `src/main/host/updates/unattended-update-policy.ts`
from its `hostUpdates` dependency (the app's `updateService`, `host-activity.ts`, and whether
systemd restarts the app) and hands it to the owner tier, which serves it as
`session.hostUpdateState` / `session.requestHostUpdate`. Both answer before `attach`, so a client
blocked on a build mismatch can still ask the host to update. The policy is inert unless
`hostUpdates.mode` is `when-idle` in `remote-access.json` or an owner asks; then it downloads,
waits for five idle minutes (`when: 'now'` skips that), emits `host-quitting`, and calls
`updateService.quitAndInstall`, with `{ relaunch: false }` under the systemd unit. Linux release
and service files: `scripts/release/maestro-linux-release.ts`, `apps/emdash-desktop/scripts/host/`.

## Key Files

| Path | Role |
| --- | --- |
| `packages/wire/src/node/websocket.ts` | RFC 6455 server accept and client dial, as Wire transports |
| `packages/wire/src/api/transports/websocket.ts` | Wire over a WHATWG `WebSocket` (browser side) |
| `packages/core/src/services/remote-control/api/` | Remote-control contract and schemas |
| `src/main/host/remote-access/remote-access-service.ts` | Lifecycle, settings operations, session bookkeeping |
| `src/main/host/remote-access/http-server.ts` | Routes, auth, origin checks, static serving, upgrade |
| `src/main/host/remote-access/host-controller.ts` | Contracts served to desktop and browser devices |
| `src/main/host/remote-access/remote-control.ts` | Remote-control implementation |
| `src/main/host/remote-access/remote-voice.ts` | Voice relay between devices, the voice service, and the window |
| `src/core/features/conductor/browser/remote-voice-bridge.ts` | Publishes the conductor's display and runs device commands, on the brain viewer only |
| `src/main/host/remote-access/trigger-route.ts` | On-demand agent API on the listener |
| `src/main/host/remote-access/owner/` | Owner tier: pairing, owner link, many attached owners, tunnels |
| `src/core/features/viewers/` | Viewers of one host: brain lease, brain-view relay, PTY size driver |
| `src/core/features/remote-access/` | Settings contract, controller, and page |
| `src/remote-web/` | The web app |
| `src/main/host/remote-access/owner/web-client-routes.ts` | Web client routes, cookie pairing, upgrade |
| `src/core/features/web-client/` | Web client codec, transport, page runtime |
