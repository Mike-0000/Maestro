import {
  remoteOverviewSchema,
  type RemoteOverview,
} from '@emdash/core/services/remote-control/api';
import { z } from 'zod';
import { deviceKeyOf, sessionSchema, type SessionInfo } from './session-api';

const DATABASE = 'maestro-remote';
const STORE = 'protected';
const ROOT = 'device';
const DAY = 86_400_000;
const WORKSPACE_TTL = DAY;
const LOCAL_TTL = 7 * DAY;
const OPEN_TIMEOUT = 1_500;

const workspaceSchema = z.object({
  session: sessionSchema,
  overview: remoteOverviewSchema,
  syncedAt: z.number(),
});
const contextSchema = z.object({
  path: z.string(),
  under: z.string(),
  project: z.string().nullable(),
  archived: z.boolean(),
  scroll: z.number().nonnegative(),
});
export type WorkspaceContext = z.infer<typeof contextSchema>;

type Device = { scope: string; generation: string; key: CryptoKey };
type Binding = { db: IDBDatabase; device: Device };
type Sealed = { expires: number; iv: Uint8Array<ArrayBuffer>; data: ArrayBuffer };

/** No credential, transcript, command output, project path or permission prompt in the preview. */
function workspacePreview(session: SessionInfo, overview: RemoteOverview, syncedAt: number) {
  return {
    session: sessionSchema.parse(session),
    overview: {
      host: {
        id: overview.host.id,
        name: overview.host.name,
        appVersion: overview.host.appVersion,
        bootId: overview.host.bootId,
      },
      projects: overview.projects.map(({ id, name, local }) => ({ id, name, local, path: '' })),
      providers: overview.providers.map(({ id, name }) => ({ id, name })),
      defaultProviderId: overview.defaultProviderId,
      agents: overview.agents.map((agent) => ({
        conversationId: agent.conversationId,
        taskId: agent.taskId,
        projectId: agent.projectId,
        taskName: agent.taskName,
        title: agent.title,
        providerId: agent.providerId,
        kind: agent.kind,
        status: agent.status,
        running: agent.running,
        needsAttention: agent.needsAttention,
        lastActivityAt: agent.lastActivityAt,
        archived: agent.archived,
        sessionStartedAt: agent.sessionStartedAt,
      })),
    },
    syncedAt,
  };
}

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE, 1);
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      reject(new Error('Device storage is unavailable'));
    }, OPEN_TIMEOUT);
    request.onupgradeneeded = () => {
      request.result.createObjectStore(STORE).createIndex('expires', 'expires');
    };
    request.onerror = () => {
      clearTimeout(timeout);
      reject(request.error);
    };
    request.onsuccess = () => {
      clearTimeout(timeout);
      const db = request.result;
      if (timedOut) {
        db.close();
        return;
      }
      db.onversionchange = () => db.close();
      resolve(db);
    };
  });
}

/** Check the generation and perform the operation in one transaction, including across tabs. */
function transaction<T>(
  db: IDBDatabase,
  mode: IDBTransactionMode,
  perform: (store: IDBObjectStore, current: Device | undefined) => T | IDBRequest<T>
): Promise<T> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, mode);
    const store = tx.objectStore(STORE);
    const root = store.get(ROOT);
    let result: T | IDBRequest<T>;
    root.onsuccess = () => {
      try {
        result = perform(store, root.result as Device | undefined);
      } catch (error) {
        tx.abort();
        reject(error);
      }
    };
    tx.onabort = () => reject(tx.error ?? new Error('Device storage transaction aborted'));
    tx.oncomplete = () => resolve(result instanceof IDBRequest ? result.result : result);
  });
}

async function digest(value: string): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return btoa(String.fromCharCode(...new Uint8Array(hash)));
}

function aad(device: Device, key: string, expires: number): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(JSON.stringify([device.scope, device.generation, key, expires]));
}

async function existingDevice(db: IDBDatabase): Promise<Binding | null> {
  const device = await transaction(db, 'readwrite', (store, current) => {
    const expired = store.index('expires').openKeyCursor(IDBKeyRange.upperBound(Date.now()));
    expired.onsuccess = () => {
      const cursor = expired.result;
      if (!cursor) return;
      store.delete(cursor.primaryKey);
      cursor.continue();
    };
    return current;
  });
  return device ? { db, device } : null;
}

async function bindDevice(
  db: IDBDatabase,
  scope: string,
  previousGeneration: string | undefined
): Promise<Binding> {
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, [
    'encrypt',
    'decrypt',
  ]);
  const device = await transaction(db, 'readwrite', (store, current) => {
    if (current?.scope === scope) return current;
    if (current?.generation !== previousGeneration) throw new Error('This device has changed');
    const next = { scope, generation: crypto.randomUUID(), key };
    store.clear();
    store.put(next, ROOT);
    return next;
  });
  return { db, device };
}

function requireCurrent(current: Device | undefined, device: Device): void {
  if (current?.generation !== device.generation) throw new Error('This device has changed');
}

/**
 * One pairing per origin, matching the HttpOnly cookie. The key is never exported. Record names
 * are digests, and the device, name and expiry are authenticated along with each JSON value.
 * Only a confirmed pairing can create a key. Reads fail closed; writes resolve only on commit.
 */
export class OfflineCache {
  private readonly database = openDatabase();
  private binding = this.database.then(existingDevice).catch(() => null);
  private readonly pending = new Map<string, Promise<unknown>>();

  activate(deviceKey: string): void {
    this.binding = this.binding
      .then(async (previous) => {
        const scope = await digest(deviceKey);
        if (previous?.device.scope === scope) return previous;
        return bindDevice(await this.database, scope, previous?.device.generation);
      })
      .catch(() => null);
  }

  clear(): Promise<void> {
    const purged = this.binding.then(async (binding) => {
      if (!binding) return;
      await transaction(binding.db, 'readwrite', (store, current) => {
        if (current?.generation === binding.device.generation) store.clear();
      });
    });
    // Invalidate already queued operations synchronously; a later pairing waits for deletion.
    this.binding = purged.then(
      () => null,
      () => null
    );
    return purged;
  }

  async restore() {
    const binding = await this.binding;
    if (!binding) return null;
    const [workspace, context] = await Promise.all([this.read('workspace'), this.read('context')]);
    const result = workspaceSchema.safeParse(workspace);
    if (!result.success) return null;
    const { session, overview } = result.data;
    const deviceKey = deviceKeyOf(session);
    if (!deviceKey || overview.host.id !== session.hostId) return null;
    if ((await digest(deviceKey)) !== binding.device.scope) return null;
    const view = contextSchema.safeParse(context);
    return { ...result.data, context: view.success ? view.data : null };
  }

  saveWorkspace(session: SessionInfo, overview: RemoteOverview, syncedAt: number): Promise<void> {
    return this.write('workspace', workspacePreview(session, overview, syncedAt), WORKSPACE_TTL);
  }

  saveContext(context: WorkspaceContext): Promise<void> {
    return this.write('context', context, WORKSPACE_TTL);
  }

  readLocal<T>(key: string): Promise<T | undefined> {
    return this.read<T>(`local:${key}`);
  }

  saveLocal(key: string, value: unknown): Promise<void> {
    return this.write(`local:${key}`, value, LOCAL_TTL);
  }

  removeLocal(key: string): Promise<void> {
    return this.ordered(`local:${key}`, async ({ db, device }, name) => {
      await transaction(db, 'readwrite', (store, current) => {
        requireCurrent(current, device);
        store.delete(name);
      });
    });
  }

  private read<T>(key: string): Promise<T | undefined> {
    return this.ordered(key, async ({ db, device }, name) => {
      const record = await transaction<Sealed | undefined>(db, 'readonly', (store, current) => {
        requireCurrent(current, device);
        return store.get(name);
      });
      if (!record || record.expires <= Date.now()) return undefined;
      const bytes = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: record.iv, additionalData: aad(device, name, record.expires) },
        device.key,
        record.data
      );
      return JSON.parse(new TextDecoder().decode(bytes)) as T;
    }).catch(() => undefined);
  }

  private async write(key: string, value: unknown, ttl: number): Promise<void> {
    // Capture now: the caller can mutate a draft while an earlier save is still committing.
    const json = JSON.stringify(value);
    return this.ordered(key, async ({ db, device }, name) => {
      const expires = Date.now() + ttl;
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const data = await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv, additionalData: aad(device, name, expires) },
        device.key,
        new TextEncoder().encode(json)
      );
      await transaction(db, 'readwrite', (store, current) => {
        requireCurrent(current, device);
        store.put({ expires, iv, data } satisfies Sealed, name);
      });
    });
  }

  // Do not let an old encryption finish after a newer draft or after deleting the outbox.
  private async ordered<T>(
    key: string,
    operation: (binding: Binding, name: string) => Promise<T>
  ): Promise<T> {
    const expected = this.binding;
    const previous = this.pending.get(key);
    const run = async (): Promise<T> => {
      const binding = await expected;
      if (!binding || expected !== this.binding) throw new Error('Device storage unavailable');
      const result = await operation(binding, await digest(key));
      if (expected !== this.binding) throw new Error('This device has changed');
      return result;
    };
    const task = previous ? previous.then(run, run) : run();
    this.pending.set(key, task);
    try {
      return await task;
    } finally {
      if (this.pending.get(key) === task) this.pending.delete(key);
    }
  }
}
