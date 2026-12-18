/**
 * Names of the media tools on the session's `maestro` MCP server. The names carry no domain words
 * beyond `media_`, so an agent reads them as one family.
 */

export const MEDIA_TOOL_NAMES = {
  generateImage: 'media_generate_image',
  generateVideo: 'media_generate_video',
  job: 'media_job',
  listModels: 'media_list_models',
  extractFrames: 'media_extract_frames',
  presentReview: 'media_present_review',
  getFeedback: 'media_get_feedback',
} as const;

export type MediaToolName = (typeof MEDIA_TOOL_NAMES)[keyof typeof MEDIA_TOOL_NAMES];

/** Every media tool name, in the order the tools are listed. */
export const MEDIA_TOOL_NAME_LIST: readonly MediaToolName[] = [
  MEDIA_TOOL_NAMES.generateImage,
  MEDIA_TOOL_NAMES.generateVideo,
  MEDIA_TOOL_NAMES.job,
  MEDIA_TOOL_NAMES.listModels,
  MEDIA_TOOL_NAMES.extractFrames,
  MEDIA_TOOL_NAMES.presentReview,
  MEDIA_TOOL_NAMES.getFeedback,
];

export function isMediaToolName(name: string): name is MediaToolName {
  return (MEDIA_TOOL_NAME_LIST as readonly string[]).includes(name);
}
