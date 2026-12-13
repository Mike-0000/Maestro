/**
 * An email as account diagnostics show it, for output that reaches a model: the first two
 * characters of the local part, `***`, and the domain (`la***@example.com`). Text that is not
 * an email is masked whole.
 */
export function maskDiagnosticEmail(email: string): string {
  const at = email.lastIndexOf('@');
  if (at <= 0) return '***';
  return `${email.slice(0, Math.min(2, at))}***${email.slice(at)}`;
}
