import { afterEach, describe, expect, it } from 'vitest';
import { setClientModeForTesting } from '@core/primitives/client-mode/browser/client-mode';
import {
  deviceScope,
  deviceScopeNow,
  resetDeviceScopeForTesting,
  setDeviceScope,
  viewerId,
} from './viewer-identity';

afterEach(() => {
  setClientModeForTesting(undefined);
  resetDeviceScopeForTesting();
});

describe('viewer identity', () => {
  it('mints one viewer id per page load', () => {
    expect(viewerId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("knows the host window's scope at once", async () => {
    setClientModeForTesting(false);
    expect(deviceScopeNow()).toBe('host');
    await expect(deviceScope()).resolves.toBe('host');
  });

  it("waits for a client's scope from hello", async () => {
    setClientModeForTesting(true);
    expect(deviceScopeNow()).toBeUndefined();
    const pending = deviceScope();
    setDeviceScope('device-1');
    await expect(pending).resolves.toBe('device-1');
    expect(deviceScopeNow()).toBe('device-1');
    await expect(deviceScope()).resolves.toBe('device-1');
  });
});
