import { defineVersionedSchema } from '@emdash/core/primitives/versioned-schema/api';
import { createTestWire } from '@emdash/wire/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  defineMemento,
  mementosWireContract,
  type MementoCatalogEntry,
} from '@core/primitives/mementos/api';
import { MementoClient } from '@core/primitives/mementos/browser/memento-client';
import { defineSubject } from '@core/primitives/subjects/api';
import { MementoService } from '@core/services/mementos/node/memento-service';
import {
  MementoPersistenceService,
  mementosSqliteStore,
} from '@core/services/mementos/node/persistence';
import { createMementosWireController } from '@core/services/mementos/node/wire-controller';

const taskSubject = defineSubject({
  kind: 'task',
  key: z.object({ taskId: z.string() }),
  encode: ({ taskId }) => taskId,
});

const layoutSchema = defineVersionedSchema()
  .initial('1', z.object({ version: z.literal('1'), width: z.number() }))
  .build();

const layoutMemento = defineMemento({
  id: 'tasks.layout',
  scope: 'device',
  subject: taskSubject,
  schema: layoutSchema,
  default: { version: '1' as const, width: 100 },
});
const sharedMemento = defineMemento({
  id: 'tasks.shared',
  subject: taskSubject,
  schema: layoutSchema,
  default: { version: '1' as const, width: 100 },
});
const transientLayoutMemento = defineMemento({
  id: 'tasks.scroll',
  scope: 'device',
  subject: taskSubject,
  schema: layoutSchema,
  default: { version: '1' as const, width: 0 },
  retention: { tier: 'transient' },
});

const subject = taskSubject({ taskId: 'task-1' });
const row = (width: number, updatedAt = 1) => ({
  version: '1',
  data: JSON.stringify({ version: '1', width }),
  updatedAt,
});

describe('MementoClient device scopes', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    await Promise.all(cleanups.splice(0).map(async (cleanup) => await cleanup()));
  });

  it('stores the host window under the plain id', async () => {
    const setup = await createSetup(cleanups);
    const client = setup.client('host');
    const handle = client.subject(subject).handle(layoutMemento);
    await handle.ready;

    handle.update({ version: '1', width: 240 });
    await client.flush();

    expect(ids(setup.persistence)).toEqual(['tasks.layout']);
  });

  it('stores a client device under <id>@<scope> and shared mementos under the plain id', async () => {
    const setup = await createSetup(cleanups);
    const client = setup.client('device-1');
    const space = client.subject(subject);
    const layout = space.handle(layoutMemento);
    const shared = space.handle(sharedMemento);
    await space.ready;

    layout.update({ version: '1', width: 240 });
    shared.update({ version: '1', width: 300 });
    await client.flush();

    expect(ids(setup.persistence)).toEqual(['tasks.layout@device-1', 'tasks.shared']);
  });

  it("starts a client from the host window's value without writing it", async () => {
    const setup = await createSetup(cleanups);
    setup.persistence.upsert({ mementoId: 'tasks.layout', kind: 'task', key: 'task-1' }, row(320));
    const client = setup.client('device-1');
    const handle = client.subject(subject).handle(layoutMemento);
    await handle.ready;

    expect(handle.value).toEqual({ version: '1', width: 320 });
    expect(handle.hasStoredValue).toBe(true);
    await client.flush();
    expect(ids(setup.persistence)).toEqual(['tasks.layout']);

    // Read once: the host window moving on later does not move this device.
    setup.persistence.upsert(
      { mementoId: 'tasks.layout', kind: 'task', key: 'task-1' },
      row(10, 2)
    );
    handle.update((current) => ({ ...current, width: current.width + 1 }));
    await client.flush();

    expect(handle.value).toEqual({ version: '1', width: 321 });
    expect(stored(setup.persistence, 'tasks.layout@device-1')).toEqual({
      version: '1',
      width: 321,
    });
    expect(stored(setup.persistence, 'tasks.layout')).toEqual({ version: '1', width: 10 });
  });

  it("prefers the device's own row over the host window's", async () => {
    const setup = await createSetup(cleanups, [layoutMemento]);
    setup.persistence.upsert({ mementoId: 'tasks.layout', kind: 'task', key: 'task-1' }, row(320));
    setup.persistence.upsert(
      { mementoId: 'tasks.layout@device-1', kind: 'task', key: 'task-1' },
      row(500)
    );
    const client = setup.client('device-1');
    const space = client.subject(subject);
    await space.ready;

    expect(space.handle(layoutMemento).value).toEqual({ version: '1', width: 500 });
  });

  it('resets a seeded device to the default, not to the host value', async () => {
    const setup = await createSetup(cleanups);
    setup.persistence.upsert({ mementoId: 'tasks.layout', kind: 'task', key: 'task-1' }, row(320));
    const client = setup.client('device-1');
    const handle = client.subject(subject).handle(layoutMemento);
    await handle.ready;

    await handle.reset();

    expect(handle.value).toEqual({ version: '1', width: 100 });
    expect(handle.hasStoredValue).toBe(false);
  });

  it('keys transient device-scoped mementos by device as well', async () => {
    const setup = await createSetup(cleanups);
    const client = setup.client('device-1');
    const first = client.subject(subject).handle(transientLayoutMemento);
    first.update({ version: '1', width: 42 });

    expect(client.mementoIdFor(transientLayoutMemento)).toBe('tasks.scroll@device-1');
    expect(client.subject(subject).handle(transientLayoutMemento).value).toEqual({
      version: '1',
      width: 42,
    });
    expect(ids(setup.persistence)).toEqual([]);
  });
});

function ids(persistence: MementoPersistenceService): string[] {
  return persistence.snapshot().map(({ mementoId }) => mementoId);
}

function stored(persistence: MementoPersistenceService, mementoId: string): unknown {
  const found = persistence.getRow({ mementoId, kind: 'task', key: 'task-1' });
  return found ? JSON.parse(found.data) : null;
}

async function createSetup(
  cleanups: Array<() => Promise<void>>,
  catalog: readonly MementoCatalogEntry[] = []
): Promise<{
  client: (deviceScope: string) => MementoClient;
  persistence: MementoPersistenceService;
}> {
  const handle = await mementosSqliteStore.openTemp();
  const persistence = new MementoPersistenceService(handle);
  const service = new MementoService({ persistence });
  const wire = createTestWire(mementosWireContract, createMementosWireController(service));
  const clients: MementoClient[] = [];
  cleanups.push(async () => {
    await Promise.all(clients.map(async (client) => await client.dispose()));
    await wire.dispose();
    await service.dispose();
  });
  return {
    client: (deviceScope) => {
      const client = new MementoClient(wire.client, {
        catalog,
        deviceScope,
        debounceMs: 5,
        registerBeforeUnload: false,
      });
      clients.push(client);
      return client;
    },
    persistence,
  };
}
