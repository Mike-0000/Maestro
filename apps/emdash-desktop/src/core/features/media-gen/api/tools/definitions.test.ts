import { describe, expect, it } from 'vitest';
import { MEDIA_GEN_INSTRUCTIONS, mediaToolDefinitions } from './definitions';
import { MEDIA_TOOL_NAME_LIST } from './tool-names';

type Schema = { type: string; properties: Record<string, unknown>; required: string[] };

describe('media tool definitions', () => {
  const definitions = mediaToolDefinitions();

  it('defines the seven tools with unique names, in listing order', () => {
    expect(definitions.map((tool) => tool.name)).toEqual(MEDIA_TOOL_NAME_LIST);
    expect(new Set(definitions.map((tool) => tool.name)).size).toBe(7);
  });

  it('gives every tool an object schema whose required fields are declared properties', () => {
    for (const tool of definitions) {
      const schema = tool.inputSchema as Schema;
      expect(schema.type).toBe('object');
      expect(Array.isArray(schema.required)).toBe(true);
      for (const field of schema.required) expect(schema.properties).toHaveProperty(field);
      expect(tool.description.length).toBeGreaterThan(100);
      expect(tool.annotations.title).toBeTruthy();
    }
  });

  it('keeps the names and required fields stable', () => {
    expect(definitions.map((tool) => [tool.name, (tool.inputSchema as Schema).required]))
      .toMatchInlineSnapshot(`
      [
        [
          "media_generate_image",
          [
            "prompt",
          ],
        ],
        [
          "media_generate_video",
          [
            "prompt",
          ],
        ],
        [
          "media_job",
          [
            "job_id",
          ],
        ],
        [
          "media_list_models",
          [
            "kind",
          ],
        ],
        [
          "media_extract_frames",
          [
            "path",
          ],
        ],
        [
          "media_present_review",
          [
            "title",
            "items",
          ],
        ],
        [
          "media_get_feedback",
          [
            "review_id",
          ],
        ],
      ]
    `);
  });

  it('does not assume the agent cannot read video', () => {
    const video = definitions.find((tool) => tool.name === 'media_generate_video');
    if (!video) throw new Error('media_generate_video is missing');
    expect(video.description).toContain('If your file tools can read video, open the clip itself');
    expect(video.description).not.toContain('You cannot watch');
    const audio = (video.inputSchema as { properties: Record<string, { description: string }> })
      .properties.generate_audio;
    expect(audio?.description).toBe('Default false. Audio costs more.');
    expect(MEDIA_GEN_INSTRUCTIONS).toContain('If you cannot read video files directly');
  });

  it('offers review boards for showing media without a decision', () => {
    const review = definitions.find((tool) => tool.name === 'media_present_review');
    expect(review?.description).toContain('feedback is then optional');
  });

  it('announces the message prefixes the notices use', () => {
    const text = definitions.map((tool) => tool.description).join('\n');
    expect(text).toContain('"[Maestro media job"');
    expect(text).toContain('"[Maestro media review"');
  });
});
