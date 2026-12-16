# Client Mode

Client mode runs the Maestro desktop UI on one computer against a Maestro host on another (for
example a Linux VM): the window, menu, embedded browser and updater are local, and everything
else (projects, tasks, agents, terminals, files, settings, the database) is the host's. The two
sides talk over the **owner link**, a full-access tier of the host's
[remote access](remote-access.md) listener. User setup is in
[`docs/chorus/remote-rig.md`](../../docs/chorus/remote-rig.md).

```
client computer                                   host computer
Maestro --maestro-client                          Maestro (owner access on)
├ renderer (ordinary UI, ?maestroClient=1)        ├ /api/owner/pair, /api/owner/pairing-code
├ thin main: window, menu, browser, updater       ├ /owner/wire    session.* bridge.* desktop.*
└ host link ── WebSocket, V8 frames ────────────► │               (desktop.* filtered by routing)
  loopback proxy / mirrors ── one WS per TCP ───► └ /owner/tunnel  host 127.0.0.1 / ::1 only
```

## Launch Mode

`src/main/client/launch-mode.ts` decides the mode from `--maestro-client[=<profile>]` or, in
development builds only, `MAESTRO_CLIENT` (`1`/`true` or a profile slug); the switch wins. A packaged
build ignores the variable (the caller passes `app.isPackaged`), so a stray environment variable
never starts the installed app as a client. `src/entry/main.ts` reads it
before any bootstrap module loads and dynamically imports `@main/client/bootstrap` only in client
mode, so the local app never loads client code. Keep `launch-mode.ts` free of Electron and side
effects.

Each profile has its own user-data directory beside the local app's (`<base>-client` or
`<base>-client-<profile>`), its own Windows AppUserModelID, a window titled `Maestro Client`, and
telemetry off (`client-config.ts`).

The profile slug rules, `clientUserDataDirName`, the switch and the `client-connection.json` schema
live in `core/primitives/client-mode/api/client-profile.ts`, shared with the local app's
**Clients** view (a left-sidebar entry between Canvas and Automations, hidden in client mode;
`core/features/client-profiles/browser/clients-page.tsx`). Its `clientProfiles` domain
(`core/features/client-profiles/`) lists the profile directories in appData, shows each saved host
URL without touching the encrypted token, and starts a profile by spawning
`process.execPath` with the switch (no shell, slug validated in the main process).

## Thin Client Bootstrap

`src/main/client/bootstrap.ts` (`clientMain`) runs boot preflight (single instance per profile),
the app protocol, menu, desktop Wire gateway and window, then builds the host link. There is no
database, no runtime worker, no scheduler and no local recovery; `coupling.test.ts` boots it with
the database and worker host rigged to throw.

| File | Role |
| --- | --- |
| `host-link.ts` | One Wire connection over fresh `/owner/wire` sockets, each authenticated by `session.attach`. Shares reconnect and heartbeat policy with the owner web client. Reloads the window only when `hostBootId` changes (`brainEpoch` is always 0). |
| `client-controllers.ts` | The client's desktop Wire bundle, built from the routing table: `forward` domains become forwarders, `local`/`custom` domains get the client's own controllers. |
| `client-session-controller.ts` | The client-only `clientSession` domain (status live model, `pair`, `retryNow`, `takeOver`, `forget`, `relaunch`, `requestHostUpdate`, `createShortcut`). Deliberately not in `desktopDomainContracts`. |
| `connection-store.ts` | The one paired host in `<userData>/client-connection.json`; token and Cloudflare Access secret encrypted with `safeStorage`, nothing stored when encryption is unavailable. |
| `owner-pairing.ts` | Redeems an owner pairing code at `POST /api/owner/pair`. |
| `client-shutdown.ts` | Quit without confirmation (agents keep running on the host); closing the window quits. |
| `adapters/` | `custom` domains and bridges: app settings side effects, rule P attachment upload, host operations, notifications, external open, rule U updates, dev-perf stub. |
| `loopback/` | `localhost` means the host: a Chromium session proxy and a credentialed loopback proxy for the embedded browser, and idle-closing loopback mirrors for this computer's own browser (previews, OAuth callbacks), all over `/owner/tunnel`. |

Rule P (`adapters/attachments.ts`): `attachments.prepareLocalFiles` reads paths that exist on the
client and uploads them to the host; other paths are the host's and are forwarded. Rule U
(`adapters/updates.ts`): the client shares the local app's installation, so it refuses to
download or install while a local Maestro main process from the same executable runs.

## Routing Table

`src/core/manifests/shared/client-mode-routing.ts` (`clientModeRouting`) is the single source of
truth. Each desktop domain has a `host` side (`'all'`, `'none'`, or a list of endpoint paths the
host serves an owner) and a `client` side (`'forward'`, `'local'`, or `'custom'` through an
adapter in `src/main/client/`). The host uses it as an allowlist (`owner-desktop-filter.ts`
answers `NOT_FOUND` for anything else); the client builds its controller bundle from it.

**Every new desktop Wire domain must be classified here.** The table `satisfies
Record<DesktopDomain, ClientModeRoute>`, so an unclassified domain fails typecheck. Choose
`FORWARD` unless the domain touches the client computer's window, OS, or browser. Endpoint
additions show up in the `desktop wire surface` snapshot
(`__snapshots__/client-mode-routing.test.ts.snap`); update it with `-u` and review the diff.

Domains that are not plain `forward`:

| Domain | Route | Why |
| --- | --- | --- |
| `browser` | local | Webviews live in the client window. |
| `logging` | local | Renderer logs go to the client's log file. |
| `devPerf` | local | Stub with safe defaults. |
| `clientProfiles` | local | The client's stub lists nothing; profiles are managed from the local app. |
| `updates` | local | The client's own updater, under rule U. `localUpdates` is forwarded. |
| `host` | custom; host serves `persistDroppedBlob`, `getPlatform` | Window, shell, dialogs and clipboard are the client's; dropped blobs land where agents run. |
| `appSettings` | custom | Forwarded; theme, keyboard and browser changes also apply locally. |
| `terminals`, `conversations` | custom | Forwarded except rule P. |
| `voice` | custom | Forwarded; the global talk keys (toggle shortcut, hold-to-talk hook) run on the client from the host's stored settings, the host's key events are dropped, and `openMicrophoneSettings` opens the client's settings. With the local app and several profiles open on one computer, only the window focused last holds the keys (`<appData>/<USER_DATA_DIR_NAME>-voice-focus.json`, `voice/node/voice-focus.ts`). |

`client-mode-routing.test.ts` also checks that both sides agree, that listed endpoints exist,
that `clientSession` stays out of the desktop contract, and the import boundaries below.

## Owner Link

Shared by both ends in `src/main/owner-link/`:

- `endpoints.ts`: `OWNER_PATHS` (`/api/owner/pair`, `/api/owner/pairing-code`, `/owner/wire`,
  `/owner/tunnel`) and dial options with the bearer token and Cloudflare Access headers.
- `v8-transport.ts`: one `v8.serialize`d Wire message per WebSocket message, so the desktop
  contract keeps its MessagePort structured-clone semantics (`Uint8Array`, `Date`, `Map`,
  `undefined`). Oversized or unserializable sends fail that call with `SERIALIZATION`; an
  oversized or undecodable receive closes the pipe. Frames are only decoded after the host's
  owner gate.
- `tunnel-protocol.ts`: `/owner/tunnel?port=&family=4|6`, raw bytes per binary message with TCP
  flow control kept end to end. The host answers `101` only once its loopback connection is open
  (`TUNNEL_STATUS`: 400 bad target, 403 the listener's own port, 409 not attached, 502
  unreachable, 503 over `MAX_CONCURRENT_TUNNELS`).
- `build-identity.ts`: see below.

`ownerHostWireContract` (`src/core/features/client-mode/api/owner-contract.ts`) mounts
`session` (`attach`, `ping`, `events`, `hostUpdateState`, `requestHostUpdate`), `bridge` (OS
notifications and external-open requests the client carries out), and `desktop`
(`desktopWireContract`, filtered by the routing table).

## Host Owner Tier

`src/main/host/remote-access/owner/`, created by `RemoteAccessService.attach`. It is inert until
owner access is turned on (`ownerAccess` in `remote-access.json`, off by default): routes answer
404, and the window, notification sink and external opener are touched only on attach.

| File | Role |
| --- | --- |
| `owner-access.ts` | Tier composition, settings operations, device and tunnel bookkeeping, `hostBootId`. |
| `owner-auth.ts` | Network rule: no `Origin`; with `tailscaleOnly` (default) only `tailscale serve` or direct loopback, optionally limited to `allowedLogins`. |
| `owner-upgrade.ts` | Gate for both owner sockets: no Origin, network rule, owner bearer token. 404 off, 403 network rule, 401 bad credential. |
| `owner-session.ts` | One controller per connection; nothing under `bridge.*`/`desktop.*` answers before `attach` on that connection. Every attached owner connection is served at once: `attach` never answers `busy` and ignores `takeover` (both, and `superseded`, stay in the contract, dormant). A `desktop` connection attaching for a device that already has one closes the older one quietly (a reconnect); `web` tabs of one device coexist. Every `bridge.*`/`desktop.*` call runs with the connection as its Wire caller (`core/primitives/wire-caller/node/caller-context.ts`). Host-update verbs answer before attach. |
| `owner-desktop-filter.ts` | Maps `desktop.<domain>.<path>` to the host's desktop controller when host-served. |
| `owner-pairing-route.ts` | Owner-only pairing codes (never the ordinary ones). A headless host issues its first code through `POST /api/owner/pairing-code` over direct loopback with the token in `<userData>/owner-setup.token`. |
| `owner-bridge.ts` | Per connection. Banners go to the host's own sink and every attached client; an external open goes to the calling client, else to the host when it is attended and its window is the active viewer (or no owner is attached), else to the most recently active client; a banner click is addressed to the viewer of the device it happened on. |
| `tunnel-endpoint.ts` | Loopback tunnels for a device with an attached connection only (409 otherwise), never to the listener's own port. A device's tunnels close when its last attached connection leaves, on revoke, or on an access change. |
| `electron-host-ports.ts` | Electron side of the tier, kept out so the rest tests without Electron. |

Owner devices (`kind: 'owner'`) pair only through the owner route and are refused on the ordinary
`/wire`. Treat this tier as security-sensitive: an owner credential reaches terminals and files.
Revoking or signing out a device, turning browsers off, and turning owner access off close the
sockets and drop that device's viewers at once (no reconnect grace); a listener restart closes
sockets only, so clients keep the grace to reconnect. `status().attachedClients` lists every
attached client in the owner access card.

## Many Viewers

The host window, any number of desktop clients and any number of browser tabs are live against one
host at once (stage 1 of [`docs/chorus/multi-client-plan.md`](../../docs/chorus/multi-client-plan.md)).
The host window is never closed for a client. Each loaded renderer page is a **viewer**; exactly
one viewer, the **brain**, runs the conductor's autonomous work, and every other viewer is a
**view** of it.

- **`viewers` domain** (`core/features/viewers/`, desktop Wire, `forward` in the routing table,
  served by the host's main process; never in the paired-device contracts). A page says `hello`
  with a `viewerId` minted at load (`core/primitives/viewer/browser/viewer-identity.ts`); the host
  derives its kind (`host-window`, `desktop-client`, `web-client`) and device scope (`'host'` or
  the owner `deviceId`) from the Wire caller, never from the page. Pages `beat` every 5 s and at
  once on input after 5 s idle; `bye` on `pagehide`. A viewer is dropped on `bye`, when the host
  window closes or its renderer dies, 30 s after its owner connection closed without a re-binding
  beat, or after 45 s without a beat (owners only). `viewers.state` lists the viewers, the
  `holder`, `releasing`, `claimant`, the lease `epoch`, and the `active` viewer (the one with the
  latest input; it moves only on input, with 2 s hysteresis, and is null until someone types).
- **Caller identity.** Every viewer-keyed call and `inbox`/`notices` subscription must come from
  that viewer's own origin (kind and device; for owners its bound connection, or a re-bind once
  that closed). A `hello` reusing another origin's id is refused.
- **Brain lease** (`node/brain-lease.ts`, pure). Rank: explicit claim > desktop client > host
  window > web client, on attended and headless hosts alike, so an attached desktop client runs
  the conductor exactly as it did before (talk line, "place agents where I am looking") and a
  browser tab is always a view unless it claims. Sticky: it moves only when the holder is dropped
  or a strictly higher class registers; among equals, most recently active, then earliest
  attached. A live holder that must yield is put in `releasing`; it stops its brain work (1.5 s
  budget), calls `released` and reloads as a view; the host grants after `released`, the old
  viewer's drop, or 3 s. When the holder says `bye` (a reload), the lease stays vacant up to 3 s
  for a page of the same kind and device, so a reloading brain gets it straight back. Promotion
  is in place; demotion reloads that one page. Commands: "Run the conductor on this device" /
  "Give the conductor back" (`viewers.claim`).
- **Relay** (`node/brain-relay.ts`, `api/browser/relay.ts`). The brain `publish`es values the host
  keeps per `(channel, key)` (1 MiB, 500 keys, cleared on every grant) and serves as the `mirror`
  live model; views `send` commands that reach the holder's `inbox` and return its `reply`
  (10 s; with no holder it waits 5 s, then `no-brain`); `notices` carry speech to one viewer.
  Writes are fenced by holder and epoch.
- **Conductor.** `ConductorStore`, `PlanStore`, `CallDesk` and `ChatConductorManager` keep one
  class with a role: brain work starts through `whenBrain` (`api/browser/brain-role.ts`); a view
  applies the brain's `conductor.display` and `conductor.chat` mirrors
  (`conductor/api/view-relay.ts`) and forwards the developer's input, carrying its own screen so
  "this one" means the agent in front of the sender. Dictation stays local. A reply to a view's
  voice is spoken on that view; other speech plays on the active viewer. The realtime talk line
  runs only on the brain; a view says which device it runs on.
- **Per-device presentation.** Device-scoped mementos (`defineMemento({ scope: 'device' })`) are
  stored as `<id>` for the host window and `<id>@<deviceId>` for a client, which starts from the
  host's value without writing it: navigation, history, sidebar, panel layouts, pane layout, task
  chrome, terminal and diff selection, project view and chrome, and `canvas.view` (camera,
  location, panes, project filter) over the shared `canvas.board`. The board's automatic writers
  run only on the brain.
- **Terminals.** Each PTY has one size **driver** recorded on the host (`claimPtySize`,
  `releasePtySize`, the `ptySize` live model). The active viewer, or the first to size an
  unclaimed PTY, drives; other viewers keep the PTY's size and scale the grid down to fit, and
  swallow terminal queries so a shared PTY gets one reply. A driver that unmounts the terminal
  hands it back; entries of departed viewers and exited PTYs are forgotten. `terminals.changes`
  tells every viewer to refetch a task's terminal list.
- **Sounds** play only on the active viewer (on all while none is active yet).

End-to-end check: `apps/emdash-desktop/tooling/e2e/multi-client.mjs` starts an isolated host and
drives two browser tabs through the scenario above (usage in its header).

## Web Client

A browser can be the owner client too: the host serves this same renderer at `/app/` with a
page-side stand-in for the thin main process. See
[remote access](remote-access.md#web-client-full-ui-in-a-browser). It reads `clientModeRouting`
like `client-controllers.ts` does, so a new domain classified here is handled there as well; a
new `local` or `custom` domain needs an entry in `web-client/browser/web-controllers.ts` too
(typecheck enforces it).

## Build Identity

Client and host must run the same build. `resolveBuildIdentity` (`src/main/owner-link/`) reads
the commit from `<resources>/build-provenance.json` in packaged builds; dev runs have no commit.
`buildsCompatible` (`src/core/features/client-mode/api/build-identity.ts`) compares commits when
both know one, otherwise versions. A mismatch makes `session.attach` fail with `build-mismatch`
and blocks the link; the client can still call `requestHostUpdate` to bring the host forward
(see [unattended host updates](remote-access.md#unattended-host-updates)). Unpackaged runs may
set `MAESTRO_SKIP_BUILD_CHECK=1`.

## Renderer

The client main process loads the renderer with `?maestroClient=1`
(`core/primitives/client-mode/api/client-mode-search.ts`). `isClientMode()`
(`core/primitives/client-mode/browser/client-mode.ts`) reads it once; `useHostPlatform()` gives
the host's platform for decisions about where projects and terminals live. `renderer/main.tsx`
awaits `runClientGate` (pairing, connecting, blocked panels) before booting the UI, and
`App.tsx` mounts `ConnectionOverlay`. Features hide or swap client-irrelevant controls behind
`isClientMode()` (tray icon, open-in menus, local directory pickers, drop handling).

**Temporary disconnects.** The workspace stays open for reading, copying, navigation and local
drafts, with a retry banner instead of a modal. Only known read-only queries and live subscriptions
can wait for a new connection. Host commands (including terminal input, prompts, permissions and
file writes) fail rather than queue or replay; submit them again once reconnected. An operation
already sent before the drop may have run: check the refreshed state before repeating it.
A refusal, revoked pairing or takeover locks the workspace until access is restored.

Desktop wake and browser resume check the link immediately. Probes share one adaptive heartbeat;
suspend retires the old socket. The browser checks that pairing actually set its device cookie.
A timed-out or failed sign-out is not confirmation: retry, or revoke the device on the host.

**Local mode stays inert.** Without the search parameter every client branch is off and the
local app behaves exactly as before. Boundary tests enforce it:

- `client-mode/browser/local-mode-guard.test.ts`: client-mode UI is imported only from
  `renderer/main.tsx` and `renderer/App.tsx`, every mount site (including the title bars'
  `ClientTitlebarStatus`) is guarded by `isClientMode()`, and nothing reads the client session at
  import time.
- `client-mode-routing.test.ts`: `src/main/client/` is imported only by `entry/main.ts`, and
  `primitives/client-mode/browser` only from renderer code.
- `entry/main.test.ts`: the client bootstrap never loads without the switch.

When adding a client-only branch, guard it with `isClientMode()` and keep the local path
unchanged; add a mount site to the guard test only when the feature UI must be imported elsewhere.

## Key Files

| Path | Role |
| --- | --- |
| `src/main/client/` | Thin client main process |
| `src/main/owner-link/` | Endpoints, V8 transport, tunnel protocol, build identity |
| `src/main/host/remote-access/owner/` | Host owner tier |
| `src/core/features/viewers/` | Viewers, brain lease, relay, PTY size arbitration |
| `src/core/manifests/shared/client-mode-routing.ts` | Per-domain routing table |
| `src/core/features/client-mode/api/` | Owner and client-session contracts, build identity, host update schemas |
| `src/core/features/client-mode/browser/` | Gate, overlay, connection pill, session store |
| `src/core/primitives/client-mode/` | `isClientMode()`, host platform, title-bar slot |
| `src/core/features/remote-access/browser/components/owner-access-card.tsx` | Host-side owner access settings |
