import { describe, expect, it } from 'vitest';
import { isMediaToolName, MEDIA_TOOL_NAME_LIST, MEDIA_TOOL_NAMES } from './tool-names';

describe('media tool names', () => {
  it('lists every name once, all starting with media_', () => {
    expect(MEDIA_TOOL_NAME_LIST).toHaveLength(7);
    expect(new Set(MEDIA_TOOL_NAME_LIST).size).toBe(7);
    expect([...MEDIA_TOOL_NAME_LIST].sort()).toEqual(Object.values(MEDIA_TOOL_NAMES).sort());
    for (const name of MEDIA_TOOL_NAME_LIST) expect(name).toMatch(/^media_[a-z_]+$/);
  });

  it('recognises its own names only', () => {
    expect(isMediaToolName('media_job')).toBe(true);
    expect(isMediaToolName('show_markdown')).toBe(false);
  });
});
