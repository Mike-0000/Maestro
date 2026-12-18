import path from 'node:path';
import { defineWireComponent, requireContract } from '@emdash/wire/worker';
import { z } from 'zod';
import { fileSearchContract } from '#runtimes/file-search/api';
import { createFileSearchController } from '#runtimes/file-search/node/api/controller';
import { FileSearchRuntime } from '#runtimes/file-search/node/file-search-runtime';
import { fsWatchContract } from '#services/fs-watch/api';
import { createProcessWatchServiceFromDependency } from '#services/fs-watch/node/process-watch-service';
import { userShellEnvContract } from '#services/shell-env/api';
import { removeLegacyFileSearchDatabase } from './legacy-database-cleanup';

export const fileSearchComponentConfigSchema = z.object({
  /**
   * The SQLite path index earlier versions kept. Only used to delete it (and its WAL, journal and
   * backup siblings) on start; path indexes now live in memory.
   */
  legacyDatabasePath: z
    .string()
    .min(1)
    .refine((value) => value === ':memory:' || path.isAbsolute(value), {
      message: 'File-search legacy database path must be absolute or :memory:',
    })
    .optional(),
  ripgrepPath: z.string().min(1).optional(),
  maxConcurrentScans: z.number().int().positive().optional(),
  maxConcurrentContentSearches: z.number().int().positive().optional(),
});

export type FileSearchComponentConfig = z.infer<typeof fileSearchComponentConfigSchema>;

export const fileSearchComponent = defineWireComponent({
  id: 'file-search',
  contract: fileSearchContract,
  requirements: {
    watcher: requireContract(fsWatchContract),
    userEnv: requireContract(userShellEnvContract),
  },
  configSchema: fileSearchComponentConfigSchema,
  create: ({ config, dependencies, instance, logger, scope }) => {
    const legacyDatabasePath = config.legacyDatabasePath;
    if (legacyDatabasePath) {
      // Fire-and-forget: a locked or slow disk must never delay the worker becoming ready.
      void scope
        .run('legacy-db-cleanup', async () => {
          const result = await removeLegacyFileSearchDatabase(legacyDatabasePath, {
            onError: (context, error) => logger.warn(context, { error }),
          });
          if (result.removed.length > 0 || result.deferred.length > 0) {
            logger.info('file-search legacy database cleanup', result);
          }
        })
        .exit.catch(() => undefined);
    }

    const watcher = createProcessWatchServiceFromDependency({
      client: dependencies.watcher,
      logger,
      scope,
    });
    const runtime = new FileSearchRuntime({
      watcher,
      env: () => dependencies.userEnv.get(),
      ripgrepPath: config.ripgrepPath,
      maxConcurrentScans: config.maxConcurrentScans,
      maxConcurrentContentSearches: config.maxConcurrentContentSearches,
      onError: (context, error) => logger.warn(context, { error }),
    });
    scope.add(() => runtime.dispose());

    return instance({
      scope,
      controller: createFileSearchController(runtime),
    });
  },
});
