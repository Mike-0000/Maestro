import type { Logger } from '@emdash/shared/logger';
import type { WorkspaceIdentityService } from '@core/features/workspaces/api/node/workspace-identity-service';
import type { ChorusHostServices } from '@core/primitives/chorus-host/api/host-services';
import { formatJobNotice } from '../api/notice-format';
import type { MediaToolName } from '../api/tools/tool-names';
import { frameExtractor } from './frame-extractor-seam';
import { GenerationService } from './generation-service';
import { MediaAccess } from './media-access';
import { MediaSettingsStore } from './media-settings';
import { MediaStore } from './media-store';
import { noticeHub, type NoticeHub } from './notice-hub';
import { OpenRouterMediaClient } from './openrouter/media-client';
import { emitReviewChange, reviewHub, type ReviewHub } from './review-hub';
import { ReviewService } from './review-service';
import { createMediaToolHandlers, type MediaToolHandler } from './tool-handlers';

/**
 * Everything media generation runs on, built once and shared by the Wire controller (the
 * window's calls) and the `maestro` MCP server's media tools (the agents' calls). They must share
 * one instance: running jobs, the enabled snapshot, and the `media_get_feedback` calls waiting on
 * a review live in these objects.
 */
export type MediaGenRuntime = {
  readonly settings: MediaSettingsStore;
  readonly access: MediaAccess;
  readonly store: MediaStore;
  readonly generation: GenerationService;
  readonly reviews: ReviewService;
  readonly noticeHub: NoticeHub;
  readonly reviewHub: ReviewHub;
  readonly tools: Record<MediaToolName, MediaToolHandler>;
};

export type MediaGenRuntimeOptions = {
  readonly host: Pick<ChorusHostServices, 'secrets' | 'dataDir'>;
  readonly workspaceIdentity: Pick<WorkspaceIdentityService, 'resolve' | 'resolveProject'>;
  readonly logger: Logger;
};

let runtime: MediaGenRuntime | null = null;

/**
 * Builds the runtime on the first call and returns the same one after that. The frame extractor
 * is read through its seam at each use, since main seeds it separately.
 */
export function createMediaGenRuntime(options: MediaGenRuntimeOptions): MediaGenRuntime {
  if (runtime) return runtime;
  const settings = new MediaSettingsStore(options.host);
  const access = new MediaAccess(options.workspaceIdentity);
  const store = new MediaStore();
  const generation = new GenerationService({
    client: new OpenRouterMediaClient(),
    settings,
    access,
    store,
    frames: frameExtractor,
    notices: () => noticeHub,
    formatJobNotice,
    logger: options.logger,
  });
  const reviews = new ReviewService({
    access,
    store,
    hub: reviewHub,
    notices: noticeHub,
    emitChange: emitReviewChange,
  });
  const tools = createMediaToolHandlers({
    settings,
    access,
    generation,
    reviews,
    store,
    frames: frameExtractor,
  });
  runtime = { settings, access, store, generation, reviews, noticeHub, reviewHub, tools };
  return runtime;
}

/** The runtime, or null before the Wire controller has been created during boot. */
export function getMediaGenRuntime(): MediaGenRuntime | null {
  return runtime;
}

/** Tests only: forgets the runtime so the next create builds a new one. */
export function resetMediaGenRuntimeForTests(): void {
  runtime = null;
}
