import {
  MEDIA_GEN_INSTRUCTIONS,
  mediaToolDefinitions,
} from '@core/features/media-gen/api/tools/definitions';
import { seedFrameExtractor } from '@core/features/media-gen/node/frame-extractor-seam';
import { getMediaGenRuntime } from '@core/features/media-gen/node/media-gen-runtime';
import { textResult } from '@main/host/mcp/loopback-mcp-server';
import { createElectronFrameExtractor } from '@main/host/media/frame-extractor';
import type { AgentSessionTool } from './agent-request-server';

/**
 * The `media_*` tools on the session's `maestro` server. They are listed only while media
 * generation is turned on and an OpenRouter key is set (read at each `tools/list`), and they run
 * on the runtime the media-gen Wire controller builds during boot. Like every session tool, each
 * acts for the scope of the token it was called with.
 */

const STARTING_MESSAGE = 'Maestro is still starting; try again in a moment.';

const enabled = (): boolean => getMediaGenRuntime()?.settings.toolsEnabled() ?? false;

/** `toolsEnabled()` is false until the settings' first read; one function shared by all seven. */
const ready = async (): Promise<void> => {
  await getMediaGenRuntime()?.settings.ready();
};

export const mediaSessionTools: readonly AgentSessionTool[] = mediaToolDefinitions().map(
  (definition, index) => ({
    definition,
    // Appended once to the server's instructions, with the first tool, while the tools are listed.
    ...(index === 0 ? { instructions: MEDIA_GEN_INSTRUCTIONS } : {}),
    enabled,
    ready,
    call: async (scope, args) => {
      const handler = getMediaGenRuntime()?.tools[definition.name];
      if (!handler) return textResult(STARTING_MESSAGE, true);
      const result = await handler(scope, args);
      return textResult(result.text, !result.ok);
    },
  })
);

// The hidden window that decodes video for frame extraction. Creating the extractor touches no
// Electron API; its first window is made at the first extraction, which can only come from a
// tool call or a finished video job, long after the app is ready.
seedFrameExtractor(createElectronFrameExtractor());
