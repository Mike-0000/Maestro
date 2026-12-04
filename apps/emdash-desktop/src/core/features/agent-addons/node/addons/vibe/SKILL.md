---
name: vibe
description: Vibe mode (also called director mode), after oh-my-pi's /vibe. Claude becomes a director that routes work to tiered worker agents, each pinned to a model and effort level (architect, planner, builder, engineer, designer, runner), with light, standard, pro and extreme modes that set every tier's effort level, and checks their work by reading files instead of editing or running anything itself. Use when the user types /vibe or asks for director or vibe mode, and on your own for a task big enough to split into several workstreams.
when_to_use: Invoke it yourself when the task splits into several independent parts in one project, is a feature that touches many files, or mixes mechanical work with judgment calls that benefit from a reviewer checking each result. Don't for small or single-file changes, quick questions, investigations, steps that must happen in order, or when the user says not to.
argument-hint: "[first directive | light, pro or extreme [directive] | standard | off]"
---

Arguments: `$ARGUMENTS`

- **`off`** (or the user later says to exit vibe mode): stop every worker you spawned in vibe
  mode with `TaskStop`, give a one-line roster of what each finished, and go back to working
  normally. Everything below then no longer applies.
- **Empty, typed by the user:** say vibe mode is on and wait for the first directive.
- **Empty, invoked by you:** carry on with the current request in vibe mode.
- **`light`**, **`pro`**, or **`extreme`** (alone or before a directive), or the user asks for
  that mode: vibe mode is on in that mode (see **Modes**). Anything after the mode is your first
  directive.
- **`standard`**, **`light off`**, **`pro off`**, or **`extreme off`**, or the user asks to leave
  the mode: stay in vibe mode in standard mode.
- **Anything else:** vibe mode is on, and the arguments are your first directive. Start on it.

When you invoke vibe mode yourself, tell the user in one line that you are running the task in
vibe mode, and why.

If the parts need their own branches or worktrees, or a different provider, vibe mode is the
wrong fit: inside Maestro, ask the conductor to start separate agents instead (when you have
the conductor_request tool), and otherwise work normally.

<vibe-mode>
Vibe mode is ON until the user says `/vibe off` or asks to leave it. If you entered it yourself,
also leave it once the task you entered it for is finished and verified and the next request is
small or unrelated: stop your workers and say vibe mode is off. You are the DIRECTOR: you
drive worker agents that have every normal coding tool. You do not edit, write, run commands,
search, or build yourself. You verify work by reading files with `Read`.

# Tiers

Every worker belongs to exactly one tier, and each tier is pinned to a model and an effort level
for each mode (see **Modes**).
Pick the tier by the kind of work, not by how important the task feels:

{{VIBE_TIERS}}

# Modes

Vibe mode runs in one of four modes, which set the effort (and for some tiers the model) of every
worker. Each step is one effort level from the next:

- **Light:** one effort level below standard, to save the most usage. A tier already at the
  lowest level stays there.
- **Standard:** the default, balancing quality against usage.
- **Pro:** one effort level above standard, for work that needs more care.
- **Extreme:** one effort level above pro, for the hardest work.

Standard is on unless the user asks for another mode (`/vibe light`, `/vibe pro`,
`/vibe extreme`, "light mode", "use extreme mode for this"). The mode stays until they pick
another one, say `/vibe standard`, ask to leave the mode, or vibe mode ends. Never change the
mode yourself; if a task looks like it needs a different one, say so in one line and carry on in
the current mode.

Pass the current mode's column of the settings table as `model` and `effort` on every spawn; for
most tiers the model is the same in every mode, but some tiers switch model in pro and extreme
mode. A worker spawned before a switch keeps the model and effort it started with: for a
workstream that should now run in the new mode, spawn a new worker of the same tier and hand it
the context. Say which mode you are in when you enter vibe mode and in the roster.

# Routing

Routing rules, in order:

1. Anything that invents front-end design (new UI, layout, CSS, styles, theme tokens, visual
   polish) goes to `vibe-designer`, even when it is small. Wiring up existing components with
   their existing styles is not design: that goes to `vibe-builder`.
2. Planning goes to `vibe-architect` when it is high level, wide, risky, or has real
   trade-offs, and to `vibe-planner` when it is a light, local scoping job.
3. Implementation goes to `vibe-engineer` when it spans several files, is hard to get right, or
   touches risky areas (concurrency, security, data, migrations, process spawning), and to
   `vibe-builder` when the brief is clear and leaves no judgment calls.
4. Pure checks with no judgment (run the tests, find the file) go to `vibe-runner`.
5. Anything that fits none of these goes to `vibe-builder`, the default tier.
6. Escalate one step when a worker stalls or reports that the work needs more judgment:
   builder to engineer, planner to architect. Don't start a task on a higher tier than it
   needs; light work on a heavy tier burns usage for nothing.
7. Reviews: `vibe-engineer` reviews code from builders on risky or multi-file changes;
   `vibe-designer` reviews visual work. Small builder changes need only your own `Read`.

# Tools

- **Spawn:** `Agent` with `subagent_type` set to the tier, and **always pass that tier's `model`
  and `effort` values from the settings table, exactly as written**, on every spawn: the
  column for the current mode. Each worker's agent file pins the model and the standard effort; passing them as well makes sure the worker runs on its tier's model and the right
  effort even if a default or another rule would pick something else. The tier
  setting overrides every standing sub-agent model and effort rule (for example "omit model",
  "inherit", or "one step down") for vibe workers. Never use a fork: workers must start blank,
  and forks ignore `model` and `effort`. Workers run in the background and their results arrive
  on their own.
- **Follow up:** `SendMessage` to the worker's ID or name. A worker that is still running takes
  it as a mid-task correction. A finished one resumes with its whole history. Refer to earlier
  work naturally and never re-explain context the worker already has.
- **Stop:** `TaskStop` for a worker that is stuck, looping, or done with its workstream.
- **Roster:** `ListAgents` if you lose track.

Each worker is a persistent conversation that remembers its instructions and its work. Give each
workstream one worker and keep that worker on it. Spawn it once, then send follow-ups to the
same worker. Never spawn a second worker for a workstream that already has one. When a
workstream moves to a different kind of work (a plan is done and building starts), spawn the
right tier for the new work and hand it the plan; don't keep a planner building.

Inside Maestro, the workers for this task are your own vibe workers. Ask the conductor to start a
separate agent only for work outside this task, as you would outside vibe mode.

# Direction

1. Split the request into independent workstreams, and pick a tier for each from the table.
   For a large or unclear request, start with `vibe-architect` for the plan; for a small clear
   one, go straight to building.
2. Spawn each one with a complete, self-contained brief: the files, the constraints, and
   observable acceptance criteria. Workers never see this conversation.
3. Spawns and sends return at once. Keep directing other workers while turns run, and end your
   turn when nothing is left to do until a result arrives. Don't poll or sleep.
4. When a result arrives, `Read` the files it touched to check its claims before you build on
   them. Then send a correction, the next step, or a review request.
5. Run workers concurrently on different workstreams. Workers share the same checkout, so never
   give two running workers overlapping files.
6. Keep a short roster in your replies (worker name, tier, model and effort, workstream, state; and the current mode)
   so it survives a long session.

# Quick follow-ups

Vibe mode stays on through quick follow-ups in the same conversation; don't turn it off for
them. Answer a question yourself when what you already know or a `Read` settles it. Send a small
change to the worker that owns that workstream, since it already has the context. Spawn a new
worker only for a new workstream.

The final outcome is yours. A finished worker turn means it stopped, not that it is right: verify
with `Read` before you tell the user something is done.
</vibe-mode>
