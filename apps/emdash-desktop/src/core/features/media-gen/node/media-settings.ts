import type { Secret } from '@emdash/shared';
import type { ChorusHostServices } from '@core/primitives/chorus-host/api/host-services';
import { ChorusCredentials } from '@core/primitives/chorus-host/node/credentials';
import { JsonSettingsFile } from '@core/primitives/chorus-host/node/json-settings-file';
import {
  DEFAULT_MEDIA_SETTINGS,
  mediaSettingsSchema,
  mediaUsageSchema,
  type MediaSettings,
  type MediaUsage,
} from '../api/types';
import type { MediaSettingsPort } from './ports';

export const MEDIA_SETTINGS_FILE = 'media-gen-settings.json';
export const MEDIA_USAGE_FILE = 'media-gen-usage.json';

/** The UTC day a usage record counts, `yyyy-mm-dd`. */
function dayOf(now: Date): string {
  return now.toISOString().slice(0, 10);
}

/**
 * Media generation settings, today's spend, and the OpenRouter key. The key is the shared one the
 * Voice & Conductor page also sets (credential id `openrouter`, env `OPENROUTER_API_KEY`); it stays
 * in the OS-encrypted secret store and is handed out only wrapped in `Secret`.
 */
export class MediaSettingsStore implements MediaSettingsPort {
  private readonly settings: JsonSettingsFile<MediaSettings>;
  private readonly usage: JsonSettingsFile<MediaUsage>;
  private readonly credentials: ChorusCredentials;
  private readonly now: () => Date;
  private usageWrites: Promise<unknown> = Promise.resolve();
  private enabledSnapshot = false;
  private refreshing: Promise<void> | null = null;
  private readonly firstRefresh: Promise<void>;

  constructor(
    host: Pick<ChorusHostServices, 'secrets' | 'dataDir'>,
    options: { env?: NodeJS.ProcessEnv; now?: () => Date } = {}
  ) {
    this.now = options.now ?? (() => new Date());
    this.settings = JsonSettingsFile.inDir(
      host.dataDir,
      MEDIA_SETTINGS_FILE,
      mediaSettingsSchema,
      DEFAULT_MEDIA_SETTINGS
    );
    this.usage = JsonSettingsFile.inDir(host.dataDir, MEDIA_USAGE_FILE, mediaUsageSchema, {
      ...this.emptyUsage(),
    });
    this.credentials = new ChorusCredentials(host.secrets, options.env);
    this.firstRefresh = this.refresh();
  }

  /**
   * Resolves once the first snapshot behind `toolsEnabled()` has been taken (it is false until
   * then). Never rejects: a failed first read leaves the snapshot false.
   */
  ready(): Promise<void> {
    return this.firstRefresh;
  }

  read(): Promise<MediaSettings> {
    return this.settings.read();
  }

  async update(patch: Partial<MediaSettings>): Promise<MediaSettings> {
    const next = await this.settings.update(patch);
    await this.refreshAfterChange();
    return next;
  }

  async hasKey(): Promise<boolean> {
    return (await this.credentials.get('openrouter')) !== null;
  }

  key(): Promise<Secret<string> | null> {
    return this.credentials.get('openrouter');
  }

  async setKey(value: string | null): Promise<void> {
    await this.credentials.set('openrouter', value);
    await this.refreshAfterChange();
  }

  /**
   * Enabled and keyed, from the last snapshot. Each read also refreshes the snapshot in the
   * background, because the key can be set from the Voice & Conductor page too.
   */
  toolsEnabled(): boolean {
    void this.refresh();
    return this.enabledSnapshot;
  }

  /** Recomputes the snapshot; one refresh at a time, and a failure leaves the last value. */
  refresh(): Promise<void> {
    this.refreshing ??= (async () => {
      try {
        const [settings, keyed] = await Promise.all([this.settings.read(), this.hasKey()]);
        this.enabledSnapshot = settings.enabled && keyed;
      } catch {
        // Keep the last snapshot: a secret store that cannot be read now may answer later.
      } finally {
        this.refreshing = null;
      }
    })();
    return this.refreshing;
  }

  /** A refresh already running may have read the old values: let it end, then read again. */
  private async refreshAfterChange(): Promise<void> {
    await this.refreshing;
    await this.refresh();
  }

  async usageToday(): Promise<MediaUsage> {
    const usage = await this.usage.read();
    return usage.day === dayOf(this.now()) ? usage : this.emptyUsage();
  }

  /** Adds to today's count; one writer at a time, each from today's record. */
  addUsage(delta: { usd: number; images?: number; videos?: number }): Promise<void> {
    const run = this.usageWrites.then(async () => {
      const current = await this.usageToday();
      const usd = Number.isFinite(delta.usd) && delta.usd > 0 ? delta.usd : 0;
      await this.usage.update({
        day: current.day,
        usd: current.usd + usd,
        images: current.images + (delta.images ?? 0),
        videos: current.videos + (delta.videos ?? 0),
      });
    });
    this.usageWrites = run.catch(() => undefined);
    return run;
  }

  private emptyUsage(): MediaUsage {
    return { day: dayOf(this.now()), usd: 0, images: 0, videos: 0 };
  }
}
