/**
 * Providers whose pasted line breaks must be carriage returns. Oh My Pi on Windows reads its
 * input in win32-input-mode whenever the terminal does not answer its kitty keyboard query, and
 * ConPTY turns a pasted LF into a Ctrl+Enter key that Oh My Pi keeps in the paste as a literal
 * `ESC[13;5u`. A CR arrives as a plain Enter, which inside a bracketed paste is a line break and
 * does not submit. Elsewhere Oh My Pi treats a CR in a paste as a line break too.
 */
const CR_LINE_BREAK_PROVIDERS = new Set(['oh-my-pi']);

export function buildPromptInjectionPayload(args: {
  providerId: string | undefined;
  text: string;
  forceBracketedPaste?: boolean;
}): string {
  const trimmed = args.text.trim();
  const hasMultilinePayload = trimmed.includes('\n');
  const shouldUseBracketedPaste =
    args.forceBracketedPaste || (args.providerId !== 'claude' && hasMultilinePayload);
  if (!shouldUseBracketedPaste) return trimmed;
  const body =
    args.providerId && CR_LINE_BREAK_PROVIDERS.has(args.providerId)
      ? trimmed.replace(/\r?\n/g, '\r')
      : trimmed;
  return `\x1b[200~${body}\x1b[201~`;
}
