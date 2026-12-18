import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Secret } from '@emdash/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { SecretStore } from '@core/primitives/secrets/api/secret-store';
import { DEFAULT_MEDIA_SETTINGS } from '../api/types';
import { MEDIA_SETTINGS_FILE, MEDIA_USAGE_FILE, MediaSettingsStore } from './media-settings';

const KEY_VALUE = 'sk-or-v1-settings-test-key';

function memorySecrets(): SecretStore & { values: Map<string, Secret<string>> } {
  const values = new Map<string, Secret<string>>();
  return {
    values,
    getSecret: async (key) => values.get(key) ?? null,
    setSecret: async (key, value) => {
      values.set(key, value);
    },
    deleteSecret: async (key) => {
      values.delete(key);
    },
  };
}

let dataDir: string;

beforeEach(async () => {
  dataDir = await mkdtemp(path.join(os.tmpdir(), 'media-settings-'));
});

afterEach(async () => {
  await rm(dataDir, { recursive: true, force: true });
});

describe('MediaSettingsStore', () => {
  it('reads defaults and saves a patch to its own file', async () => {
    const store = new MediaSettingsStore({ secrets: memorySecrets(), dataDir }, { env: {} });
    expect(await store.read()).toEqual(DEFAULT_MEDIA_SETTINGS);
    const next = await store.update({ dailyUsd: 2, maxImagesPerCall: 2 });
    expect(next).toMatchObject({ dailyUsd: 2, maxImagesPerCall: 2, enabled: true });
    const saved = JSON.parse(await readFile(path.join(dataDir, MEDIA_SETTINGS_FILE), 'utf8'));
    expect(saved.dailyUsd).toBe(2);
    // A fresh store reads what was saved.
    const again = new MediaSettingsStore({ secrets: memorySecrets(), dataDir }, { env: {} });
    expect((await again.read()).maxImagesPerCall).toBe(2);
  });

  it('reads a file saved before a field existed, filling it from the defaults', async () => {
    const { fallbackImageModel: _dropped, ...older } = {
      ...DEFAULT_MEDIA_SETTINGS,
      defaultImageModel: 'google/gemini-2.5-flash-image',
      dailyUsd: 4,
    };
    await writeFile(path.join(dataDir, MEDIA_SETTINGS_FILE), JSON.stringify(older));
    const store = new MediaSettingsStore({ secrets: memorySecrets(), dataDir }, { env: {} });
    expect(await store.read()).toEqual({
      ...DEFAULT_MEDIA_SETTINGS,
      defaultImageModel: 'google/gemini-2.5-flash-image',
      dailyUsd: 4,
      fallbackImageModel: DEFAULT_MEDIA_SETTINGS.fallbackImageModel,
    });
    expect((await store.update({ fallbackImageModel: '' })).fallbackImageModel).toBe('');
  });

  it('refuses a patch outside the schema', async () => {
    const store = new MediaSettingsStore({ secrets: memorySecrets(), dataDir }, { env: {} });
    await expect(store.update({ maxImagesPerCall: 99 })).rejects.toThrow();
  });

  it('stores the shared OpenRouter key in the secret store, never in a file', async () => {
    const secrets = memorySecrets();
    const store = new MediaSettingsStore({ secrets, dataDir }, { env: {} });
    expect(await store.hasKey()).toBe(false);
    expect(await store.key()).toBeNull();
    await store.setKey(`  ${KEY_VALUE}  `);
    expect(await store.hasKey()).toBe(true);
    expect((await store.key())?.expose()).toBe(KEY_VALUE);
    expect(secrets.values.get('chorus.credential.openrouter')?.expose()).toBe(KEY_VALUE);
    await store.update({ dailyUsd: 3 });
    const files = await Promise.all(
      [MEDIA_SETTINGS_FILE].map((name) => readFile(path.join(dataDir, name), 'utf8'))
    );
    expect(files.join('')).not.toContain(KEY_VALUE);
    await store.setKey(null);
    expect(await store.hasKey()).toBe(false);
  });

  it('falls back to OPENROUTER_API_KEY', async () => {
    const store = new MediaSettingsStore(
      { secrets: memorySecrets(), dataDir },
      { env: { OPENROUTER_API_KEY: KEY_VALUE } }
    );
    expect(await store.hasKey()).toBe(true);
  });

  it('keeps a synchronous snapshot of enabled-and-keyed', async () => {
    const secrets = memorySecrets();
    const store = new MediaSettingsStore({ secrets, dataDir }, { env: {} });
    await store.refresh();
    expect(store.toolsEnabled()).toBe(false);
    await store.setKey(KEY_VALUE);
    expect(store.toolsEnabled()).toBe(true);
    await store.update({ enabled: false });
    expect(store.toolsEnabled()).toBe(false);
    await store.update({ enabled: true });
    // The key removed elsewhere (the Voice & Conductor page): a read refreshes in the background.
    secrets.values.clear();
    expect(store.toolsEnabled()).toBe(true);
    await store.refresh();
    expect(store.toolsEnabled()).toBe(false);
  });

  it('is ready once the first snapshot is taken, and ready never rejects', async () => {
    const keyed = new MediaSettingsStore(
      { secrets: memorySecrets(), dataDir },
      { env: { OPENROUTER_API_KEY: KEY_VALUE } }
    );
    await keyed.ready();
    expect(keyed.toolsEnabled()).toBe(true);

    const broken: SecretStore = {
      getSecret: async () => {
        throw new Error('locked');
      },
      setSecret: async () => undefined,
      deleteSecret: async () => undefined,
    };
    const failing = new MediaSettingsStore({ secrets: broken, dataDir }, { env: {} });
    await expect(failing.ready()).resolves.toBeUndefined();
    expect(failing.toolsEnabled()).toBe(false);
  });

  it("counts today's usage and starts again on a new day", async () => {
    let now = new Date('2026-12-18T10:00:00Z');
    const store = new MediaSettingsStore(
      { secrets: memorySecrets(), dataDir },
      { env: {}, now: () => now }
    );
    expect(await store.usageToday()).toEqual({ day: '2026-12-18', usd: 0, images: 0, videos: 0 });
    await Promise.all([
      store.addUsage({ usd: 0.04, images: 1 }),
      store.addUsage({ usd: 0.04, images: 1 }),
      store.addUsage({ usd: 3.2, videos: 1 }),
      store.addUsage({ usd: Number.NaN }),
    ]);
    const today = await store.usageToday();
    expect(today.images).toBe(2);
    expect(today.videos).toBe(1);
    expect(today.usd).toBeCloseTo(3.28);
    const saved = JSON.parse(await readFile(path.join(dataDir, MEDIA_USAGE_FILE), 'utf8'));
    expect(saved.day).toBe('2026-12-18');
    now = new Date('2026-12-19T00:00:01Z');
    expect(await store.usageToday()).toEqual({ day: '2026-12-19', usd: 0, images: 0, videos: 0 });
    await store.addUsage({ usd: 1 });
    expect((await store.usageToday()).usd).toBe(1);
  });
});
