import {
  isLikedReaction,
  shouldRemoveCardFromFilterOnReaction,
} from './ui-helpers.js';
import type { FeedStreamFilterMode } from './url-state.js';

export type ReactionValue = 'love' | 'like' | 'nudge' | 'dislike' | 'veto' | null;
export type ReactionInputValue =
  | 'love'
  | 'like'
  | 'nudge'
  | 'dislike'
  | 'veto'
  | 'dismiss'
  | 'clear';

export interface StreamFilterCounts {
  unseen: number;
  liked: number;
  all: number;
}

export interface StreamCardLike {
  id: number;
  title: string;
  reaction: ReactionValue;
  is_dismissed: boolean;
}

export interface UndoActionSnapshot<T extends StreamCardLike = StreamCardLike> {
  key: string;
  item: T;
  index: number;
  previousReaction: ReactionValue;
  previousDismissed: boolean;
  label: string;
}

export function computeAdjustedFilterCounts(
  prevCounts: StreamFilterCounts,
  oldReaction: ReactionValue,
  oldDismissed: boolean,
  newReaction: ReactionValue,
  newDismissed: boolean
): StreamFilterCounts {
  const wasUnseen = oldReaction === null && !oldDismissed;
  const isNowUnseen = newReaction === null && !newDismissed;
  const wasLiked = isLikedReaction(oldReaction);
  const isNowLiked = isLikedReaction(newReaction);
  const wasInAll = !oldDismissed && oldReaction !== 'dislike' && oldReaction !== 'veto';
  const isNowInAll = !newDismissed && newReaction !== 'dislike' && newReaction !== 'veto';

  return {
    unseen: Math.max(0, prevCounts.unseen + (isNowUnseen ? 1 : 0) - (wasUnseen ? 1 : 0)),
    liked: Math.max(0, prevCounts.liked + (isNowLiked ? 1 : 0) - (wasLiked ? 1 : 0)),
    all: Math.max(0, prevCounts.all + (isNowInAll ? 1 : 0) - (wasInAll ? 1 : 0)),
  };
}

export function describeReactionActionLabel(reaction: ReactionInputValue): string {
  if (reaction === 'love') return 'marked ❤️ Loved';
  if (reaction === 'like') return 'marked 👍 Liked';
  if (reaction === 'nudge') return 'marked ✨ Kinda into it';
  if (reaction === 'dislike') return 'marked 👎 Disliked';
  if (reaction === 'veto') return 'marked 🚫 Vetoed';
  if (reaction === 'dismiss') return '✓ Dismissed';
  return 'updated';
}

export function applyReactionToStreamState<T extends StreamCardLike>(params: {
  items: readonly T[];
  counts: StreamFilterCounts;
  activeFilter: FeedStreamFilterMode;
  streamKey: string;
  itemId: number;
  inputReaction: ReactionInputValue;
  newReaction: ReactionValue;
  newDismissed: boolean;
}): {
  items: T[];
  counts: StreamFilterCounts;
  undoEntry: UndoActionSnapshot<T> | null;
} {
  const idx = params.items.findIndex((it) => it.id === params.itemId);
  const existingItem = idx >= 0 ? params.items[idx] : null;
  const prevReaction = existingItem?.reaction ?? null;
  const prevDismissed = existingItem?.is_dismissed ?? false;

  const nextCounts = computeAdjustedFilterCounts(
    params.counts,
    prevReaction,
    prevDismissed,
    params.newReaction,
    params.newDismissed
  );

  const shouldRemove = shouldRemoveCardFromFilterOnReaction(
    params.activeFilter,
    params.newReaction,
    params.newDismissed
  );

  if (shouldRemove && existingItem) {
    return {
      items: params.items.filter((it) => it.id !== params.itemId),
      counts: nextCounts,
      undoEntry: {
        key: params.streamKey,
        item: existingItem,
        index: idx,
        previousReaction: prevReaction,
        previousDismissed: prevDismissed,
        label: describeReactionActionLabel(params.inputReaction),
      },
    };
  }

  return {
    items: params.items.map((it) =>
      it.id === params.itemId
        ? { ...it, reaction: params.newReaction, is_dismissed: params.newDismissed }
        : it
    ),
    counts: nextCounts,
    undoEntry: null,
  };
}

export function restoreUndoInStreamState<T extends StreamCardLike>(
  currentItems: readonly T[],
  undoEntry: UndoActionSnapshot<T>,
  restoredReaction: ReactionValue,
  restoredDismissed: boolean
): T[] {
  const restoredCard: T = {
    ...undoEntry.item,
    reaction: restoredReaction,
    is_dismissed: restoredDismissed,
  };
  const nextList = [...currentItems];
  const insertAt = Math.min(Math.max(0, undoEntry.index), nextList.length);
  nextList.splice(insertAt, 0, restoredCard);
  return nextList;
}
