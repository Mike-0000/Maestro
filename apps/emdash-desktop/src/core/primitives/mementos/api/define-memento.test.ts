import { defineVersionedSchema } from '@emdash/core/primitives/versioned-schema/api';
import { describe, expect, expectTypeOf, it } from 'vitest';
import { z } from 'zod';
import { defineSubject } from '@core/primitives/subjects/api';
import {
  baseMementoId,
  days,
  defineMemento,
  scopedMementoId,
  DEFAULT_PERSISTED_MAX_ENTRIES,
  DEFAULT_TRANSIENT_MAX_ENTRIES,
  type MementoValue,
} from './define-memento';

const taskSubject = defineSubject({
  kind: 'task',
  key: z.object({ taskId: z.string() }),
  encode: ({ taskId }) => taskId,
});

const drawerSchema = defineVersionedSchema()
  .initial(
    '1',
    z.object({
      version: z.literal('1'),
      open: z.boolean(),
    })
  )
  .build();

describe('defineMemento', () => {
  it('normalizes persisted retention defaults', () => {
    const definition = defineMemento({
      id: 'tasks.drawer',
      subject: taskSubject,
      schema: drawerSchema,
      default: { version: '1' as const, open: false },
    });

    expect(definition.retention).toEqual({
      tier: 'persisted',
      maxAge: days(60),
      maxEntries: DEFAULT_PERSISTED_MAX_ENTRIES,
    });
    expectTypeOf<MementoValue<typeof definition>>().toEqualTypeOf<{
      version: '1';
      open: boolean;
    }>();
  });

  it('normalizes transient retention defaults', () => {
    const definition = defineMemento({
      id: 'tasks.drawer-scroll',
      subject: taskSubject,
      schema: drawerSchema,
      default: { version: '1' as const, open: false },
      retention: { tier: 'transient' },
    });

    expect(definition.retention).toEqual({
      tier: 'transient',
      maxEntries: DEFAULT_TRANSIENT_MAX_ENTRIES,
    });
  });

  it('inherits retention defaults from the subject kind', () => {
    const boundedSubject = defineSubject({
      kind: 'bounded',
      key: z.string(),
      encode: (key) => key,
      retention: { maxAge: 123, maxEntries: 4 },
    });
    const definition = defineMemento({
      id: 'bounded.drawer',
      subject: boundedSubject,
      schema: drawerSchema,
      default: { version: '1' as const, open: false },
    });

    expect(definition.retention).toEqual({
      tier: 'persisted',
      maxAge: 123,
      maxEntries: 4,
    });
  });

  it('rejects empty ids', () => {
    expect(() =>
      defineMemento({
        id: ' ',
        subject: taskSubject,
        schema: drawerSchema,
        default: { version: '1' as const, open: false },
      })
    ).toThrow('must not be empty');
  });

  it('is shared unless it says it belongs to the device', () => {
    const shared = defineMemento({
      id: 'tasks.drawer',
      subject: taskSubject,
      schema: drawerSchema,
      default: { version: '1' as const, open: false },
    });
    const device = defineMemento({
      id: 'tasks.layout',
      scope: 'device',
      subject: taskSubject,
      schema: drawerSchema,
      default: { version: '1' as const, open: false },
    });

    expect(shared.scope).toBe('shared');
    expect(device.scope).toBe('device');
  });

  it('rejects ids that contain the device scope separator', () => {
    expect(() =>
      defineMemento({
        id: 'tasks.drawer@x',
        subject: taskSubject,
        schema: drawerSchema,
        default: { version: '1' as const, open: false },
      })
    ).toThrow("must not contain '@'");
  });
});

describe('scopedMementoId', () => {
  it('keys a device-scoped memento by device, the host window by the plain id', () => {
    const device = { id: 'workbench.sidebar', scope: 'device' as const };

    expect(scopedMementoId(device, 'host')).toBe('workbench.sidebar');
    expect(scopedMementoId(device, 'device-1')).toBe('workbench.sidebar@device-1');
  });

  it('keeps shared mementos under the plain id on every device', () => {
    expect(scopedMementoId({ id: 'canvas.board', scope: 'shared' }, 'device-1')).toBe(
      'canvas.board'
    );
    expect(scopedMementoId({ id: 'canvas.board' }, 'device-1')).toBe('canvas.board');
  });

  it('finds the definition id of a stored id', () => {
    expect(baseMementoId('workbench.sidebar@device-1')).toBe('workbench.sidebar');
    expect(baseMementoId('workbench.sidebar')).toBe('workbench.sidebar');
  });
});
