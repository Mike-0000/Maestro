import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerNotificationOpenHandler } from '@core/primitives/notifications/browser/open-handlers';
import { handleDeliveryEvent, type DeliveryViewer } from './delivery-listener';

const target = { kind: 'update' as const };

function viewer(viewerId: string, playsSounds = true): DeliveryViewer {
  return { viewerId, playsSounds: () => playsSounds };
}

describe('handleDeliveryEvent', () => {
  const opened = vi.fn();
  const unregister = registerNotificationOpenHandler('update', (_target, id) => opened(id));

  afterEach(() => vi.clearAllMocks());

  it('opens an unaddressed click on every page', () => {
    handleDeliveryEvent({ type: 'open', notificationId: 'n1', target }, vi.fn(), viewer('me'));
    expect(opened).toHaveBeenCalledExactlyOnceWith('n1');
  });

  it('opens a click addressed to this page', () => {
    handleDeliveryEvent(
      { type: 'open', notificationId: 'n1', target, viewerId: 'me' },
      vi.fn(),
      viewer('me')
    );
    expect(opened).toHaveBeenCalledExactlyOnceWith('n1');
  });

  it('ignores a click addressed to another page', () => {
    handleDeliveryEvent(
      { type: 'open', notificationId: 'n1', target, viewerId: 'someone-else' },
      vi.fn(),
      viewer('me')
    );
    expect(opened).not.toHaveBeenCalled();
  });

  it('plays sounds only where the viewer plays them', () => {
    const play = vi.fn();
    const event = {
      type: 'sound' as const,
      sound: 'needs_attention' as const,
      notificationId: 'n',
    };
    handleDeliveryEvent(event, play, viewer('me', false));
    expect(play).not.toHaveBeenCalled();
    handleDeliveryEvent(event, play, viewer('me', true));
    expect(play).toHaveBeenCalledExactlyOnceWith('needs_attention', 'n');
  });

  it('cleans up', () => {
    unregister();
  });
});
