import { describe, expect, it } from 'vitest';
import {
  OPEN_FILE_INSTRUCTIONS,
  OPEN_FILE_TOOL_NAME,
  openFileToolDefinition,
  parseOpenFileArguments,
} from './open-file-tool';

describe('openFileToolDefinition', () => {
  it('requires only a path and describes the optional arguments', () => {
    const tool = openFileToolDefinition();
    expect(tool.name).toBe(OPEN_FILE_TOOL_NAME);
    expect(tool.name).toBe('open_file');
    expect(tool.inputSchema).toMatchObject({
      type: 'object',
      required: ['path'],
      properties: {
        path: { type: 'string' },
        line: { type: 'integer', minimum: 1 },
        create: { type: 'boolean' },
        present: { type: 'boolean' },
        title: { type: 'string' },
      },
    });
  });

  it('steers agents away from secrets in the chat', () => {
    const { description } = openFileToolDefinition();
    expect(description).toContain('.env.local');
    expect(description).toContain('Never ask the developer to paste secrets into the chat');
    expect(description).toContain('does not return the file');
    expect(description).toContain('do not print secret values back');
    expect(description).toContain('working directory or the project folder');
    expect(OPEN_FILE_INSTRUCTIONS).toContain('open_file');
  });
});

describe('parseOpenFileArguments', () => {
  it('presents unless present is exactly false, and creates only when create is true', () => {
    expect(parseOpenFileArguments({ path: '.env.local' })).toEqual({
      ok: true,
      value: { path: '.env.local', present: true, create: false },
    });
    expect(parseOpenFileArguments({ path: '.env.local', present: false, create: true })).toEqual({
      ok: true,
      value: { path: '.env.local', present: false, create: true },
    });
  });

  it('keeps a positive whole line and a trimmed, capped title', () => {
    const parsed = parseOpenFileArguments({
      path: ' config/app.toml ',
      line: 12,
      title: `  ${'t'.repeat(100)}  `,
    });
    expect(parsed).toEqual({
      ok: true,
      value: {
        path: 'config/app.toml',
        present: true,
        create: false,
        line: 12,
        title: 't'.repeat(80),
      },
    });
    expect(parseOpenFileArguments({ path: 'a', title: '   ' })).toEqual({
      ok: true,
      value: { path: 'a', present: true, create: false },
    });
  });

  it('refuses a missing or unusable path', () => {
    expect(parseOpenFileArguments({}).ok).toBe(false);
    expect(parseOpenFileArguments({ path: '   ' }).ok).toBe(false);
    expect(parseOpenFileArguments({ path: 42 }).ok).toBe(false);
    expect(parseOpenFileArguments({ path: 'a\0b' }).ok).toBe(false);
    expect(parseOpenFileArguments({ path: 'a'.repeat(5000) }).ok).toBe(false);
  });

  it('refuses mistyped options', () => {
    expect(parseOpenFileArguments({ path: 'a', present: 'yes' }).ok).toBe(false);
    expect(parseOpenFileArguments({ path: 'a', create: 1 }).ok).toBe(false);
    expect(parseOpenFileArguments({ path: 'a', line: 0 }).ok).toBe(false);
    expect(parseOpenFileArguments({ path: 'a', line: 1.5 }).ok).toBe(false);
    expect(parseOpenFileArguments({ path: 'a', line: '3' }).ok).toBe(false);
  });
});
