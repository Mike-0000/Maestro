# Multi-client, stage 1: one brain, many views

Status: implemented on `feat/web-full-client` (workstreams A to F). Section 0 lists where the build
differs from the plan below; the plan text is kept as written, with notes where it changed. The
architecture as built is documented in `agents/architecture/client-mode.md` ("Many Viewers") and
`agents/architecture/remote-access.md`. Paths are relative to `apps/emdash-desktop/src/` unless they
start with `packages/`, `agents/` or `docs/`.

> **The canvas was removed (2026-12).** Everything below about the canvas (`canvas.board`,
> `canvas.view`, the composed board handle, tiles, desks, regions, the note-drop reaction and the
> brain-only canvas writers) is history. What remains: the agents' spoken names live in the shared
> `agents.names` memento, written only by the brain; every agent is shown in its own task view,
> whose navigation and pane layout are device-scoped like the other mementos listed in 1.10. The
> end-to-end script checks the brain's new task and conversation in both views' sidebars and task
> tabs instead of on the canvas.

Goal: the host's own window, desktop clients (`--maestro-client`) and browsers at `/app/` are all
live at once against one host. Every one shows the same agents, terminals and conductor, and can
type to agents and type or talk to the conductor. Nobody is kicked off. Exactly one renderer (the
**brain**) runs the conductor's autonomous logic; every other renderer is a **view**.

## 0. As built

Differences from the plan, from the commits and the end-to-end run:

- **Lease ranking** (1.2): claim > desktop client > host window > web client, on attended and
  headless hosts alike (`viewers/node/brain-lease.ts`; `headless` is still passed but changes
  nothing). A connected desktop client always runs the conductor, exactly as before many
  viewers (talk line, "place agents where I am looking"); on an attended host that demotes the
  host window, which reloads once as a view. Browsers are always views unless they claim.
- **Reload grace** (1.3): when the holder says `bye` (a page reload), the lease stays vacant up to
  3 s (`LEASE_VACANCY_GRACE_MS`) and goes straight to a page of the same kind and device scope
  that says `hello` in that window, so a reloading brain client does not bounce the lease to the
  host window. A viewer that outranks the departed holder ends the wait; a claimant's reloaded
  page keeps its claim. Holders dropped by a closed connection or a missed beat keep the 30 s /
  45 s rules. The state carries a `claimant` field.
- **Active viewer** (1.1, 1.3): moves only on input, never on `hello`; it is null until a viewer
  beats with input, and only viewers that have had input inherit it when the active one leaves.
  Notification sounds play on every viewer while none is active.
- **Identity checks** (1.4): every viewer-keyed call and `inbox`/`notices` subscription must come
  from the viewer's own origin (kind and device; for owners its bound connection, or a re-bind once
  that closed). A `hello` reusing an id of another origin is refused. Service timers run outside
  the caller's AsyncLocalStorage context.
- **Revocation** (1.6): revoke, sign-out, turning browsers off and turning owner access off drop
  the affected viewers at once (`viewersService.dropDevice`, `dropAllOwners`) and move the lease
  without the reconnect or reload grace; a listener restart closes sockets only. A connection's
  bridge mount is made on attach, not when the socket opens.
- **PTY sizes** (1.8): an entry whose driver is no longer a viewer counts as no driver; a mounted
  terminal with no live driver claims the PTY; only the sole or active viewer resizes before the
  host answers; failed claims retry with backoff. New `releasePtySize`: a driver whose terminal
  unmounts (with other viewers present) or is disposed hands the PTY back. Entries are forgotten
  for departed drivers, PTY exit and deleted terminals.
- **Client boot**: a client whose `viewers.hello` never answers shows the client gate's
  could-not-start page with Retry after 15 s, and continues if the answer arrives later.
- **Conductor** (1.5, 1.9; commit `25671b202`): news is said on a viewer only while it is
  connected and was used last, otherwise on the brain; the brain's own words and its agents'
  requests read the brain's screen, a view's screen applies only to that view's words. Demotion
  cancels the running turn, the code check and the pending action and swaps the real chat
  conductors for copies without handing back held decisions. The display is capped in size
  (`capDisplay`); view commands are bounded and never create a conductor for an unknown task.
- **End to end** (section 3, workstream F): `apps/emdash-desktop/tooling/e2e/multi-client.mjs`
  covers the browser half of the scenario; results and what it does not cover are in section 3.

## 1. Design decisions

### 1.1 Terms

- **Viewer**: one loaded renderer page. It mints `viewerId = crypto.randomUUID()` at page load.
  Kinds: `host-window`, `desktop-client`, `web-client`. The kind is derived by the host from how
  the call arrived, never declared by the page.
- **Device scope**: `'host'` for the host window, the paired owner `deviceId` for a client. Used
  to key per-device presentation state.
- **Brain lease**: the host's record of which viewer is the brain. One holder or none.
- **Active viewer**: the viewer with the most recent user input. Drives audio, terminal size and
  where "open this in a browser" lands. Independent of the lease.

### 1.2 Who holds the lease (changed from the agreed direction, see why)

> As built, the table below was replaced by one order for every host: claim > desktop client >
> host window > web client (section 0). The reasoning about the Xvfb window still holds; the
> difference is that an attended host's window also yields to a connected desktop client.

The agreed rule was "the host window when it exists, else the most recently active client". The
host always has a window: `bootWindow` (`main/bootstrap/boot/phases/window.ts`) creates it
unconditionally, closing it only hides it (`main/host/window.ts` `close` handler), and a headless
Linux host runs under `Xvfb` (`scripts/host/maestro-host-run.sh`), so its window exists but nobody
can see, hear or speak to it. Under the agreed rule the Xvfb window would always be the brain, and
the developer's PC client would lose what it has today and what cannot be forwarded in stage 1:
the realtime talk line (it "is the conductor while it is open", `talk/browser/talk-store.ts`), and
"place new agents where I am looking". So the rule is ranked by class and depends on whether the
host is attended:

| Class | Attended host (default) | Headless host (`MAESTRO_HOST_SERVICE=1`) |
| --- | --- | --- |
| 4 | explicit claim (`viewers.claim`) | explicit claim |
| 3 | host window | desktop client |
| 2 | desktop client | host window |
| 1 | web client | web client |

- The lease is **sticky**. It moves only when (a) the holder is dropped, or (b) a registered
  viewer has a strictly higher class than the holder. Among equal class: most recently active,
  then earliest attached. It never follows activity, so walking from the PC to the iPad moves
  nothing.
- A browser tab is the weakest holder on purpose: a backgrounded tablet tab is suspended.
- Result on a normal desktop: the host window is always the brain; clients and the iPad are
  views. Result on the Linux rig: the PC client is the brain while attached (as today), the iPad
  is a view, and 30 s after the PC goes away the Xvfb window takes over in place (today: window
  recreated after 60 s).

### 1.3 Lease protocol

New desktop Wire domain **`viewers`** (`core/features/viewers/`), classified `FORWARD` in
`clientModeRouting`, served by the host's main process. It is reachable only from the host window
and the owner tier; it must never be added to `remoteDeviceWireContract` or
`maestroHostWireContract`.

```ts
// core/features/viewers/api/contract.ts
viewerSchema = { viewerId, kind: 'host-window'|'desktop-client'|'web-client', name, platform,
                 deviceId: string|null, attachedAt, lastActiveAt, connected: boolean }
viewersStateSchema = {
  epoch: number,              // +1 on every grant
  holder: string | null,      // viewerId of the brain
  releasing: string | null,   // old holder asked to stop; nobody is brain meanwhile
  active: string | null,      // most recently active viewer
  viewers: Viewer[],
}
viewersContract = defineContract({
  hello:   procedure({ input: { viewerId, name, platform }, output: { kind, scope: string } }),
  beat:    procedure({ input: { viewerId, active: boolean }, output: { known: boolean } }),
  bye:     procedure({ input: { viewerId }, output: z.void() }),
  state:   liveModel({ key: z.void(), states: { state: liveState({ data: viewersStateSchema }) } }),
  claim:   procedure({ input: { viewerId, claim: boolean }, output: z.void() }),
  released: procedure({ input: { viewerId, epoch }, output: z.void() }),
  // relay (1.5)
  publish: procedure({ input: { viewerId, epoch, channel, key, value: z.unknown() }, output: z.void() }),
  mirror:  liveModel({ key: { channel, key }, states: { value: liveState({ data: z.unknown().nullable() }) } }),
  send:    fallible({ input: { viewerId, channel, payload: z.unknown() }, data: z.unknown(),
                      error: { type: 'no-brain'|'timeout'|'failed', message } }),
  inbox:   eventStream({ key: z.string() /* viewerId */, event: { id, from, channel, payload } }),
  reply:   procedure({ input: { viewerId, id, ok: boolean, value: z.unknown() }, output: z.void() }),
  notices: eventStream({ key: z.string() /* viewerId */, event: viewerNoticeSchema }), // e.g. { type:'say', text, kind }
  // terminals (1.8)
  claimPtySize: procedure({ input: { viewerId, sessionId, cols, rows },
                            output: { driver: string, cols, rows } }),
  ptySize: liveModel({ key: z.string() /* sessionId */, states: { value: liveState({ data: { driver, cols, rows }.nullable() }) } }),
});
```

Host rules (`core/features/viewers/node/`, pure and clock-injected):

- `hello` registers or re-binds the viewer. Kind and scope come from the **caller context**
  (1.4): no owner caller means `host-window` / `'host'`; an owner caller gives
  `desktop-client` or `web-client` and `scope = deviceId`. At most one `host-window` viewer: a
  new one replaces the old (a reload).
- `beat` every 5 s, and at once (at most 1/s) on the first input after 5 s idle. `active: true`
  stamps `lastActiveAt` with the **host's** clock. It also re-binds the viewer to the connection
  it arrived on, which is how a client survives a link reconnect. `known: false` tells the page
  to `hello` again. `active` moves to another viewer only when the current one has had no input
  for 2 s.
- A viewer is dropped on `bye` (sent on `pagehide`), when the host window closes or its renderer
  dies, when its owner connection closed and no `beat` re-bound it within **30 s**, or (owner
  kinds) after **45 s** without a beat. The host-window viewer has no beat timeout: a hidden
  window's timers are throttled.
- Handover. If the holder is gone: `holder = next, epoch += 1` immediately. If the holder is
  alive and must yield: `releasing = holder, holder = null`; the old brain stops its brain work,
  flushes, calls `released({ viewerId, epoch })` and reloads itself; on `released`, on the old
  viewer being dropped, or after **3 s**, the host grants to whoever ranks first then. Every
  grant clears the relay's mirror cache.
- A renderer is the brain iff `state.holder === myViewerId`. **Promotion is in place** (a view
  becomes the brain with no reload). **Demotion reloads that one renderer**: a renderer that was
  the brain and sees `releasing === me`, or any state where it is no longer the holder, runs its
  stop callbacks (1.5 s budget), calls `released`, then `window.location.reload()` and comes back
  as a view. Views never reload on a lease change. This is the stage 1 trade: the conductor store
  is 7.5k lines of turn state that has no safe in-place teardown, and demotion is rare (headless
  host window when the PC attaches, or an explicit claim elsewhere).
- Fencing: `publish`, `reply` and the `inbox` key are accepted only from `state.holder`; stale
  `epoch` is dropped.
- Races. Two views promoted at once: impossible, the host grants one `holder`. Old and new brain
  overlapping: prevented by `releasing` (nobody is brain until `released` or 3 s). A client brain
  whose link is down keeps acting locally with its calls queued; inside 30 s it re-binds and
  nothing changed; after 30 s it finds another holder on reconnect and demotes itself. Its queued
  calls can still land once; accepted for stage 1.
- What a handover loses: the brain's in-memory conductor state (a plan awaiting approval, a
  pending confirmation, open agent requests, queued announcements, the finished-turn watch list).
  That is what attach and detach lose today. Chat-conductor threads are saved on the host and
  are picked up by the new brain; decision holds are re-read by `DecisionDesk.start` (`open()`).

### 1.4 Caller identity

No change to `packages/wire`. A Node `AsyncLocalStorage` in
`core/primitives/wire-caller/node/caller-context.ts`:

```ts
type WireCaller = { kind: 'owner'; connectionId: string; sessionId: string; deviceId: string;
                    client: 'desktop' | 'web' };
runWithWireCaller<T>(caller: WireCaller, fn: () => T): T;
currentWireCaller(): WireCaller | undefined;   // undefined: the host window or an in-process caller
```

`OwnerSessions.connectionController` wraps `target.controller.call(...)` for `bridge.*` and
`desktop.*` in `runWithWireCaller`. Controllers that care call `currentWireCaller()`; nothing else
changes signature. `OwnerConnectionIdentity` gains `client: 'desktop' | 'web'`, set by the route
that accepted the socket (`createOwnerWireRoute` vs `web-client-routes`).

### 1.5 How views see the conductor and send it input

The paired-phone path (`remoteAccess.publishConductorState` / `conductorCommands`) is the model,
but it is not reused as is: it lives in the remote-access listener, carries a HUD-only snapshot,
and has no replies. It stays unchanged for phones (its bridge becomes brain-only). Views use the
generic relay in `viewers`:

- Brain to views: `publish(channel, key, value)`; the host keeps the latest value per
  `(channel, key)` (1 MiB per value, 500 keys, cleared on grant) and serves it as the `mirror`
  live model, so a late view gets the current value.
- View to brain: `send(channel, payload)`; the host emits it on the holder's `inbox`, waits for
  `reply` (10 s), and returns it. With no holder it waits up to 5 s for one, then `no-brain`.
- Brain to one viewer: `notices` (speech, see 1.9).

Conductor channels (`core/features/conductor/api/view-relay.ts`):

| Channel | Key | Value / payload |
| --- | --- | --- |
| `conductor.display` (mirror) | `''` | `ConductorDisplay`: everything the HUD reads: `phase, activity, busy, lastUtterance, reply, replyAt, replyOrigin { viewerId, speak }, error, pending, calls { current, waiting, canPickUp }, callOnLine, investigation, lastInvestigation, plan (incl. awaitingApproval), vocabulary` |
| `conductor.chat` (mirror) | `taskId` | `ChatConductorDisplay`: `status, busy, entries, chatIds, yolo, autonomy` |
| `conductor` (send) | | `ConductorViewCommand` |

```ts
type ViewFocus = { conversationId: string | null; taskId: string | null };
type ConductorViewCommand =
  | { type: 'utterance'; text; source: 'voice' | 'typed'; interactionId; focus: ViewFocus }
  | { type: 'pending'; action: 'confirm' | 'cancel'; id }
  | { type: 'plan'; action: string; args: unknown[] }        // the PlanStore actions plan-panel.tsx calls
  | { type: 'call'; action: 'pickUp' | 'skip'; id }
  | { type: 'investigation'; action: 'cancel' | 'dismiss' }
  | { type: 'dismissError' }
  | { type: 'chat'; taskId; action: 'send'|'stop'|'reset'|'setYolo'|'setAutonomy'|'catchUp'; args: unknown[] };
```

`send` resolves when the brain accepted the command, not when the turn ended; progress arrives
through the mirror.

The view keeps the **same store classes** so no HUD or panel component changes:

- `ConductorStore` gets a role. `activate()` keeps what every renderer needs (voice transcript,
  capture, vocabulary and tap-gate handlers, `refreshStatus`, the note-drop reaction). Everything
  autonomous moves to `activateBrain()`, run on promotion. In the view role the display fields
  are set from `conductor.display` (`applyDisplay`), `PlanStore` and `CallDesk` likewise, and the
  public actions forward: `handleUtterance` is the single forward point for words
  (`hearTranscript` and `submitTyped` keep their local routing through `chatFor`/`toChat`, which
  works because `chats.front.session` is a mirror session); `confirmPending`, `cancelPending`,
  `pickUpCall`, `skipCall`, `cancelInvestigation`, `dismissInvestigation`, `dismissError` and the
  plan actions forward too. Dictation (`intent === 'dictation'`) stays local: it types into the
  agent in front of that viewer.
- The brain runs a forwarded utterance as `handleUtterance(text, 'typed', interactionId)` with
  two additions: `replyOrigin = { viewerId, speak: source === 'voice' }`, and the sender's
  `focus` is used for that turn wherever the turn would read "the agent in front" (the seam is
  the workbench-view reader seeded in `conductor/browser/roster.ts` and `captureFront`). This is
  required, not optional: without it "tell this one to continue" from the iPad would act on the
  agent in front on another screen. If a deictic target cannot be resolved from the sender's
  focus the brain asks which agent.
- `ChatConductorManager` in the view role does not follow saved threads and creates no ports;
  `session(taskId)` returns a mirror session (same class in a `mirror` mode, or a small class
  with the surface the panel uses: `status, busy, entries, chatIds, yolo, autonomy, send, stop,
  reset, setYolo, setAutonomy, catchUp`; draft and images stay local). On promotion it drops the
  mirror sessions and runs the real `activate()`.
- Brain-only, started through `whenBrain(start)` (`viewers/api/browser/brain-role.ts`), in
  `conductor/contributions/browser/app-stores.ts`: restart-stall watcher, remote voice bridge,
  agent-request bridge, `ConductorStore.activateBrain()` (attention pipeline, finished-turn
  relay, calls), `ChatConductorManager` brain activation with the decision desk, and the talk
  line. `DecisionDesk.dispose` must not send `claim([])` when stopping for a handover (the new
  brain's claim replaces the set); it still does on a real shutdown. Decision-gate claims are
  therefore not keyed by caller: only the brain claims.
- Talk line (realtime): brain only in stage 1. In a view `TalkStore` stays closed and reports
  "the talk line runs on <brain's name>"; push-to-talk and the typed box work. A viewer that
  wants the line calls `viewers.claim` ("Run the conductor on this device").

### 1.6 Host window, owner sessions, reloads

- `host-window-suspension.ts` is deleted. The host window is never destroyed for a client.
- `OwnerSessions`: `active` becomes a set of attached connections. `attach` never answers `busy`
  and ignores `takeover`; both stay in the contract, dormant, as does `superseded`. One rule
  survives: a `desktop` connection attaching for a `deviceId` that already has an attached
  `desktop` connection closes the older one quietly (one window per profile, so it is a
  reconnect whose old socket is not yet known dead). `web` connections of one device coexist
  (two tabs). `isAttached()` in the connection controller means "this connection attached".
  `notifyHostQuitting` goes to all. `onActiveChanged` is replaced by
  `onAttachedChanged({ attached, joined?, left? })`.
- `owner-access.ts`: bridge installed on 0 to 1, removed on 1 to 0. When a connection leaves,
  only that device's tunnels close, and only if the device has no other attached connection.
  `tunnels.isAttached(deviceId)` is true for any attached connection of the device. It tells the
  viewers service about closed connections.
- `brainEpoch` stays in `ownerAttachDataSchema` and is always `0`. Clients (`main/client/host-link.ts`,
  `web-client/browser/web-link.ts`) reload only when `hostBootId` changes.
- `status().attachedClient` becomes `attachedClients: [...]` (`remote-access/api/contract.ts`),
  listed in `owner-access-card.tsx`. Every viewer toasts once when a new device joins, from
  `viewers.state` diffs.
- Client windows turn background throttling off (`main/client/bootstrap.ts`), so a minimized
  client keeps beating and, when it is the brain, keeps its timers.

### 1.7 Bridge: banners, external opens, notification clicks, sounds

- Banners go to the host's own sink **and** every attached client (a composite sink registered
  under the `system` id while any owner is attached).
- The bridge controller becomes per connection (`bridge.connect(connectionId)`), so an event can
  reach one client. External opens go to: the calling connection when `currentWireCaller()` is an
  owner; otherwise the host's own opener when the host is attended and its window is the active
  viewer or no owner is attached; otherwise the most recently active owner viewer's connection.
- A notification click navigates only the device it happened on: `notificationDeliveryEventSchema`
  `open` gains `viewerId?: string`; `bridge.notificationOpened` stamps the viewer bound to the
  calling connection; the host's own banner click stamps the host-window viewer; the renderer's
  `delivery-listener.ts` ignores `open` events addressed to another viewer.
- Notification sounds play only on the active viewer.

### 1.8 Terminals

- Size. Each PTY has one **driver** viewer recorded on the host (`ptySize` live model). A viewer
  showing session S calls `claimPtySize` before resizing; the host accepts when the caller is the
  active viewer, or S has no entry, or the recorded driver is no longer registered, or the caller
  already is the driver; it returns the entry. Only the driver calls `resizeBackend`. Any other
  viewer sets its xterm to the PTY's `cols`/`rows` and scales the grid down to fit its pane
  (never up; letterboxed), instead of resizing the PTY. A viewer that becomes active re-claims
  the terminals it has mounted. No change to `packages/core` runtimes or their contracts.
- Queries. Only the driver answers terminal queries. Other viewers swallow them with xterm parser
  hooks (DA1/DA2/DA3, DSR, DECRQM, XTVERSION, window reports, OSC 4/10/11/12 `?`, DECRQSS,
  XTGETTCAP, kitty `CSI ? u`) and skip the custom DECRQM answer in `use-pty.ts`. Typing still
  works everywhere: a keystroke makes that viewer active within a second.
- List. `terminals` gains `changes: eventStream({ key: z.void(), event: { projectId, taskId } })`,
  emitted by the desktop terminals controller after create, delete and rename; the renderer's
  terminal manager refetches that task's list.
- Closing a conversation view on one viewer is already harmless: `dehydrateConversation` returns
  for ACP and `TuiConversationProvider.detachSession` is a no-op. Nothing to do.

### 1.9 Audio

Microphones and speakers are per device. Speech the brain produces goes through one private
`speakOut` in `ConductorStore` (replacing the direct `voice.speak/announce/say` call sites):

- A reply to a forwarded voice utterance is voiced by the sender: the view speaks `reply` when
  `replyOrigin.viewerId === me && replyOrigin.speak`.
- Anything else (announcements, calls) plays on the **active viewer**: locally when that is the
  brain, otherwise as a `notices` `say` event to that viewer while the brain treats itself as
  muted for that line (shown, not said). Remote speech is fire-and-forget: the brain does not
  wait for it to finish.
- `voice.events` is one broadcast stream: verify that `voice-store.ts` ignores stream and TTS
  events for ids it did not open (as `remote-voice.ts` does with `ownedSpeech`), and fix if not.

### 1.10 Per-device presentation state

- `defineMemento` gains `scope?: 'shared' | 'device'` (default `shared`). For a device-scoped
  definition the wire key's `mementoId` is `<id>` when the device scope is `'host'` and
  `<id>@<scope>` otherwise. No table or row migration: the host's stored values keep their keys,
  unknown ids already get the default retention in `persistence.ts`, and `deleteOrphans` works by
  subject. A client reading a device-scoped memento that has no row yet takes the host's value as
  its starting point (read once, not written back until it changes).
- Device-scoped: `workbench.navigation`, `workbench.history`, `workbench.sidebar`,
  `workbench.panel-layouts`, `tasks.pane-layout`, `tasks.panel-layouts`, `tasks.chrome`,
  `tasks.terminal-selection`, `tasks.diff-selection`, `projects.view`,
  `projects.workspace-chrome`, and the new `canvas.view`.
- Canvas. `canvas.board` stays shared and keeps its schema (v5). New device-scoped `canvas.view`
  holds `viewport`, `location`, `panes`, `projectFilter`. `CanvasStore` is not rewritten: it
  still sees one `CanvasBoardState` through a composed handle
  (`canvas/api/browser/stores/board-handle.ts`) whose `value` is the board overlaid with the view
  and whose `update` writes only the part that changed (structural compare; no write when
  neither did). The view fields left inside `canvas.board` are legacy: used to seed
  `canvas.view` when it has no row, then ignored on read and carried unchanged on write.
- Automatic writers of shared canvas state run only on the brain: `ensureLayout`, `homeStrays`,
  `repairDesk`, `gatherVisitors`, the gone-agent cleanup and title syncing (`titlesOwed`), plus
  anything else in `canvas-store.ts` that writes the board or calls the host from a reaction or
  timer and not from a gesture. They run once on promotion. Consequence, accepted for stage 1:
  "the region I am looking at" for automatic placement and gathering desks is the brain's.

### 1.11 Small things

- A second answer to an ACP permission (`invalid_state`) is treated as "already answered": no
  error surface, the live model removes the prompt.
- `conductor.appendTrace/appendLog`: views write only their own voice-capture traces; turn traces
  come from the brain.

## 2. Workstreams

Order: **A** first (its contract and browser API in a first commit unblock the rest), then **B, C,
D, E** in parallel, then **F**. No file is owned twice.

### A. Viewers domain and caller context (foundation)

Owns:
- new `core/primitives/wire-caller/node/caller-context.ts` (+ test)
- new `core/primitives/viewer/browser/viewer-identity.ts`: `viewerId`, `deviceScope(): Promise<string>`,
  `setDeviceScope()`; the host window resolves `'host'` synchronously (`!isClientMode()`)
- new `core/features/viewers/`: `api/contract.ts`, `api/schemas.ts`, `api/browser/client.ts`,
  `api/browser/brain-role.ts` (`brainRole.isBrain/isActive/state` observables,
  `whenBrain(start: () => (() => void | Promise<void>))`, demotion flow),
  `api/browser/relay.ts` (`publishMirror`, `mirror(channel, key)`, `sendToBrain`, `onBrainCommand`,
  `onNotice`, `notify`), `api/browser/pty-size.ts`, `browser/viewer-session.ts` (hello, beats,
  input tracking, `bye`, join toast), `contributions/browser/app-stores.ts`,
  `contributions/commands.ts` ("Run the conductor on this device" / "Give the conductor back"),
  `node/viewer-registry.ts`, `node/brain-lease.ts` (pure `pickHolder`), `node/brain-relay.ts`,
  `node/pty-size-board.ts`, `node/viewers-service.ts` (singleton; `connectionClosed(id)`,
  `hostWindowGone()`, `viewerOfConnection(id)`, `connectionOfViewer(id)`, `activeOwnerViewer()`,
  `hostWindowViewerId()`), `node/wire-controller.ts`, `node/index.ts`, tests beside each
- `core/manifests/shared/desktop-wire-contract.ts`, `core/manifests/node/controllers.ts`,
  `core/manifests/shared/client-mode-routing.ts` (+ its snapshot),
  `core/manifests/browser/app-scoped-stores.ts` (viewer session first in the list),
  `core/manifests/shared/command-catalog.ts`

Consumed by: B (`caller-context`, `viewers-service` hooks), C (`brain-role`, `relay`), D
(`viewer-identity`, `brain-role`), E (`brain-role`, `pty-size`).

Tests: `brain-lease.test.ts` (class table for attended and headless, stickiness, claim, equal
class tie-break); `viewer-registry.test.ts` (hello/beat/bye, re-bind after connection close,
30 s grace, 45 s timeout, host-window replace and no timeout, active hysteresis);
`viewers-service.test.ts` (handover: `releasing`, `released`, 3 s timeout, epoch, mirror cleared,
fencing of `publish`/`reply`); `brain-relay.test.ts` (send/reply, timeout, no-brain wait, caps);
`pty-size-board.test.ts`; `caller-context.test.ts`; `brain-role.test.ts` (start on promotion,
stop + `released` + reload on demotion, with an injected `reload`); routing snapshot updated.

Accept: two fake viewers against the controller: exactly one `holder` at every state emission;
killing the holder promotes the other within the stated times; a view's `send` reaches the
holder's `inbox` and returns its `reply`; `viewers` is absent from the paired-device contracts.

### B. Owner tier: many owners, host window kept, bridge routing

Owns: `main/host/remote-access/owner/owner-session.ts`, `owner-access.ts`, `owner-bridge.ts`,
`tunnel-endpoint.ts`, `electron-host-ports.ts`, `web-client-routes.ts`, their tests;
`host-window-suspension.ts` and its test (delete); `main/host/remote-access/remote-access-service.ts`;
`main/host/window.ts` (call `viewersService.hostWindowGone()` on `closed` and
`render-process-gone`); `main/host/external-opener.ts` (export the default opener);
`main/host/notifications/system-notification-sink.ts`; `core/services/notifications/api/schemas.ts`,
`core/services/notifications/browser/delivery-listener.ts`;
`core/features/client-mode/api/owner-contract.ts`; `core/features/remote-access/api/contract.ts`,
`core/features/remote-access/browser/components/owner-access-card.tsx`;
`main/client/host-link.ts`, `main/client/bootstrap.ts`, `main/client/adapters/notifications.ts`,
`main/client/adapters/external-open.ts`; `core/features/web-client/browser/web-link.ts`,
`web-controllers.ts`.

Changes: 1.4 (wrap calls in `runWithWireCaller`), 1.6, 1.7.

Tests: `owner-session.test.ts` (two devices attached at once, both served; no `busy`; desktop
same-device re-attach closes the old socket; two web connections of one device coexist; detach of
one leaves the other served; `notifyHostQuitting` reaches all; caller context visible inside a
desktop call; nothing under `bridge.*`/`desktop.*` before attach, unchanged);
`owner-access.test.ts` (bridge install/remove at 0↔1; tunnels of device X survive device Y
leaving and close when X's last connection leaves; `attachedClients`; no window port);
`owner-bridge.test.ts` (banner to host sink and every client; external open to the caller, to the
active owner, to the host; `notificationOpened` stamps the caller's viewer);
`tunnel-endpoint.test.ts` (409 only when the device has no attached connection);
`web-client-routes.test.ts` (two cookies, two live sockets); `host-link.test.ts` and the web-link
test (no reload on `brainEpoch`, reload on `hostBootId`); `owner-link.e2e.test.ts` extended with
a second client; delivery-listener test for addressed `open`.

Accept: with a client attached the host window still exists and renders; a second client attaches
without the first seeing `superseded` or a reload; revoking one device closes only its sockets
and tunnels; turning owner access off closes all, as before.

### C. Conductor: brain and view

Owns: `core/features/conductor/contributions/browser/app-stores.ts`;
`conductor/browser/conductor-store.ts`, `plan-store.ts`, `call-desk.ts`, `roster.ts`,
`remote-voice-bridge.ts`, `agent-request-bridge.ts`, `restart-stall.ts`;
`conductor/browser/chat-conductor/manager.ts`, `session.ts`, `decision-desk.ts`;
new `conductor/api/view-relay.ts` (schemas for the display, chat display and commands) and
`conductor/browser/view/` (`conductor-display.ts` build/apply, `view-commands.ts` brain-side
executor, `chat-mirror-session.ts`); `core/features/talk/browser/talk-store.ts` and the talk
`contributions/browser/app-stores.ts`; `core/features/voice/browser/voice-store.ts` (only if the
1.9 check fails); the HUD only where a view needs a line of text (talk line notice).

Changes: 1.5 and 1.9.

Tests: `conductor-display.test.ts` (build then apply round-trips every HUD field);
`view-commands.test.ts` (each command calls the brain method; utterance carries origin and
focus); new `conductor-view-role.test.ts` (in the view role `activate()` installs no attention,
relay, stall or bridge work; `handleUtterance`, `confirmPending`, `cancelPending`, call and plan
actions forward and change no local turn state; dictation stays local; promotion starts brain
work exactly once); `manager.test.ts` (view role follows no saved threads and makes no decision
claims; promotion swaps mirror sessions for real ones); `decision-desk.test.ts` (no `claim([])`
on handover stop); `remote-voice-bridge.test.ts` and `restart-stall.test.ts` (not started in a
view); talk-store test (line stays closed in a view); a `speakOut` routing test (sender voices
its own reply; other speech goes to the active viewer; brain silent when it is not active).

Accept: with two renderers on one host, an agent that needs attention is announced once, a
stalled session gets one "Continue working", a held decision is taken once; text typed in the
view's conductor box produces a reply shown on both; a plan proposed for a view's request can be
approved from either; a chat-conductor thread streams on both and accepts messages from both.

### D. Per-device state: mementos and canvas

Owns: `core/primitives/mementos/api/define-memento.ts`, `core/primitives/mementos/browser/memento-client.ts`,
`primitives/mementos/README.md`, `core/services/mementos/node/persistence.ts` (retention policy
looked up by the id before `@`); `core/primitives/navigation/api/mementos.ts`;
`core/features/tasks/contributions/mementos.ts`, `workbench/contributions/mementos.ts`,
`projects/contributions/mementos.ts`; `core/features/canvas/contributions/mementos.ts`,
`canvas/api/browser/stores/canvas-store.ts`, new `canvas/api/browser/stores/board-handle.ts`;
`core/manifests/shared/memento-catalog.ts`; `renderer/main.tsx` (await `deviceScope()` before
`initMementos` in client mode; attach the composed canvas handle).

Changes: 1.10.

Tests: `define-memento.test.ts` and `memento-client.test.ts` (key is `<id>` for `'host'`,
`<id>@<scope>` otherwise; shared definitions unchanged; seed from the host's row on first read
without writing; transient store keyed the same way); `persistence.db.test.ts` (scoped ids take
the base id's retention; orphan deletion removes scoped rows); new `board-handle.test.ts` (a
viewport change writes only `canvas.view`; a tile move writes only `canvas.board`; an identical
update writes nothing; seeding from legacy fields); canvas-store tests that the automatic writers
do nothing in a view and run on promotion.

Accept: two viewers pan, zoom, switch desks, change tasks and resize panels independently; a tile
moved on one moves on the other; with both idle, no memento writes occur (watch the host log or
the mementos table `updated_at`); the host window's own layout is exactly as before the upgrade.

### E. Terminals and chat races

Owns: `core/features/terminals/api/wire-contract.ts`, `terminals/node/wire-controller.ts`,
`terminals/browser/pty/use-pty.ts`, `use-pty-pane-resize.ts`, `xterm-host.ts`,
`terminals/api/browser/pty/pty.ts` (owns `resizeBackend`),
`terminals/api/browser/task-terminal/terminal-manager.ts`;
`core/features/conversations/browser/acp/acp-chat-store.ts`, `acp-live-session.ts`,
`acp-chat-panel.tsx` (permission race only).

Changes: 1.8, 1.11 (permission).

Tests: resize tests (a non-driver never calls `resizeBackend` and sets its xterm to the published
size; becoming active claims and resizes; first sizer wins on an empty entry); a query test (a
non-driver emits nothing on `onData` for DA/DSR/DECRQM input, a driver replies once);
`wire-controller.test.ts` (`changes` emitted on create, delete, rename); terminal-manager test
(refetch on event); acp-chat-store test (`invalid_state` on a permission answer raises nothing).

Accept: a TUI agent shown on a wide desktop and a narrow tablet keeps the size of whichever was
used last, the other shows it scaled and whole, and nothing redraws while neither is touched; a
terminal created on one viewer appears on the other without a reload; `printf '\e[c'; read` in a
shared shell receives one reply.

### F. End-to-end check and docs

Owns: `agents/architecture/client-mode.md`, `agents/architecture/remote-access.md`,
`docs/chorus/remote-rig.md`, and a new script under `apps/emdash-desktop/tooling/` for the
scenario below. Runs after A to E.

## 3. Risks and verification

Risks:

- **Owner tier security.** The gate is unchanged (`owner-upgrade.ts`, `owner-auth.ts`, web
  origin and cookie checks). What changes is concurrency, so re-verify: nothing under
  `bridge.*`/`desktop.*` answers before `attach` on that connection; revoke and "owner access
  off" close every socket and tunnel of the affected devices; a tunnel is refused for a device
  with no attached connection. `viewerId` is not a credential: every owner is fully trusted and
  can already reach terminals; it only fences accidents. Keep `viewers` out of the paired-device
  contracts (a phone must not publish conductor state or move the lease).
- **Data.** No Drizzle migration. Mementos: new ids only; host values untouched; a client's first
  run seeds from the host. `canvas.board` keeps schema v5. Rolling back to an older build leaves
  `@scope` rows that are ignored and age out.
- **Desktop client regressions.** The client stops being the brain on an attended host: the talk
  line there needs "Run the conductor on this device"; automatic canvas placement follows the
  host window. On the headless rig the client stays the brain. Client and host must still be the
  same build (`buildsCompatible`), so contract changes need no version negotiation.
- **Local mode.** A host with owner access off has one viewer: the host window is granted the
  lease on its first `hello` and behaves as today. Brain work now starts after the wire answers
  instead of at store construction; check boot timing and that nothing brain-only is missed when
  `hello` is slow.
- **Demotion reload** cuts a turn in flight on the old brain. Rare by construction; log it.
- **Throttled timers** on a hidden host window delay beats (harmless, no timeout) and already
  slow the conductor today.
- **Handover state loss** as listed in 1.3.

End to end (F), as run: `node tooling/e2e/multi-client.mjs` (from `apps/emdash-desktop`, with
`playwright-core` on `NODE_PATH`; usage in the script's header) starts an isolated host with a
seeded `remote-access.json` and `host-settings.json`, passes onboarding in the host window through
its DevTools port, pairs two Edge contexts (1500x950 and 1000x760) through the pairing form, and
reads `viewers.state`, the conductor display mirror and PTY size entries from each page by tapping
its Wire MessagePort traffic. Against `25671b202` it passed 34 of 35 checks: both browsers attached
and live together with the host window listed and holding the lease; no reload and no "took
over"; typed conductor input in one browser forwarded once and the brain's reply (the no-API-key
answer) shown in both, one distinct reply; a terminal created in one browser listed in the other
without reload, typing in either reaching the shell, the driver following the last typist, the
PTY taking the active window's size and the other keeping it scaled; closing one browser leaving the other working with its terminal. The one
failure: in the narrower browser the task's main column is laid out at the driver's terminal
width (about 1195 px in a 1000 px window), so the right part of the agent's TUI and of the
terminal drawer is cut off at the window edge. Not covered by the script: a desktop client (the
lease handover and host-window reload), a renderer crash, an ACP chat and a concurrent permission
answer, a spoken reply, and a conductor turn with an API key (the turn log is not
written for the no-key answer, so "one turn" counts mirrored replies).

The plan's scenario, for reference:

1. From `apps/emdash-desktop`: build, then start Electron with `EMDASH_USER_DATA_DIR=<tmp>` and
   `EMDASH_DB_FILE=<tmp>/emdash.db`. Turn on owner access and "Also allow browsers" (settings UI,
   or `remote-access.json` before start). Get owner pairing codes from
   `POST /api/owner/pairing-code` on loopback with `<userData>/owner-setup.token`.
2. With `playwright-core` and Edge, open two browser contexts (two cookies, so two devices) at
   `http://127.0.0.1:<port>/app/`, pair each. Optionally start a desktop client with
   `--maestro-client=e2e` and `MAESTRO_SKIP_BUILD_CHECK=1`.
3. Assert, reading `viewers.state` from each page and the host log:
   - three viewers, one `holder` (the host window), no page reloaded after the second and third
     attached, the host window still exists;
   - a terminal created in context 1 appears in context 2; typing in either reaches the shell;
     with different viewport sizes only the active one resizes the PTY and the other is scaled;
   - an ACP chat streams in all three; answering a permission in two at once shows no error;
   - typed conductor input in context 2 shows its reply in all three, and exactly one turn ran
     (one `runTurn` in the host log);
   - closing context 1 leaves context 2 and its tunnels working;
   - lease handover: start the host with `MAESTRO_HOST_SERVICE=1`, attach a desktop client: it
     becomes `holder`, the host window reloads once and is a view; quit the client: the host
     window is `holder` within about 30 s with no reload; a browser attached throughout never
     reloads;
   - destroying the host window's renderer (crash) on an attended host promotes a client in
     place.

## 4. Left for stage 2

- The conductor in a host worker instead of a renderer: no lease, no handover state loss, no
  demotion reload, open agent requests and the finished-turn watch list kept on the host.
- The realtime talk line from a view (audio on the view, turn logic on the brain).
- Waiting for remote speech to finish, and call pick-up timing on a non-brain device.
- In-place demotion.
- The conductor log panel (`recentTrace`) in views; live refresh of conductor and voice settings
  across viewers.
- PTY size from paired phones (`remote.resize`) joining the driver arbitration; per-terminal
  presence so a query is answered when the driver has the terminal unmounted.
- Removing the dormant `busy`/`takeover`/`superseded`/`brainEpoch` contract members and the
  blocked panel's take-over button.
