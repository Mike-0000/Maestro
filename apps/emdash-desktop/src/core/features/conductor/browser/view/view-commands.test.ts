import { describe, expect, it, vi } from 'vitest';
import type { ConductorViewCommand } from '../../api/view-relay';
import {
  createConductorCommandHandler,
  type CommandChats,
  type CommandConductor,
} from './view-commands';

// The brain runs each command a view sent as the same action on its own stores.

function setup() {
  const plans = {
    plan: { id: 'plan-1' },
    approve: vi.fn(async () => {}),
    cancel: vi.fn(),
    dismiss: vi.fn(),
    checkConflicts: vi.fn(async () => null),
    refreshDeliveryReadiness: vi.fn(async () => {}),
  };
  const conductor = {
    runForwardedUtterance: vi.fn(),
    remoteCapture: vi.fn(),
    answerPendingFrom: vi.fn(() => true),
    pickUpCallFrom: vi.fn(() => true),
    skipCallFrom: vi.fn(() => true),
    cancelInvestigation: vi.fn(),
    dismissInvestigation: vi.fn(),
    dismissError: vi.fn(),
    clearHistory: vi.fn(),
    noteDeveloperPromptFrom: vi.fn(),
    plans,
  };
  const session = {
    send: vi.fn(),
    stop: vi.fn(),
    reset: vi.fn(async () => {}),
    setYolo: vi.fn(),
    setAutonomy: vi.fn(),
    catchUp: vi.fn(),
    attach: vi.fn(async () => {}),
  };
  const chats = {
    sessionForCommand: vi.fn((taskId: string) => (taskId === 't-1' ? session : undefined)),
  };
  const handle = createConductorCommandHandler({
    conductor: conductor as unknown as CommandConductor,
    chats: chats as unknown as CommandChats,
  });
  const run = (command: ConductorViewCommand) => handle(command, { from: 'ipad' });
  return { conductor, plans, session, chats, run, handle };
}

describe('the brain running a view command', () => {
  it('runs words with their sender, how they were said, and the sender’s screen', () => {
    const { conductor, run } = setup();
    const screen = {
      view: {
        kind: 'task' as const,
        projectId: 'proj',
        taskId: 'task-atlas',
        activeChatId: 'conv-atlas',
        visibleChatIds: ['conv-atlas'],
      },
      focus: {
        agentId: 'conv-atlas',
        surface: 'task-view' as const,
        why: 'its chat is the active tab',
      },
    };
    expect(
      run({
        type: 'utterance',
        text: 'tell this one to continue',
        source: 'voice',
        interactionId: 'i-1',
        screen,
      })
    ).toBe(true);
    expect(conductor.runForwardedUtterance).toHaveBeenCalledWith({
      text: 'tell this one to continue',
      source: 'voice',
      interactionId: 'i-1',
      from: 'ipad',
      screen,
    });
  });

  it('passes captures, answers, calls, dismissals and developer prompts to the conductor', () => {
    const { conductor, run } = setup();
    run({ type: 'capture', phase: 'start', interactionId: 'c-1', origin: 'user' });
    run({ type: 'capture', phase: 'end', interactionId: 'c-1' });
    run({ type: 'pending', action: 'confirm', id: 4 });
    run({ type: 'pending', action: 'cancel', id: 5 });
    run({ type: 'call', action: 'pickUp', id: 'call-1' });
    run({ type: 'call', action: 'skip', id: 'call-2' });
    run({ type: 'investigation', action: 'cancel' });
    run({ type: 'investigation', action: 'dismiss' });
    run({ type: 'dismissError' });
    run({ type: 'clearHistory' });
    run({ type: 'developerPrompt', conversationId: 'conv-atlas' });
    expect(conductor.remoteCapture.mock.calls).toEqual([
      ['start', 'c-1', 'user'],
      ['end', 'c-1', undefined],
    ]);
    expect(conductor.answerPendingFrom.mock.calls).toEqual([
      ['confirm', 4],
      ['cancel', 5],
    ]);
    expect(conductor.pickUpCallFrom).toHaveBeenCalledWith('call-1');
    expect(conductor.skipCallFrom).toHaveBeenCalledWith('call-2');
    expect(conductor.cancelInvestigation).toHaveBeenCalledTimes(1);
    expect(conductor.dismissInvestigation).toHaveBeenCalledTimes(1);
    expect(conductor.dismissError).toHaveBeenCalledTimes(1);
    expect(conductor.clearHistory).toHaveBeenCalledTimes(1);
    expect(conductor.noteDeveloperPromptFrom).toHaveBeenCalledWith('conv-atlas');
  });

  it('runs plan actions only on the plan the view saw', () => {
    const { plans, run } = setup();
    expect(run({ type: 'plan', action: 'approve', planId: 'plan-1' })).toBe(true);
    run({ type: 'plan', action: 'cancel', planId: 'plan-1' });
    run({ type: 'plan', action: 'dismiss', planId: 'plan-1' });
    run({ type: 'plan', action: 'checkConflicts', planId: 'plan-1' });
    run({ type: 'plan', action: 'refreshDeliveryReadiness', planId: 'plan-1' });
    expect(plans.approve).toHaveBeenCalledTimes(1);
    expect(plans.cancel).toHaveBeenCalledTimes(1);
    expect(plans.dismiss).toHaveBeenCalledTimes(1);
    expect(plans.checkConflicts).toHaveBeenCalledTimes(1);
    expect(plans.refreshDeliveryReadiness).toHaveBeenCalledTimes(1);
    expect(run({ type: 'plan', action: 'approve', planId: 'plan-old' })).toBe(false);
    expect(plans.approve).toHaveBeenCalledTimes(1);
  });

  it("runs chat actions on that task's session", () => {
    const { chats, session, run } = setup();
    const image = { id: 'img', name: 'a.png', mediaType: 'image/png' as const, data: 'AAAA' };
    run({ type: 'chat', taskId: 't-1', action: 'send', text: 'why?', images: [image] });
    run({ type: 'chat', taskId: 't-1', action: 'stop' });
    run({ type: 'chat', taskId: 't-1', action: 'reset' });
    run({ type: 'chat', taskId: 't-1', action: 'setYolo', on: true });
    run({ type: 'chat', taskId: 't-1', action: 'setAutonomy', on: false });
    run({ type: 'chat', taskId: 't-1', action: 'catchUp' });
    run({ type: 'chat', taskId: 't-1', action: 'attach' });
    expect(chats.sessionForCommand).toHaveBeenCalledWith('t-1');
    // A task the brain does not know gets nothing.
    expect(run({ type: 'chat', taskId: 't-unknown', action: 'send', text: 'hi' })).toBe(false);
    expect(session.send).toHaveBeenCalledTimes(1);
    expect(session.send).toHaveBeenCalledWith('why?', [image]);
    expect(session.stop).toHaveBeenCalledTimes(1);
    expect(session.reset).toHaveBeenCalledTimes(1);
    expect(session.setYolo).toHaveBeenCalledWith(true);
    expect(session.setAutonomy).toHaveBeenCalledWith(false);
    expect(session.catchUp).toHaveBeenCalledTimes(1);
    expect(session.attach).toHaveBeenCalledTimes(1);
  });

  it('refuses a payload that is not a command', () => {
    const { handle, conductor } = setup();
    expect(() => handle({ type: 'utterance', text: 5 }, { from: 'ipad' })).toThrow();
    expect(() => handle('hello', { from: 'ipad' })).toThrow();
    expect(conductor.runForwardedUtterance).not.toHaveBeenCalled();
  });
});
