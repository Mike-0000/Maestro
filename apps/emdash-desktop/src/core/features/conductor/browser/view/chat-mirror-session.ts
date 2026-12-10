import { reaction } from 'mobx';
import { log } from '@core/primitives/logging/browser/logger';
import {
  CHAT_DISPLAY_CHANNEL,
  CHAT_DISPLAY_MAX_BYTES,
  CHAT_DISPLAY_MAX_ENTRIES,
  chatConductorDisplaySchema,
  CONDUCTOR_COMMAND_CHANNEL,
  type ChatConductorDisplay,
  type ConductorViewCommand,
} from '../../api/view-relay';
import { ChatConductorSession, type ChatConductorPorts } from '../chat-conductor/session';
import { plainJson } from './plain';
import type { ConductorViewLink } from './view-link';

/** What a view's copy of the brain's session shows (the brain publishes it per task). */
export function buildChatConductorDisplay(session: ChatConductorSession): ChatConductorDisplay {
  const display: ChatConductorDisplay = plainJson({
    status: session.status,
    busy: session.busy,
    activity: session.activity,
    loaded: session.loaded,
    attached: session.attached,
    entries: session.entries.slice(-CHAT_DISPLAY_MAX_ENTRIES),
    chatIds: session.chatIds,
    yolo: session.yolo,
    autonomy: session.autonomy,
    board: session.board,
  });
  // A long thread of long entries can still pass what the relay takes: the oldest go first.
  let size = JSON.stringify(display).length;
  while (size > CHAT_DISPLAY_MAX_BYTES && display.entries.length > 1) {
    const dropped = display.entries.shift();
    size -= JSON.stringify(dropped).length;
  }
  return display;
}

/**
 * A view's session of one task: the same class as the brain's, in its mirror mode. It shows the
 * brain's session from the relay and sends the developer's actions to the brain.
 */
export function createChatMirrorSession(
  taskId: string,
  ports: ChatConductorPorts,
  link: ConductorViewLink
): ChatConductorSession {
  const send = (
    command: Omit<Extract<ConductorViewCommand, { type: 'chat' }>, 'type' | 'taskId'>
  ) =>
    link
      .send(CONDUCTOR_COMMAND_CHANNEL, { type: 'chat', taskId, ...command })
      .then((result) => {
        if (!result.success) {
          log.warn('task conductor: the brain did not take that', {
            action: command.action,
            error: result.error,
          });
        }
      })
      .catch((error: unknown) => log.warn('task conductor: command failed', { error }));
  const mirror = link.mirror(CHAT_DISPLAY_CHANNEL, taskId, (value) =>
    chatConductorDisplaySchema.parse(value)
  );
  let stopApplying: (() => void) | null = null;
  const session = new ChatConductorSession(taskId, ports, {
    send: (text, images) => void send({ action: 'send', text, images: [...images] }),
    stop: () => void send({ action: 'stop' }),
    reset: () => send({ action: 'reset' }),
    setYolo: (on) => void send({ action: 'setYolo', on }),
    setAutonomy: (on) => void send({ action: 'setAutonomy', on }),
    catchUp: () => void send({ action: 'catchUp' }),
    attach: () => void send({ action: 'attach' }),
    dismissCard: (key) => void send({ action: 'dismissCard', key }),
    answerCard: (key, text) => void send({ action: 'answerCard', key, text }),
    dismissNote: (key) => void send({ action: 'dismissNote', key }),
    readNote: (key) => void send({ action: 'readNote', key }),
    dispose: () => {
      stopApplying?.();
      mirror.dispose();
    },
  });
  stopApplying = reaction(
    () => mirror.value,
    (value) => session.applyMirror(value),
    { fireImmediately: true }
  );
  return session;
}
