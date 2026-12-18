import { Images } from 'lucide-react';
import { observer } from 'mobx-react-lite';
import type {
  ResolvedTab,
  TabBarItemProps,
  TabContentProps,
  TabEntry,
  TabProvider,
  TabResource,
} from '@core/primitives/workbench-shell/browser/tabs/core/tab-provider';
import { createTabProvider } from '@core/primitives/workbench-shell/browser/tabs/core/tab-provider-registry';
import {
  GenericTabDragPreview,
  GenericTabItem,
} from '@core/primitives/workbench-shell/browser/tabs/tab-bar/generic-tab-item';
import type { MEDIA_REVIEW_TAB_KIND } from '../api/browser/open-review';
import type { ReviewRef } from '../api/types';
import { ReviewBoard } from './review-board/review-board';

/**
 * The tab kind, checked against `MEDIA_REVIEW_TAB_KIND` at compile time only: importing the
 * opener at runtime would pull navigation and the task views into the tab registry's imports.
 */
const KIND: typeof MEDIA_REVIEW_TAB_KIND = 'media-review';

/** A review tab holds nothing live of its own: the board loads and watches its review. */
class MediaReviewTabResource implements TabResource {
  constructor(readonly ref: ReviewRef) {}

  dispose(): void {}
}

const tabIcon = <Images className="size-3.5 shrink-0 text-foreground-passive" aria-hidden />;

const MediaReviewTabBarItem = observer(function MediaReviewTabBarItem({
  tab,
  host,
  ctx,
}: TabBarItemProps<MediaReviewTabResource>) {
  const { ref } = tab.resource;
  return (
    <GenericTabItem
      tab={tab}
      host={host}
      ctx={ctx}
      label={ref.title}
      tooltip={`Review: ${ref.title}`}
      preSlot={tabIcon}
    />
  );
});

function MediaReviewTabBarItemDragPreview({ tab }: { tab: ResolvedTab<MediaReviewTabResource> }) {
  return <GenericTabDragPreview preSlot={tabIcon} label={tab.resource.ref.title} />;
}

const MediaReviewTabContent = observer(function MediaReviewTabContent({ host }: TabContentProps) {
  const active = host.resolvedTabs.find((tab) => tab.isActive);
  if (active?.kind !== KIND) return null;
  const { ref } = active.resource as MediaReviewTabResource;
  return <ReviewBoard key={`${ref.workspaceId}:${ref.reviewId}`} reviewRef={ref} />;
});

/**
 * A media review board as a task-view tab, opened beside the agent that presented it. Its state
 * names the review; the board reads everything else through the media-gen Wire client.
 */
export const mediaReviewTabProvider: TabProvider<
  typeof KIND,
  ReviewRef,
  MediaReviewTabResource,
  ReviewRef
> = createTabProvider({
  kind: KIND,
  mount: 'single',
  resourceKey: (state: ReviewRef) => `${state.workspaceId}:${state.reviewId}`,

  initialize(entry: TabEntry<ReviewRef>): MediaReviewTabResource {
    return new MediaReviewTabResource(entry.state);
  },

  dispose(_entry: TabEntry<ReviewRef>, resource: MediaReviewTabResource): void {
    resource.dispose();
  },

  TabBarItem: MediaReviewTabBarItem,
  TabBarItemDragPreview: MediaReviewTabBarItemDragPreview,
  TabContent: MediaReviewTabContent,
});
