import { describe, expect, it } from 'vitest';
import { CONDUCTOR_TASK_NAME_CHARS, cleanTaskName, taskRenameRefusal } from './task-name';

describe('cleanTaskName', () => {
  it('keeps a plain title and tidies what the model wrote around it', () => {
    expect(cleanTaskName('Board status fixes')).toBe('Board status fixes');
    expect(cleanTaskName('  "Close agents\nfrom the tab bar."  ')).toBe(
      'Close agents from the tab bar'
    );
    expect(cleanTaskName('<b>Fix</b> `login`')).toBe('bFix/b login');
    expect(cleanTaskName('"" ...')).toBe('');
  });

  it('cuts a long name at a word', () => {
    const long = 'Rework the conductor board so long answers and statuses read cleanly everywhere';
    const cut = cleanTaskName(long);
    expect(cut.length).toBeLessThanOrEqual(CONDUCTOR_TASK_NAME_CHARS);
    expect(long.startsWith(cut)).toBe(true);
    expect(long[cut.length]).toBe(' ');
  });
});

describe('taskRenameRefusal', () => {
  it('lets a chat event replace only the placeholder, and the developer rename anything', () => {
    expect(taskRenameRefusal({ trigger: 'event', placeholder: true })).toBeNull();
    expect(taskRenameRefusal({ trigger: 'developer', placeholder: false })).toBeNull();
    expect(taskRenameRefusal({ trigger: 'event', placeholder: false })).toContain(
      'already has a name'
    );
  });
});
