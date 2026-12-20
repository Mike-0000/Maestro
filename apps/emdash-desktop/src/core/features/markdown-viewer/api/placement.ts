/**
 * Where the Markdown viewer opens, given the view on screen. Pure, so the rule can be tested
 * without the window. The answer is always a tab in the pane to the right of the file's own task
 * view.
 */

export type ViewOnScreen =
  | { readonly kind: 'task'; readonly projectId: string; readonly taskId: string }
  /** Home, settings and the other views that hold no agent windows. */
  | { readonly kind: 'other' };

export type MarkdownPlacement = {
  readonly surface: 'task';
  readonly projectId: string;
  readonly taskId: string;
  /** The task view is not on screen and has to be opened first. */
  readonly navigate: boolean;
  /**
   * The developer is in another task's view: the file waits in its own task's view, which is
   * not brought on screen, so an agent never takes the developer away from what they watch.
   */
  readonly elsewhere?: true;
};

export type MarkdownPlacementOptions = {
  /**
   * The developer asked for the file (a link, the Open button of an offer): its task view comes
   * on screen. Off for an agent presenting it, which must not pull the developer away.
   */
  readonly reveal?: boolean;
};

/**
 * A file always opens in its own task's view, never beside another task that happens to be on
 * screen: each task's pane belongs to that task's agent.
 */
export function placeMarkdown(
  view: ViewOnScreen,
  source: { readonly projectId: string; readonly taskId: string },
  options: MarkdownPlacementOptions = {}
): MarkdownPlacement {
  const own = { surface: 'task', projectId: source.projectId, taskId: source.taskId } as const;
  if (view.kind === 'task') {
    if (view.projectId === source.projectId && view.taskId === source.taskId) {
      return { ...own, navigate: false };
    }
    return options.reveal === false
      ? { ...own, navigate: false, elsewhere: true }
      : { ...own, navigate: true };
  }
  // A view without agent windows: the file opens in its own agent's task view.
  return { ...own, navigate: true };
}

/** What the agent is told once its file is open. */
export function placementMessage(title: string, placement: MarkdownPlacement): string {
  return placement.elsewhere
    ? `Opened ${title} in a pane beside the agent, in its own task view. The developer is looking at another task, so it waits there and they were told it is ready.`
    : `Opened ${title} for the developer in a pane beside the agent.`;
}
