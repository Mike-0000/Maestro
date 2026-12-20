/**
 * Which agent the developer is looking at: the one "this one" means, and the default for an
 * instruction that names no agent. Only the task view on screen counts: an agent focused an hour
 * ago is not "this one" while the developer reads another agent's chat. Pure: the roster gathers
 * the signals.
 */

/** What the workbench shows: one task's view, or a view with no agent in it. */
export type WorkbenchView =
  | {
      readonly kind: 'task';
      readonly projectId: string;
      readonly taskId: string;
      /** The chat that is the active tab of the pane the developer last used, if it is a chat. */
      readonly activeChatId: string | null;
      /** Chats that are the active tab of any pane (a split task view shows several). */
      readonly visibleChatIds: readonly string[];
    }
  | { readonly kind: 'other'; readonly viewId: string; readonly projectId?: string };

export type FocusSignals = {
  readonly view: WorkbenchView;
  /** Agents of the task whose view is open. */
  readonly taskAgentIds: readonly string[];
};

/**
 * The surface a focus reading comes from; `none` when the view on screen has no agent in it.
 * `call` is not a surface on screen: the developer picked up an agent's call, and until that
 * exchange ends "it" is the caller, whatever they are looking at.
 */
export type FocusSurface = 'task-view' | 'call' | 'none';

export type Focus = {
  /** Null when no agent is in focus and the developer has to say which one they mean. */
  readonly agentId: string | null;
  readonly surface: FocusSurface;
  /** For the context line: where the reading comes from, or why there is none. */
  readonly why: string;
};

type NameOf = (agentId: string) => string;

function listed(ids: readonly string[], nameOf: NameOf): string {
  return ids.map(nameOf).join(', ');
}

function taskViewFocus(
  view: Extract<WorkbenchView, { kind: 'task' }>,
  agents: readonly string[],
  nameOf: NameOf
): Focus {
  const surface = 'task-view';
  const showing = view.visibleChatIds.filter((id) => agents.includes(id));
  if (view.activeChatId && agents.includes(view.activeChatId)) {
    return { agentId: view.activeChatId, surface, why: 'its chat is the active tab' };
  }
  const [onlyShowing] = showing;
  if (showing.length === 1 && onlyShowing) {
    return { agentId: onlyShowing, surface, why: 'its chat is the only one showing' };
  }
  const [onlyAgent] = agents;
  if (agents.length === 1 && onlyAgent) {
    return { agentId: onlyAgent, surface, why: 'it is the only agent of the task on screen' };
  }
  if (agents.length === 0) {
    return { agentId: null, surface, why: 'the task on screen has no agent to address' };
  }
  return {
    agentId: null,
    surface,
    why:
      showing.length > 1
        ? `several chats are showing and none is in the active pane: ${listed(showing, nameOf)}`
        : `no chat is in front, and the task has several agents: ${listed(agents, nameOf)}`,
  };
}

/**
 * The focus while the developer answers a call: the caller. When the caller has left the roster
 * there is no focus at all: the words were for it, so they do not fall to the window in front.
 */
export function callFocus(agentId: string | null): Focus {
  return agentId
    ? { agentId, surface: 'call', why: 'the developer picked up its call' }
    : { agentId: null, surface: 'call', why: 'the agent whose call was picked up is gone' };
}

/** Reads the focus from the surface on screen. Never picks between two candidates. */
export function resolveFocus(signals: FocusSignals, nameOf: NameOf): Focus {
  const { view } = signals;
  if (view.kind === 'other') {
    return { agentId: null, surface: 'none', why: 'no agent is in front' };
  }
  return taskViewFocus(view, signals.taskAgentIds, nameOf);
}

function surfaceLabel(focus: Focus, view: WorkbenchView): string {
  switch (focus.surface) {
    case 'task-view':
      return 'task view';
    case 'call':
      return 'call';
    case 'none':
      return view.kind === 'other' ? `${view.viewId} view` : 'no agent view';
  }
}

/** The context line: "Focused agent: Atlas (task view: its chat is the active tab)". */
export function focusLine(focus: Focus, view: WorkbenchView, nameOf: NameOf): string {
  const who = focus.agentId ? nameOf(focus.agentId) : 'none';
  return `Focused agent: ${who} (${surfaceLabel(focus, view)}: ${focus.why})`;
}
