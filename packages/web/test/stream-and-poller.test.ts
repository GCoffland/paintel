import { describe, expect, it, vi } from 'vitest';
import {
  applyReactionToStreamState,
  computeAdjustedFilterCounts,
  describeReactionActionLabel,
  restoreUndoInStreamState,
} from '../src/lib/stream-state.js';
import { createJobPollerController } from '../src/lib/job-poller.js';

describe('stream-state pure optimistic inbox triage & inline undo controller', () => {
  const sampleItems = [
    { id: 10, title: 'Post A', reaction: null, is_dismissed: false },
    { id: 20, title: 'Post B', reaction: null, is_dismissed: false },
    { id: 30, title: 'Post C', reaction: null, is_dismissed: false },
  ];

  it('adjusts unseen/liked/all counts accurately across vote, dismiss, and undo transitions', () => {
    const start = { unseen: 3, liked: 1, all: 4 };

    // Unseen -> Like: unseen -1, liked +1, all unchanged
    const afterLike = computeAdjustedFilterCounts(start, null, false, 'like', false);
    expect(afterLike).toEqual({ unseen: 2, liked: 2, all: 4 });

    // Unseen -> Dismiss: unseen -1, liked unchanged, all -1
    const afterDismiss = computeAdjustedFilterCounts(start, null, false, null, true);
    expect(afterDismiss).toEqual({ unseen: 2, liked: 1, all: 3 });

    // Liked -> Dislike: unseen unchanged, liked -1, all -1
    const afterFlipNeg = computeAdjustedFilterCounts(afterLike, 'like', false, 'dislike', false);
    expect(afterFlipNeg).toEqual({ unseen: 2, liked: 1, all: 3 });
  });

  it('removes acted-on cards in unseen mode while recording indexed undo state, and restores in-place on undo', () => {
    const res = applyReactionToStreamState({
      items: sampleItems,
      counts: { unseen: 3, liked: 0, all: 3 },
      activeFilter: 'unseen',
      streamKey: 'feed:unseen:1',
      itemId: 20,
      inputReaction: 'love',
      newReaction: 'love',
      newDismissed: false,
    });

    expect(res.items.map((x) => x.id)).toEqual([10, 30]);
    expect(res.counts).toEqual({ unseen: 2, liked: 1, all: 3 });
    expect(res.undoEntry).not.toBeNull();
    expect(res.undoEntry?.index).toBe(1);
    expect(res.undoEntry?.label).toBe(describeReactionActionLabel('love'));

    const restored = restoreUndoInStreamState(res.items, res.undoEntry!, null, false);
    expect(restored.map((x) => x.id)).toEqual([10, 20, 30]);
    expect(restored[1].reaction).toBeNull();
  });

  it('keeps positively voted cards visible in all mode without emitting an undo removal bar', () => {
    const res = applyReactionToStreamState({
      items: sampleItems,
      counts: { unseen: 3, liked: 0, all: 3 },
      activeFilter: 'all',
      streamKey: 'feed:all:1',
      itemId: 10,
      inputReaction: 'like',
      newReaction: 'like',
      newDismissed: false,
    });

    expect(res.items.map((x) => x.id)).toEqual([10, 20, 30]);
    expect(res.items[0].reaction).toBe('like');
    expect(res.undoEntry).toBeNull();
  });
});

describe('createJobPollerController inFlight mutex & idle teardown', () => {
  it('polls only while active, prevents overlapping in-flight ticks, and cleans up on dispose', async () => {
    vi.useFakeTimers();
    try {
      let releaseTick: (() => void) | null = null;
      let calls = 0;
      const poller = createJobPollerController({
        intervalMs: 1000,
        onTick: async () => {
          calls += 1;
          await new Promise<void>((resolve) => {
            releaseTick = resolve;
          });
        },
      });

      // Idle initially -> advancing timers triggers 0 calls
      await vi.advanceTimersByTimeAsync(3000);
      expect(calls).toBe(0);

      // Enable polling -> first tick fires at 1000ms and stays in-flight
      poller.setShouldPoll(true);
      expect(poller.isRunning()).toBe(true);

      await vi.advanceTimersByTimeAsync(1000);
      expect(calls).toBe(1);

      // While first tick is still in-flight, advancing 3000ms must NOT overlap a second tick!
      await vi.advanceTimersByTimeAsync(3000);
      expect(calls).toBe(1);

      // Release first tick -> next interval fires cleanly
      releaseTick!();
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(1000);
      expect(calls).toBe(2);
      releaseTick!();

      // Disabling stops future ticks
      poller.setShouldPoll(false);
      expect(poller.isRunning()).toBe(false);
      await vi.advanceTimersByTimeAsync(3000);
      expect(calls).toBe(2);

      poller.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});
