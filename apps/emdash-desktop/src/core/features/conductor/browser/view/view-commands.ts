import { conductorViewCommandSchema, type ConductorViewCommand } from '../../api/view-relay';
import type { ChatConductorManager } from '../chat-conductor/manager';
import type { ConductorStore } from '../conductor-store';

/** What the executor needs of the conductor store (the brain's). */
export type CommandConductor = Pick<
  ConductorStore,
  | 'runForwardedUtterance'
  | 'remoteCapture'
  | 'answerPendingFrom'
  | 'pickUpCallFrom'
  | 'skipCallFrom'
  | 'cancelInvestigation'
  | 'dismissInvestigation'
  | 'dismissError'
  | 'clearHistory'
  | 'noteDeveloperPromptFrom'
  | 'plans'
>;

/** What the executor needs of the chat conductors (the brain's). */
export type CommandChats = Pick<ChatConductorManager, 'sessionForCommand'>;

/**
 * The brain's side of the views' input: runs a `ConductorViewCommand` a view sent, as the same
 * action on this page's stores. The answer is whether the command applied; it resolves once the
 * command is taken, not when what it started is over (progress reaches the view by the mirror).
 * A payload that is not a command throws, which the sender sees as a failure.
 */
export function createConductorCommandHandler(deps: {
  conductor: CommandConductor;
  chats: CommandChats;
}): (payload: unknown, context: { from: string }) => boolean {
  return (payload, { from }) =>
    runConductorCommand(deps, conductorViewCommandSchema.parse(payload), from);
}

export function runConductorCommand(
  { conductor, chats }: { conductor: CommandConductor; chats: CommandChats },
  command: ConductorViewCommand,
  from: string
): boolean {
  switch (command.type) {
    case 'utterance':
      conductor.runForwardedUtterance({
        text: command.text,
        source: command.source,
        interactionId: command.interactionId,
        from,
        screen: command.screen,
      });
      return true;
    case 'capture':
      conductor.remoteCapture(command.phase, command.interactionId, command.origin);
      return true;
    case 'pending':
      return conductor.answerPendingFrom(command.action, command.id);
    case 'call':
      return command.action === 'pickUp'
        ? conductor.pickUpCallFrom(command.id)
        : conductor.skipCallFrom(command.id);
    case 'investigation':
      if (command.action === 'cancel') conductor.cancelInvestigation();
      else conductor.dismissInvestigation();
      return true;
    case 'dismissError':
      conductor.dismissError();
      return true;
    case 'clearHistory':
      conductor.clearHistory();
      return true;
    case 'developerPrompt':
      conductor.noteDeveloperPromptFrom(command.conversationId);
      return true;
    case 'plan':
      return runPlanCommand(conductor.plans, command.action, command.planId);
    case 'chat':
      return runChatCommand(chats, command);
  }
}

function runPlanCommand(
  plans: CommandConductor['plans'],
  action: Extract<ConductorViewCommand, { type: 'plan' }>['action'],
  planId: string
): boolean {
  // The view saw another plan: this one was not what the developer acted on.
  if (plans.plan?.id !== planId) return false;
  switch (action) {
    case 'approve':
      void plans.approve();
      return true;
    case 'cancel':
      plans.cancel();
      return true;
    case 'dismiss':
      plans.dismiss();
      return true;
    case 'checkConflicts':
      void plans.checkConflicts();
      return true;
    case 'refreshDeliveryReadiness':
      void plans.refreshDeliveryReadiness();
      return true;
  }
}

function runChatCommand(
  chats: CommandChats,
  command: Extract<ConductorViewCommand, { type: 'chat' }>
): boolean {
  // A task this page does not know gets no conductor of its own from a view's command.
  const session = chats.sessionForCommand(command.taskId);
  if (!session) return false;
  switch (command.action) {
    case 'send':
      session.send(command.text ?? '', command.images ?? []);
      return true;
    case 'stop':
      session.stop();
      return true;
    case 'reset':
      void session.reset();
      return true;
    case 'setYolo':
      session.setYolo(command.on === true);
      return true;
    case 'setAutonomy':
      session.setAutonomy(command.on === true);
      return true;
    case 'catchUp':
      session.catchUp();
      return true;
    case 'attach':
      void session.attach();
      return true;
    case 'dismissCard':
      if (command.key) session.dismissCard(command.key);
      return true;
    case 'answerCard':
      if (command.key) session.answerCard(command.key, command.text ?? '');
      return true;
    case 'dismissNote':
      if (command.key) session.dismissNote(command.key);
      return true;
    case 'readNote':
      if (command.key) session.markNoteRead(command.key);
      return true;
  }
}
