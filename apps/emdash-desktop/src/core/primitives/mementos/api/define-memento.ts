import type { VersionedSchema } from '@emdash/core/primitives/versioned-schema/api';
import type { z } from 'zod';
import type { SubjectDef } from '@core/primitives/subjects/api';

export const DEFAULT_PERSISTED_MAX_AGE = days(60);
export const DEFAULT_PERSISTED_MAX_ENTRIES = 500;
export const DEFAULT_TRANSIENT_MAX_ENTRIES = 1_000;

export interface PersistedMementoRetention {
  readonly tier: 'persisted';
  readonly maxAge: number;
  readonly maxEntries: number;
}

export interface TransientMementoRetention {
  readonly tier: 'transient';
  readonly maxEntries: number;
}

export type MementoRetention = PersistedMementoRetention | TransientMementoRetention;

/**
 * Who a memento's value belongs to. `shared`: one value for every viewer of the host. `device`:
 * presentation state each device keeps for itself (the host window, each paired client).
 */
export type MementoScope = 'shared' | 'device';

/** The device scope of the host's own window: its device-scoped values keep their plain ids. */
export const HOST_DEVICE_SCOPE = 'host';

/** Separates a memento id from the device scope in a device-scoped wire id. */
const DEVICE_SCOPE_SEPARATOR = '@';

export interface MementoDef<TValue, TSubject extends SubjectDef<string, z.ZodType>> {
  readonly id: string;
  readonly subject: TSubject;
  readonly schema: VersionedSchema<TValue>;
  readonly default: TValue;
  readonly retention: MementoRetention;
  readonly scope: MementoScope;
}

export interface DefineMementoOptions<TValue, TSubject extends SubjectDef<string, z.ZodType>> {
  readonly id: string;
  readonly subject: TSubject;
  readonly schema: VersionedSchema<TValue>;
  readonly default: TValue;
  /** Defaults to `shared`. */
  readonly scope?: MementoScope;
  readonly retention?:
    | {
        readonly tier: 'persisted';
        readonly maxAge?: number;
        readonly maxEntries?: number;
      }
    | {
        readonly tier: 'transient';
        readonly maxEntries?: number;
      };
}

export function days(value: number): number {
  return value * 24 * 60 * 60 * 1_000;
}

export function defineMemento<TValue, TSubject extends SubjectDef<string, z.ZodType>>(
  options: DefineMementoOptions<TValue, TSubject>
): MementoDef<TValue, TSubject> {
  if (options.id.trim().length === 0) {
    throw new Error('A memento id must not be empty');
  }
  if (options.id.includes(DEVICE_SCOPE_SEPARATOR)) {
    throw new Error(`A memento id must not contain '${DEVICE_SCOPE_SEPARATOR}': ${options.id}`);
  }

  const retention = options.retention ?? { tier: 'persisted' as const };
  const normalizedRetention: MementoRetention =
    retention.tier === 'persisted'
      ? {
          tier: 'persisted',
          maxAge:
            retention.maxAge ?? options.subject.retention?.maxAge ?? DEFAULT_PERSISTED_MAX_AGE,
          maxEntries:
            retention.maxEntries ??
            options.subject.retention?.maxEntries ??
            DEFAULT_PERSISTED_MAX_ENTRIES,
        }
      : {
          tier: 'transient',
          maxEntries:
            retention.maxEntries ??
            options.subject.retention?.maxEntries ??
            DEFAULT_TRANSIENT_MAX_ENTRIES,
        };

  return Object.freeze({
    id: options.id,
    subject: options.subject,
    schema: options.schema,
    default: options.default,
    retention: normalizedRetention,
    scope: options.scope ?? 'shared',
  });
}

/**
 * The id a memento is stored and sent under for one device scope. Shared mementos and the host
 * window keep the plain id (so the host's values from before device scopes keep their rows); any
 * other device stores a device-scoped memento as `<id>@<scope>`.
 */
export function scopedMementoId(
  definition: { readonly id: string; readonly scope?: MementoScope },
  deviceScope: string
): string {
  if (definition.scope !== 'device' || deviceScope === HOST_DEVICE_SCOPE) return definition.id;
  return `${definition.id}${DEVICE_SCOPE_SEPARATOR}${deviceScope}`;
}

/** The definition id of a stored memento id: the part before `@`. */
export function baseMementoId(mementoId: string): string {
  const at = mementoId.indexOf(DEVICE_SCOPE_SEPARATOR);
  return at < 0 ? mementoId : mementoId.slice(0, at);
}

export type MementoValue<TDef extends MementoDef<unknown, SubjectDef<string, z.ZodType>>> =
  TDef extends MementoDef<infer TValue, SubjectDef<string, z.ZodType>> ? TValue : never;
