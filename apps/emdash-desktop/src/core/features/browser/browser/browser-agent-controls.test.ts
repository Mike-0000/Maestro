import { JSDOM } from 'jsdom';
import { observable, runInAction } from 'mobx';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { taskBrowserControl } from '@core/features/browser/api/browser/task-browser-control';
import type { BrowserAutomationActor } from '@core/primitives/browser/api';
import { BrowserAgentBanner, BrowserAgentToggle } from './browser-agent-controls';

const browsers = vi.hoisted(() => ({
  leases: undefined as unknown as Map<string, { until: number; actor: BrowserAutomationActor }>,
  activity: undefined as unknown as Map<string, string>,
  isLeased: (browserId: string) => (browsers.leases.get(browserId)?.until ?? 0) > Date.now(),
  stopLease: vi.fn(async () => {}),
}));

vi.mock('@core/features/browser/contributions/browser/app-stores', () => ({
  getTaskAppBrowsers: () => browsers,
}));

vi.mock('@core/features/browser/api/browser/client', () => ({
  getBrowserClient: async () => ({}),
}));

const BROWSER = 'tab-1';

function buttons(container: HTMLElement): HTMLButtonElement[] {
  return [...container.querySelectorAll('button')];
}

function button(container: HTMLElement, text: string): HTMLButtonElement {
  const found = buttons(container).find((candidate) => candidate.textContent?.includes(text));
  if (!found) throw new Error(`No "${text}" button`);
  return found;
}

describe('task-view browser agent controls', () => {
  let dom: JSDOM;
  let root: Root;
  let container: HTMLElement;

  beforeEach(() => {
    dom = new JSDOM('<div id="root"></div>');
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.window.document);
    vi.stubGlobal('HTMLElement', dom.window.HTMLElement);
    vi.stubGlobal('Element', dom.window.Element);
    vi.stubGlobal('Node', dom.window.Node);
    vi.stubGlobal('MouseEvent', dom.window.MouseEvent);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    container = dom.window.document.getElementById('root')!;
    root = createRoot(container);
    browsers.leases = observable.map();
    browsers.activity = observable.map();
  });

  afterEach(() => {
    act(() => root.unmount());
    runInAction(() => taskBrowserControl.controls.clear());
    vi.restoreAllMocks();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
    dom.window.close();
  });

  function render(element: React.ReactElement) {
    act(() => root.render(element));
  }

  function click(target: HTMLElement) {
    void act(() => target.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })));
  }

  it('shows nothing while only the developer uses the tab', () => {
    render(React.createElement(BrowserAgentBanner, { browserId: BROWSER }));
    expect(container.textContent).toBe('');
  });

  it("names who drives the tab and stops the model's lease", () => {
    runInAction(() => {
      taskBrowserControl.setControl(BROWSER, 'agents');
      browsers.leases.set(BROWSER, {
        until: Date.now() + 60_000,
        actor: { kind: 'agent', conversationId: 'conv-1', name: 'Atlas' },
      });
    });
    render(React.createElement(BrowserAgentBanner, { browserId: BROWSER }));

    expect(container.textContent).toContain('Atlas is driving the app');
    click(button(container, 'Stop'));
    expect(browsers.stopLease).toHaveBeenCalledWith(BROWSER);

    void act(() => runInAction(() => browsers.activity.set(BROWSER, 'Conductor: click')));
    expect(container.textContent).toContain('Conductor: click');
  });

  it('takes the tab back from agents', () => {
    runInAction(() => taskBrowserControl.setControl(BROWSER, 'agents'));
    render(React.createElement(BrowserAgentBanner, { browserId: BROWSER }));

    expect(container.textContent).toContain('agents can see and use this browser');
    expect(buttons(container).some((candidate) => candidate.textContent === 'Stop')).toBe(false);
    click(button(container, 'Take back'));
    expect(taskBrowserControl.control(BROWSER)).toBe('user');
    expect(container.textContent).toBe('');
  });

  it('toggles between You and Agents through the hand-over path', () => {
    const handOver = vi.spyOn(taskBrowserControl, 'handOver').mockImplementation(async (id) => {
      runInAction(() => taskBrowserControl.setControl(id, 'agents'));
      return true;
    });
    render(
      React.createElement(BrowserAgentToggle, {
        browserId: BROWSER,
        devServerUrls: ['http://localhost:5173/'],
      })
    );

    const toggle = button(container, 'You');
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    click(toggle);
    expect(handOver).toHaveBeenCalledWith(BROWSER, ['http://localhost:5173/']);
    expect(button(container, 'Agents').getAttribute('aria-pressed')).toBe('true');

    click(button(container, 'Agents'));
    expect(taskBrowserControl.control(BROWSER)).toBe('user');
    expect(button(container, 'You')).toBeDefined();
  });
});
