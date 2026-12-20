import { TaskAppBrowserService } from '@core/features/browser/api/browser/task-app-browsers';
import {
  contributeScopedStore,
  getAppStores,
  scopedStoreToken,
  type AppScopedStoreContribution,
} from '@core/primitives/scoped-stores/browser';

export const taskAppBrowsersToken = scopedStoreToken<TaskAppBrowserService>('browser.taskApps');

export const browserAppStoreContributions: readonly AppScopedStoreContribution[] = [
  contributeScopedStore({
    token: taskAppBrowsersToken,
    create: () => {
      // The only owner of agents' open requests: they route to the task view's tab or a hidden
      // background page (`BackgroundAppBrowserHost`).
      const service = new TaskAppBrowserService({ serveOpenRequests: true });
      service.start();
      return service;
    },
    dispose: (service) => service.dispose(),
  }),
];

/** Returns the app-scoped owner of the task app browsers agents and the conductor use. */
export function getTaskAppBrowsers(): TaskAppBrowserService {
  return getAppStores().get(taskAppBrowsersToken);
}
