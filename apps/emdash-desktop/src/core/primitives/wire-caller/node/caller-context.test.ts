import { describe, expect, it } from 'vitest';
import {
  currentWireCaller,
  outsideWireCaller,
  runWithWireCaller,
  type WireCaller,
} from './caller-context';

const phone: WireCaller = {
  kind: 'owner',
  connectionId: 'c-1',
  sessionId: 's-1',
  deviceId: 'd-1',
  client: 'web',
};
const laptop: WireCaller = { ...phone, connectionId: 'c-2', deviceId: 'd-2', client: 'desktop' };

describe('wire caller context', () => {
  it('has no caller outside a call', () => {
    expect(currentWireCaller()).toBeUndefined();
  });

  it('exposes the caller synchronously and returns the result', () => {
    const result = runWithWireCaller(phone, () => currentWireCaller()?.deviceId);
    expect(result).toBe('d-1');
    expect(currentWireCaller()).toBeUndefined();
  });

  it('keeps the caller across awaits', async () => {
    const seen = await runWithWireCaller(phone, async () => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      await Promise.resolve();
      return currentWireCaller();
    });
    expect(seen).toEqual(phone);
  });

  it('keeps concurrent calls apart', async () => {
    const slow = runWithWireCaller(phone, async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return currentWireCaller()?.connectionId;
    });
    const fast = runWithWireCaller(laptop, async () => {
      await Promise.resolve();
      return currentWireCaller()?.connectionId;
    });
    expect(await Promise.all([slow, fast])).toEqual(['c-1', 'c-2']);
  });

  it('lets an inner call replace the caller for its own duration', () => {
    runWithWireCaller(phone, () => {
      expect(runWithWireCaller(laptop, () => currentWireCaller()?.client)).toBe('desktop');
      expect(currentWireCaller()?.client).toBe('web');
    });
  });

  it('carries the caller into a throw', () => {
    expect(() =>
      runWithWireCaller(phone, () => {
        throw new Error(currentWireCaller()?.sessionId);
      })
    ).toThrow('s-1');
  });

  it('leaves the caller out of work started outside it', async () => {
    const seen = await runWithWireCaller(phone, () =>
      outsideWireCaller(
        () => new Promise((resolve) => setTimeout(() => resolve(currentWireCaller()), 1))
      )
    );
    expect(seen).toBeUndefined();
  });
});
