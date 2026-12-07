import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PtySizeTarget } from './pty-size-sync';

const targets = vi.hoisted(() => [] as PtySizeTarget[]);

// The real size arbitration needs the host; here the test drives the terminal as the sync would.
vi.mock('./pty-size-sync', () => ({
  PtySizeSync: class {
    answersQueries = true;
    constructor(_sessionId: string, target: PtySizeTarget) {
      targets.push(target);
    }
    fit() {}
    request() {}
    setMounted() {}
    dispose() {}
  },
}));

const { FrontendPty } = await import('./pty');

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  targets.length = 0;
});

/** A 1000 px window whose main column is a flex item (min-width: auto), as in the task view. */
function layout() {
  const window = document.createElement('div');
  Object.assign(window.style, { display: 'flex', width: '1000px', height: '400px' });
  const sidebar = document.createElement('div');
  Object.assign(sidebar.style, { width: '200px', flex: '0 0 auto' });
  const column = document.createElement('div');
  Object.assign(column.style, { flex: '1 1 auto', display: 'flex', flexDirection: 'column' });
  const pane = document.createElement('div');
  Object.assign(pane.style, { flex: '1 1 auto' });
  column.appendChild(pane);
  window.append(sidebar, column);
  document.body.appendChild(window);
  cleanups.push(() => window.remove());
  return { window, column, pane };
}

function frame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

describe('FrontendPty scaled follower', () => {
  it('keeps its pane at the width its layout gives it while showing a wider PTY', async () => {
    const { window, column, pane } = layout();
    const pty = new FrontendPty('project-1:task-1:terminal-1');
    cleanups.push(() => pty.dispose());
    pty.mount(pane);
    await frame();
    const target = targets[0];
    if (!target) throw new Error('no size target');

    // The driver's PTY is far wider than this 800 px column.
    target.resizeGrid(300, 40);
    target.showScaled({ cols: 300, rows: 40 });
    await frame();

    expect(column.getBoundingClientRect().width).toBe(800);
    expect(pane.getBoundingClientRect().width).toBe(800);
    const windowBox = window.getBoundingClientRect();
    const grid = pty.terminal.element?.getBoundingClientRect();
    if (!grid) throw new Error('terminal not opened');
    // Scaled down to fit inside the column, centred.
    expect(grid.left).toBeGreaterThanOrEqual(windowBox.left + 200 - 0.5);
    expect(grid.right).toBeLessThanOrEqual(windowBox.right + 0.5);
    expect(grid.width).toBeLessThan(800.5);

    // Driving again restores the normal fill-the-pane layout (the driver fits its grid to it).
    target.showScaled(null);
    target.resizeGrid(80, 20);
    await frame();
    expect(pty.terminal.element?.style.position).toBe('');
    expect(pty.terminal.element?.style.transform).toBe('');
    expect(pty.terminal.element?.getBoundingClientRect().width).toBe(800);
  });
});
