import { describe, expect, it, vi } from 'vitest';
import type { TaskManagerHooks } from '@core/features/tasks/api/node/task-session-manager';
import { HookCore } from '@core/primitives/hooks/api/hookable';
import { appDbPokes, matchProject } from '@core/services/app-db/node/pokes';
import { createTasksWireController } from './wire-controller';

type ControllerOptions = Parameters<typeof createTasksWireController>[0];

function controller(taskSessions: HookCore<TaskManagerHooks>) {
  return createTasksWireController({
    db: {} as ControllerOptions['db'],
    service: {} as ControllerOptions['service'],
    taskList: { load: async () => ({ tasks: [] }) },
    telemetry: {} as ControllerOptions['telemetry'],
    taskSessions,
  });
}

describe('tasks wire controller: task sessions refresh the task list', () => {
  it('pokes the project task list when a task session starts or ends, until disposed', async () => {
    const hooks = new HookCore<TaskManagerHooks>(() => {});
    const tasks = controller(hooks);
    const poked = vi.fn();
    const unsubscribe = appDbPokes.tasks.subscription(matchProject('project-1')).subscribe(poked);

    await hooks.callHook('task:provisioned', {
      projectId: 'project-1',
      taskId: 'task-1',
      branchName: 'main',
      workspaceId: 'workspace-1',
    });
    expect(poked).toHaveBeenCalledTimes(1);

    await hooks.callHook('task:torn-down', {
      projectId: 'project-1',
      taskId: 'task-1',
      workspaceId: 'workspace-1',
    });
    expect(poked).toHaveBeenCalledTimes(2);

    await tasks.dispose();
    await hooks.callHook('task:provisioned', {
      projectId: 'project-1',
      taskId: 'task-2',
      branchName: undefined,
      workspaceId: 'workspace-2',
    });
    expect(poked).toHaveBeenCalledTimes(2);
    unsubscribe();
  });
});
