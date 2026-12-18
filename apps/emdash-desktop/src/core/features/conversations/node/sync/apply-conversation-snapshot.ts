import type {
  ConversationRecord,
  ConversationRecords,
} from '@emdash/core/runtimes/conversations/api';
import { log } from '@emdash/shared/logger';
import { stableStringify } from '@emdash/shared/util';
import { and, eq, isNull } from 'drizzle-orm';
import {
  conversationRegistryTable as conversations,
  createConversationRegistry,
  isAnnotatedConversation,
  liveConversations,
  type ConversationRegistry,
} from '@core/features/conversations/api/node/registry';
import { conversationConfig, type ConversationConfig } from '@core/primitives/conversations/api';
import type { AppDb, DrizzleTx } from '@core/services/app-db/node/db';
import { appDbPokes } from '@core/services/app-db/node/pokes';
import type { ConversationRow } from '@core/services/app-db/node/schema';

export type ConversationHostIdentity = Readonly<{
  location: 'local' | 'remote';
  sshConnectionId: string | null;
}>;

export interface ApplyConversationSnapshotInput {
  db: AppDb;
  host: ConversationHostIdentity;
  records: ConversationRecords;
  /** Host-side observation time; defaults to now. */
  observedAt?: string;
}

export interface ApplyConversationSnapshotResult {
  adopted: number;
  refreshed: number;
  markedMissing: number;
  untracked: number;
  /** Tombstoned rows whose host record this delivery confirmed gone (ADR 0006). */
  purgedTombstones: number;
}

/**
 * Converges the client conversation registry toward one host's index (spec §5.3): the
 * authoritative snapshot applies in a single transaction through registry verbs — refresh
 * matches, adopt unknowns, sweep unmatched rows through the missing rules. Scope is per
 * host; the cache is never the authority (`conv.cache-not-authority`), so observations
 * overwrite wholesale. Callers must only invoke this after a *successful* index read: an
 * unreachable host marks nothing missing (positive assertion, spec §5.4).
 */
export async function applyConversationSnapshot(
  input: ApplyConversationSnapshotInput
): Promise<ApplyConversationSnapshotResult> {
  const now = new Date().toISOString();
  const registry = createConversationRegistry(input.db, { now: () => now });
  const startedAt = performance.now();
  const { changed, ...result } = input.db.transaction((tx) =>
    applyConversationSnapshotTx(tx, input, registry, now)
  );
  const elapsedMs = performance.now() - startedAt;
  if (elapsedMs > SLOW_APPLY_MS) {
    log.warn('Slow conversation snapshot apply', {
      name: 'applyConversationSnapshot',
      ms: Math.round(elapsedMs),
      records: Object.keys(input.records).length,
    });
  }
  // Hosts re-deliver their whole index whenever any record changes; only wake
  // conversation readers when this delivery actually changed a row.
  if (changed) appDbPokes.conversations.poke({});
  return result;
}

/** How stale a row's `lastObservedAt` may get before an unchanged delivery re-stamps it. */
const OBSERVED_AT_RESOLUTION_MS = 30_000;
/** Transactions slower than this are logged: they block the main process. */
const SLOW_APPLY_MS = 500;

function applyConversationSnapshotTx(
  tx: DrizzleTx,
  input: ApplyConversationSnapshotInput,
  registry: ConversationRegistry,
  now: string
): ApplyConversationSnapshotResult & { changed: boolean } {
  const observedAt = input.observedAt ?? now;
  const observedAtMs = Date.parse(observedAt);
  const hostRows = loadLiveHostRows(tx, input.host);
  const counts: ApplyConversationSnapshotResult = {
    adopted: 0,
    refreshed: 0,
    markedMissing: 0,
    untracked: 0,
    purgedTombstones: 0,
  };

  const rowById = new Map(hostRows.map((row) => [row.id, row]));
  const stale: string[] = [];
  let changed = false;
  const seen = new Set<string>();
  for (const record of Object.values(input.records)) {
    seen.add(record.conversationId);
    const observation = observationFor(record, input.host, observedAt);
    // Most deliveries re-observe rows that have not changed (the host re-delivers its
    // whole index on any record change). Such a row is only re-stamped, batched below,
    // once its stamp is older than OBSERVED_AT_RESOLUTION_MS.
    const known = rowById.get(record.conversationId);
    if (known !== undefined && observationMatchesRow(known, observation)) {
      if (isStale(known.lastObservedAt, observedAtMs)) stale.push(known.id);
      counts.refreshed += 1;
      continue;
    }
    changed = true;
    // Matching is a primary-key lookup on the emdash conversation id — no path matching.
    // A row cached from another host converges here too: source host is a refreshable
    // field, and the last-observed host wins on duplicated ids (spec §5).
    const existing = known ?? registry.getLive(record.conversationId, tx);
    if (existing === undefined) {
      registry.adopt(
        {
          id: record.conversationId,
          ...observation,
          createdAt: isoFromMs(record.createdAt),
        },
        tx
      );
      counts.adopted += 1;
      continue;
    }
    registry.refresh(record.conversationId, observation, tx);
    counts.refreshed += 1;
  }
  // Conversation DTOs carry `lastObservedAt`, so a re-stamp wakes readers — at most once
  // per OBSERVED_AT_RESOLUTION_MS, as the workspace applier does.
  if (registry.stampObserved(stale, observedAt, tx) > 0) changed = true;

  for (const row of hostRows) {
    if (seen.has(row.id)) continue;
    // Purge-on-mirror-confirmed-gone (ADR 0006): the delivery is the host's full
    // index, so a live tombstoned row absent from it has converged — the pending
    // deletion completed (or the record never existed). The untrack is the purge;
    // annotation never keeps a row the user already deleted visible as missing.
    if (row.deletionTombstone !== null) {
      registry.untrack([row.id], now, tx);
      counts.purgedTombstones += 1;
      changed = true;
      continue;
    }
    if (isAnnotatedConversation(row)) {
      // Task-linked records stay visible in their task as missing until the user acts.
      registry.refresh(row.id, { observedStatus: 'missing', lastObservedAt: observedAt }, tx);
      counts.markedMissing += 1;
      changed ||= row.observedStatus !== 'missing';
    } else {
      // Pure mirror entries follow the mirror.
      registry.untrack([row.id], now, tx);
      counts.untracked += 1;
      changed = true;
    }
  }

  return { ...counts, changed };
}

function loadLiveHostRows(tx: DrizzleTx, host: ConversationHostIdentity): ConversationRow[] {
  const hostIdentity =
    host.sshConnectionId === null
      ? isNull(conversations.sshConnectionId)
      : eq(conversations.sshConnectionId, host.sshConnectionId);
  return tx
    .select()
    .from(conversations)
    .where(and(liveConversations(), eq(conversations.location, host.location), hostIdentity))
    .all();
}

function observationFor(
  record: ConversationRecord,
  host: ConversationHostIdentity,
  observedAt: string
) {
  return {
    title: record.title,
    provider: record.provider,
    type: record.type,
    // The index stores config opaquely (spec §3.2); its inner shape is client business,
    // written by this client family — parseable by the versioned column on read.
    config: record.config as ConversationConfig,
    cwd: record.cwd,
    workspacePath: record.workspacePath,
    providerSessionId: record.providerSessionId,
    idRegime: record.idRegime,
    lastSessionActivityAt: isoFromMs(record.lastSessionActivityAt),
    observedStatus: 'present' as const,
    createdAt: isoFromMs(record.createdAt),
    updatedAt: isoFromMs(record.updatedAt),
    location: host.location,
    sshConnectionId: host.sshConnectionId,
    lastObservedAt: observedAt,
  };
}

type ConversationObservationValues = ReturnType<typeof observationFor>;

const OBSERVED_SCALARS = [
  'title',
  'provider',
  'type',
  'cwd',
  'workspacePath',
  'providerSessionId',
  'idRegime',
  'lastSessionActivityAt',
  'observedStatus',
  'createdAt',
  'updatedAt',
  'location',
  'sshConnectionId',
] as const satisfies readonly (keyof ConversationObservationValues & keyof ConversationRow)[];

/** True when a refresh would change nothing but `lastObservedAt`. */
function observationMatchesRow(
  row: ConversationRow,
  observation: ConversationObservationValues
): boolean {
  if (row.lastObservedAt === null) return false;
  for (const key of OBSERVED_SCALARS) {
    if (observation[key] !== row[key]) return false;
  }
  return stableStringify(normalizeConfig(observation.config)) === stableStringify(row.config);
}

/**
 * The config as the versioned column would read it back after a write, so it compares
 * with the parsed row value. Silent on failure, like a corrupt row read as null; a
 * mismatch only costs the refresh this check exists to skip.
 */
function normalizeConfig(config: ConversationConfig | null | undefined): ConversationConfig | null {
  if (config === null || config === undefined) return null;
  const parsed = conversationConfig.safeParse(JSON.parse(JSON.stringify(config)));
  return parsed.status === 'ok' ? parsed.data : null;
}

function isStale(lastObservedAt: string | null, observedAtMs: number): boolean {
  if (lastObservedAt === null) return true;
  const stampedMs = Date.parse(lastObservedAt);
  return Number.isNaN(stampedMs) || observedAtMs - stampedMs >= OBSERVED_AT_RESOLUTION_MS;
}

function isoFromMs(ms: number): string;
function isoFromMs(ms: number | null): string | null;
function isoFromMs(ms: number | null): string | null {
  return ms === null ? null : new Date(ms).toISOString();
}
