/** The longest task name the conductor may give, as long as a name typed in the rename dialog. */
export const CONDUCTOR_TASK_NAME_CHARS = 64;

/**
 * A name the conductor wrote, made fit for the sidebar: one line, no control characters, no
 * quotes or angle brackets, spaces collapsed, and cut at a word to the length a typed name may
 * have. Empty when nothing usable is left.
 */
export function cleanTaskName(raw: string): string {
  const text = raw
    .replace(/[\p{Cc}\p{Cf}]/gu, ' ')
    .replace(/["'`<>[\]{}\\]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[.!?;:,]+$/u, '')
    .trim();
  if (text.length <= CONDUCTOR_TASK_NAME_CHARS) return text;
  const cut = text.slice(0, CONDUCTOR_TASK_NAME_CHARS + 1);
  const space = cut.lastIndexOf(' ');
  return (space > 20 ? cut.slice(0, space) : cut.slice(0, CONDUCTOR_TASK_NAME_CHARS)).trim();
}

/**
 * Why the conductor may not rename its task now, or null when it may. A name someone gave is
 * theirs: on a chat event the conductor only replaces the placeholder Maestro made up, so an
 * agent's output can never rename a task the developer named. When the developer asks for it,
 * any name may change.
 */
export function taskRenameRefusal(input: {
  trigger: 'developer' | 'event';
  /** The task's name is still the placeholder Maestro made up (`isGeneratedTaskName`). */
  placeholder: boolean;
}): string | null {
  if (input.trigger === 'developer' || input.placeholder) return null;
  return 'name_task was not run: the task already has a name, and a chat event started this turn. Only the placeholder Maestro made up is yours to replace on your own; rename a named task only when the developer asks.';
}
