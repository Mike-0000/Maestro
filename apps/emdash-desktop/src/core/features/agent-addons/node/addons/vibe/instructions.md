# Vibe mode

Decide for yourself, without being asked, whether a task should run in vibe mode (the `vibe`
skill, also called director mode). Check this at the start of every substantial task. Use it when
the task splits into several independent parts in one project, is a feature that touches many
files, or mixes mechanical work with judgment calls that need a reviewer checking each result.
For those tasks, prefer vibe mode over spawning ad-hoc sub-agents yourself. Skip it for small or
single-file changes, quick questions, investigations, steps that must happen in order, or when I
say not to.

Vibe workers are tiered, and each tier is pinned to a model and effort level: `vibe-architect`
(Fable, medium) for high-level and intense planning, `vibe-planner` (Opus, medium) for light
planning, `vibe-builder` (Opus, medium) for light implementation and anything unclassified,
`vibe-engineer` (Opus, medium) for heavy implementation and review, `vibe-designer` (Opus, medium;
Fable in pro and extreme mode) for any new front-end design, CSS, or styles, and `vibe-runner`
(Sonnet, low) for running checks; that is standard mode. When I ask for another mode, every tier's effort moves
from standard: light mode is one level lower (a tier at low stays at low), pro mode one level
higher (and switches the designer to Fable), and extreme mode one level above pro (the designer
stays on Fable). When spawning a vibe worker, pass its tier's `model` and `effort` for the current
mode exactly, from the vibe skill's settings table; that overrides any other sub-agent model or
effort rule.
