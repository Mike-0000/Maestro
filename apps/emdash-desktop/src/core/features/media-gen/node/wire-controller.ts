import { createReadStream } from 'node:fs';
import { err, ok } from '@emdash/shared';
import type { Logger } from '@emdash/shared/logger';
import { createController, type Controller } from '@emdash/wire/rpc';
import type { WorkspaceIdentityService } from '@core/features/workspaces/api/node/workspace-identity-service';
import type { ChorusHostServices } from '@core/primitives/chorus-host/api/host-services';
import { mediaGenContract } from '../api/contract';
import { fileNameOf, mimeTypeOfPath } from '../api/media-paths';
import type { MediaStatus } from '../api/types';
import { frameExtractor } from './frame-extractor-seam';
import { createMediaGenRuntime, type MediaGenRuntime } from './media-gen-runtime';
import { agentNoticeEvents } from './notice-hub';
import { reviewChangeEvents, reviewRequestEvents } from './review-hub';

/**
 * The window's side of media generation: settings and the key, model lists, review boards and
 * their media, and the events that bring boards and agent messages to the windows. Shares one
 * runtime with the agents' MCP tools (see `media-gen-runtime.ts`).
 */
export function createMediaGenWireController(options: {
  host: ChorusHostServices;
  workspaceIdentity: Pick<WorkspaceIdentityService, 'resolve' | 'resolveProject'>;
  logger: Logger;
}): Controller {
  const runtime = createMediaGenRuntime(options);
  const { settings, generation, reviews, access } = runtime;

  return createController(mediaGenContract, {
    getStatus: () => mediaStatus(runtime),
    updateSettings: async (patch) => {
      await settings.update(patch);
      return mediaStatus(runtime);
    },
    setApiKey: async ({ value }) => {
      const trimmed = value?.trim() ?? '';
      await settings.setKey(trimmed ? trimmed : null);
      return mediaStatus(runtime);
    },
    listModels: async ({ kind, refresh }) => {
      const models = await generation.listModels(kind, refresh ? { refresh } : undefined);
      return models.success ? ok({ models: models.data }) : models;
    },

    listReviews: async (ref) => {
      const list = await reviews.list(ref);
      return list.success ? ok({ reviews: list.data }) : list;
    },
    getReview: ({ reviewId, ...ref }) => reviews.get(ref, reviewId),
    saveFeedbackDraft: ({ reviewId, feedback, ...ref }) =>
      reviews.saveDraft(ref, reviewId, feedback),
    submitFeedback: ({ reviewId, feedback, ...ref }) => reviews.submit(ref, reviewId, feedback),
    redeliverFeedback: ({ reviewId, ...ref }) => reviews.redeliver(ref, reviewId),
    // The window names a path; main decides whether it may be read, on every read.
    readAsset: async ({ path, ...ref }) => {
      const located = await access.resolveStored(ref, path);
      if (!located.success) return located;
      const mimeType = mimeTypeOfPath(located.data.path);
      if (!mimeType) {
        return err({
          code: 'not-media',
          message: 'That file is not an image, a video or a 3D model.',
        });
      }
      return ok({
        meta: { name: fileNameOf(located.data.path), mimeType, size: located.data.size },
        source: createReadStream(located.data.path),
      });
    },
    // A file a model refers to, resolved beside the model and checked like every other read.
    readModelPart: async ({ model, uri, ...ref }) => {
      const located = await access.locatePart(ref, model, uri);
      if (!located.success) return located;
      const mimeType = mimeTypeOfPath(located.data.path) ?? 'application/octet-stream';
      return ok({
        meta: { name: fileNameOf(located.data.path), mimeType, size: located.data.size },
        source: createReadStream(located.data.path),
      });
    },
    saveViewSnapshot: async ({ reviewId, itemId, ...ref }, file) =>
      reviews.saveViewSnapshot(ref, reviewId, itemId, await file.bytes()),

    reviewRequests: reviewRequestEvents,
    acknowledgeReviewRequest: ({ id, ack }) => ({
      delivered: runtime.reviewHub.acknowledge(id, ack),
    }),
    reviewChanges: reviewChangeEvents,
    agentNotices: agentNoticeEvents,
    reportAgentNotice: ({ id, delivered, detail }) => ({
      recorded: runtime.noticeHub.report(id, delivered, detail),
    }),
  });
}

async function mediaStatus(runtime: MediaGenRuntime): Promise<MediaStatus> {
  const [current, hasKey, usageToday, frameEngine] = await Promise.all([
    runtime.settings.read(),
    runtime.settings.hasKey(),
    runtime.settings.usageToday(),
    frameExtractor()
      ?.engine()
      .catch(() => 'none' as const) ?? Promise.resolve('none' as const),
  ]);
  return {
    settings: current,
    hasKey,
    usageToday,
    overBudget: current.dailyUsd > 0 && usageToday.usd >= current.dailyUsd,
    frameEngine,
  };
}
