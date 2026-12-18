import type { FrameExtractorPort } from './ports';

let extractor: FrameExtractorPort | undefined;

/**
 * Seeded once at startup by the main process, which owns the hidden window that decodes video.
 * The slice reads it through this seam, so it does not import Electron.
 */
export function seedFrameExtractor(port: FrameExtractorPort | undefined): void {
  extractor = port;
}

/** The seeded frame extractor; undefined until main seeds one. */
export function frameExtractor(): FrameExtractorPort | undefined {
  return extractor;
}
