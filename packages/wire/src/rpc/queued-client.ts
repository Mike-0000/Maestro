import type {
  ContractClient,
  EventStreamClientHandle,
  EventStreamSubscribeOptions,
  FileUploadCallOptions,
  LiveClientHandle,
  LiveJobClientHandle,
  LiveLogClientHandle,
  LiveModelClientHandle,
  MutationCallOptions,
  ProcedureCallOptions,
} from '../api/client';
import type { Contract, ContractDefinitions } from '../api/define';
import { isEndpointDef } from '../api/define';
import { WireError } from '../api/protocol';
import { encodeTopic } from '../api/topics';

/**
 * A queueing (VS Code barrier style) view over a client that is not available
 * yet. Every endpoint waits for the readiness promise internally, so callers
 * can issue calls before the backing worker or connection exists: early calls
 * queue on the readiness promise and complete once it resolves, and a
 * readiness failure (for example a worker spawn error) rejects every queued
 * and future call with that failure. Calls requiring a connection never wait
 * on an outstanding readiness barrier. No artificial timeout is introduced —
 * the readiness promise's own lifecycle decides when queued calls settle.
 *
 * Live endpoint handles are constructed synchronously with their canonical
 * topics (the same `encodeTopic` scheme the real client uses); only their
 * traffic (snapshot/attach/subscribe/mutate) awaits readiness.
 */
export function queuedClient<Defs extends ContractDefinitions>(
  contract: Contract<Defs>,
  ready: () => Promise<ContractClient<Defs>>
): ContractClient<Defs> {
  let memo: Promise<ContractClient<Defs>> | undefined;
  let settled = false;
  const markSettled = (): void => {
    settled = true;
  };
  const readyOnce = (requireConnected?: boolean): Promise<unknown> => {
    if (!memo) {
      memo = ready();
      void memo.then(markSettled, markSettled);
    }
    if (!requireConnected || settled) return memo;
    // Observe an already resolved promise, without registering another pending
    // command on an owner link that may not attach for hours.
    return Promise.resolve().then(() => {
      if (!settled) {
        throw new WireError('DISCONNECTED', 'Wire client is not ready', { delivery: 'not-sent' });
      }
      return memo;
    });
  };
  return buildQueuedContractClient(contract, [], readyOnce) as ContractClient<Defs>;
}

type AnyClientEntry = Record<string, unknown>;

function buildQueuedContractClient(
  contract: ContractDefinitions,
  path: string[],
  ready: (requireConnected?: boolean) => Promise<unknown>
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [name, def] of Object.entries(contract)) {
    const entryPath = [...path, name];
    if (!isEndpointDef(def)) {
      result[name] = buildQueuedContractClient(def, entryPath, ready);
      continue;
    }

    const leaf = (options?: ProcedureCallOptions): Promise<unknown> =>
      ready(options?.requireConnected).then((client) => resolvePath(client, entryPath));

    switch (def.kind) {
      case 'procedure':
      case 'downloadFile':
        result[name] = (input: unknown, options?: ProcedureCallOptions) =>
          leaf(options).then((fn) =>
            (fn as (i: unknown, o?: ProcedureCallOptions) => unknown)(input, options)
          );
        break;
      case 'uploadFile':
        result[name] = (input: unknown, file: unknown, options?: FileUploadCallOptions) =>
          leaf(options).then((fn) =>
            (fn as (i: unknown, f: unknown, o?: FileUploadCallOptions) => unknown)(
              input,
              file,
              options
            )
          );
        break;
      case 'liveLog': {
        const handle: LiveLogClientHandle = {
          kind: 'liveLogClientHandle',
          def,
          handle: (key) =>
            queuedLiveHandle(encodeTopic(def.id, key), async () =>
              ((await leaf()) as LiveLogClientHandle).handle(key)
            ),
        };
        result[name] = handle;
        break;
      }
      case 'eventStream': {
        const handle: EventStreamClientHandle = {
          kind: 'eventStreamClientHandle',
          def,
          handle: (key) =>
            queuedLiveHandle(encodeTopic(def.id, key), async () =>
              ((await leaf()) as EventStreamClientHandle).handle(key)
            ),
          subscribe: async (key, options: EventStreamSubscribeOptions) =>
            await ((await leaf()) as EventStreamClientHandle).subscribe(key, options),
        };
        result[name] = handle;
        break;
      }
      case 'liveJob': {
        const handle: LiveJobClientHandle = {
          kind: 'liveJobClientHandle',
          def,
          start: async (input, options) =>
            await ((await leaf(options)) as LiveJobClientHandle).start(input, options),
          cancel: async (jobId, options) => {
            await ((await leaf(options)) as LiveJobClientHandle).cancel(jobId, options);
          },
          handle: (jobId) =>
            queuedLiveHandle(encodeTopic(def.id, { jobId }), async () =>
              ((await leaf()) as LiveJobClientHandle).handle(jobId)
            ),
        };
        result[name] = handle;
        break;
      }
      case 'liveModel': {
        const handle = {
          kind: 'liveModelClientHandle',
          def,
          state: (key: unknown, stateName: string) =>
            queuedLiveHandle(encodeTopic(def.states[stateName].id, key), async () =>
              (
                (await leaf()) as {
                  state(key: unknown, name: string): LiveClientHandle;
                }
              ).state(key, stateName)
            ),
          mutate: async (
            mutationName: string,
            envelope: { key: unknown; input: unknown; mutationId?: string },
            options?: MutationCallOptions
          ) =>
            await (
              (await leaf(options)) as {
                mutate(
                  name: string,
                  envelope: { key: unknown; input: unknown; mutationId?: string },
                  options?: MutationCallOptions
                ): Promise<unknown>;
              }
            ).mutate(mutationName, envelope, options),
        };
        result[name] = handle as unknown as LiveModelClientHandle;
        break;
      }
    }
  }
  return result;
}

function queuedLiveHandle<T>(
  topic: string,
  getHandle: () => Promise<LiveClientHandle<T>>
): LiveClientHandle<T> {
  return {
    topic,
    snapshot: async (cursor) => await (await getHandle()).snapshot(cursor),
    attach: async (push, options) => await (await getHandle()).attach(push, options),
    asLiveSource() {
      return {
        snapshot: async (cursor) => await (await getHandle()).snapshot(cursor),
        subscribe: async (cb, options) =>
          await (await getHandle()).asLiveSource().subscribe(cb, options),
      };
    },
  };
}

function resolvePath(client: unknown, path: string[]): unknown {
  let current: unknown = client;
  for (const segment of path) {
    current = (current as AnyClientEntry)[segment];
  }
  return current;
}
