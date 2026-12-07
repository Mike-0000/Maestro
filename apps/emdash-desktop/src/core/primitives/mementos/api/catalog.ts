import type { MementoRetention, MementoScope } from './define-memento';

export interface MementoCatalogEntry {
  readonly id: string;
  readonly subject: { readonly kind: string };
  readonly retention: MementoRetention;
  /** Absent means `shared`. */
  readonly scope?: MementoScope;
}

export function persistedMementosForSubjectKind(
  catalog: readonly MementoCatalogEntry[],
  kind: string
): readonly MementoCatalogEntry[] {
  return catalog.filter(
    (definition) => definition.retention.tier === 'persisted' && definition.subject.kind === kind
  );
}
