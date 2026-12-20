import { describe, expect, it } from 'vitest';
import { besidePaneTarget } from './task-composition-selectors';

function layout(...panes: [paneId: string, kinds: string[]][]) {
  return {
    groups: panes.map(([paneId, kinds]) => ({
      paneId,
      pane: { resolvedTabs: kinds.map((kind) => ({ kind })) },
    })),
  };
}

describe('besidePaneTarget', () => {
  it('splits a new pane when only the agent is open', () => {
    expect(besidePaneTarget(layout(['agent', ['acp-chat']]), 'file')).toBe('right');
  });

  it('reuses the side pane for every later open instead of splitting again', () => {
    const view = layout(['agent', ['conversation']], ['side', ['file']]);
    expect(besidePaneTarget(view, 'file')).toEqual({ paneId: 'side' });
    expect(besidePaneTarget(view, 'markdown')).toEqual({ paneId: 'side' });
    expect(besidePaneTarget(view, 'media-review')).toEqual({ paneId: 'side' });
  });

  it('prefers the side pane that already holds this kind', () => {
    const view = layout(['agent', ['acp-chat']], ['docs', ['markdown']], ['files', ['file']]);
    expect(besidePaneTarget(view, 'markdown')).toEqual({ paneId: 'docs' });
    expect(besidePaneTarget(view, 'media-review')).toEqual({ paneId: 'files' });
  });

  it('never opens over an agent or a terminal, even one sharing a pane with files', () => {
    const view = layout(['agent', ['acp-chat', 'file']], ['shell', ['terminal']]);
    expect(besidePaneTarget(view, 'file')).toBe('right');
  });

  it('picks the rightmost side pane when none holds this kind', () => {
    const view = layout(['a', ['browser']], ['agent', ['acp-chat']], ['b', ['diff']]);
    expect(besidePaneTarget(view, 'file')).toEqual({ paneId: 'b' });
  });
});
