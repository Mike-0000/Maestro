import { z } from 'zod';
import type { BrowserSettings } from '@core/primitives/app-settings/api';
import {
  BROWSER_ISOLATED_PROFILE_ID,
  DEFAULT_BROWSER_PROFILE_ID,
  DEFAULT_BROWSER_PROFILES,
} from '@core/primitives/browser/api';
import { defineSettingsContribution } from '@core/primitives/settings/api';

const browserProfileIdSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,63}$/)
  .refine((value) => value !== BROWSER_ISOLATED_PROFILE_ID);

const browserSettingsSchema = z
  .object({
    defaultProfileId: z.union([browserProfileIdSchema, z.literal(BROWSER_ISOLATED_PROFILE_ID)]),
    relaxCorsForLocalhost: z.boolean(),
    profiles: z
      .array(
        z.object({
          id: browserProfileIdSchema,
          name: z.string().trim().min(1).max(40),
        })
      )
      .min(1),
  })
  .refine(
    (settings) =>
      new Set(settings.profiles.map((profile) => profile.id)).size === settings.profiles.length
  )
  .refine(
    (settings) =>
      settings.defaultProfileId === BROWSER_ISOLATED_PROFILE_ID ||
      settings.profiles.some((profile) => profile.id === settings.defaultProfileId)
  );

export const browserSettingsContribution = defineSettingsContribution<'browser', BrowserSettings>({
  key: 'browser',
  schema: browserSettingsSchema,
  defaults: {
    defaultProfileId: DEFAULT_BROWSER_PROFILE_ID,
    relaxCorsForLocalhost: false,
    profiles: DEFAULT_BROWSER_PROFILES,
  },
});

export const browserPreviewSettingsContribution = defineSettingsContribution<
  'browserPreview',
  { enabled: boolean }
>({
  key: 'browserPreview',
  schema: z.object({ enabled: z.boolean() }),
  defaults: { enabled: true },
});

/**
 * The task app browsers agents and the conductor may use: browser tabs in a task's own view
 * ("Run app", "Show app", agents' requests). Stored under its old key, `canvasBrowser`, so
 * choices made before the canvas went away still hold.
 */
export type AppBrowserSettings = {
  /** Let agents and the conductor use the app browser. */
  enabled: boolean;
  /** Open the app's browser tab automatically when its dev server becomes ready after "Run app". */
  autoOpenOnRun: boolean;
  /** Let the conductor look at and use apps in agent-controllable browsers. */
  conductorControl: boolean;
  /**
   * Let the conductor open public https websites in a task's browser. The user still confirms
   * each new site; coding agents never get this.
   */
  conductorPublicWeb: boolean;
  /** Let coding agents (ACP sessions) drive their own task's browser through Chorus's MCP server. */
  agentControl: boolean;
  /** Send screenshots and page text to the conductor's model provider. */
  sendPageContentToModel: boolean;
};

export const DEFAULT_APP_BROWSER_SETTINGS: AppBrowserSettings = {
  enabled: true,
  autoOpenOnRun: true,
  conductorControl: true,
  conductorPublicWeb: false,
  agentControl: true,
  sendPageContentToModel: true,
};

export const appBrowserSettingsContribution = defineSettingsContribution<
  'canvasBrowser',
  AppBrowserSettings
>({
  key: 'canvasBrowser',
  // Unknown stored keys (the canvas's `maxAliveBrowsers`) are stripped on parse.
  schema: z.object({
    enabled: z.boolean(),
    autoOpenOnRun: z.boolean(),
    conductorControl: z.boolean(),
    conductorPublicWeb: z.boolean(),
    agentControl: z.boolean(),
    sendPageContentToModel: z.boolean(),
  }),
  defaults: DEFAULT_APP_BROWSER_SETTINGS,
});
