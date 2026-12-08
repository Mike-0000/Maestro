import { observable, runInAction } from 'mobx';
import { describe, expect, it, vi } from 'vitest';
import {
  EMPTY_VIEWERS_STATE,
  type Viewer,
  type ViewersState,
} from '@core/features/viewers/api/schemas';
import { createConductorViewLink } from './view-link';

const role = vi.hoisted(() => ({ value: null as unknown }));
vi.mock('@core/features/viewers/api/browser/brain-role', () => ({
  get brainRole() {
    return role.value;
  },
}));
vi.mock('@core/features/viewers/api/browser/relay', () => ({
  mirror: vi.fn(),
  notify: vi.fn(),
  onBrainCommand: vi.fn(),
  onNotice: vi.fn(),
  publishMirror: vi.fn(),
  sendToBrain: vi.fn(),
}));

function viewer(viewerId: string, connected = true): Viewer {
  return {
    viewerId,
    kind: 'desktop-client',
    name: viewerId,
    platform: 'win32',
    deviceId: viewerId,
    attachedAt: 1,
    lastActiveAt: 2,
    connected,
  };
}

describe('the viewer the developer is using', () => {
  it('is none until some viewer had input, and never one whose connection is closed', () => {
    const fake = observable(
      { viewerId: 'brain', isBrain: true, epoch: 1, state: null as ViewersState | null },
      { state: observable.ref }
    );
    role.value = fake;
    const link = createConductorViewLink();
    expect(link.activeViewerId).toBeNull();
    const state = (partial: Partial<ViewersState>) =>
      runInAction(() => (fake.state = { ...EMPTY_VIEWERS_STATE, ...partial }));
    state({ holder: 'brain', viewers: [viewer('brain'), viewer('ipad')] });
    expect(link.activeViewerId).toBeNull();
    expect(link.holderId).toBe('brain');
    state({ holder: 'brain', active: 'ipad', viewers: [viewer('brain'), viewer('ipad')] });
    expect(link.activeViewerId).toBe('ipad');
    state({ holder: 'brain', active: 'ipad', viewers: [viewer('brain'), viewer('ipad', false)] });
    expect(link.activeViewerId).toBeNull();
    state({ holder: 'brain', active: 'gone', viewers: [viewer('brain')] });
    expect(link.activeViewerId).toBeNull();
  });
});
