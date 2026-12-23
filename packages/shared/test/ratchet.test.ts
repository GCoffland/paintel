import { describe, it, expect } from 'vitest';
import {
  canOneHopEnrich,
  atomicRatchetMerge,
  computeItemContentHash,
  type ItemRecordShape,
} from '../src/index.js';

function makeBaseItem(overrides: Partial<ItemRecordShape> = {}): ItemRecordShape {
  const item: ItemRecordShape = {
    url: 'https://venue.example.com/events/synth-night',
    entity_type: 'event',
    title: 'Synth Night',
    summary: 'Short hub blurb',
    image_url: null,
    published_at: '2026-06-01T00:00:00.000Z',
    starts_at: '2026-06-10T07:00:00.000Z',
    ends_at: '2026-06-11T07:00:00.000Z',
    is_all_day: true,
    timezone: 'America/Los_Angeles',
    rrule: null,
    rrule_until: null,
    location_name: 'Metro Hall',
    location_address: null,
    is_remote: false,
    price: 20,
    is_free: false,
    tags: ['live-music'],
    attributes: {
      organizer: 'City Synth Collective',
      exdates: ['2026-06-17T02:00:00.000Z'],
    },
    raw_text: 'Synth Night June 10',
    is_leaf_enriched: false,
    ...overrides,
  };
  item.content_hash = computeItemContentHash(item);
  return item;
}

describe('one_hop Eligibility & Atomic Ratchet Merge', () => {
  it('enforces canOneHopEnrich rules (blocks synthetic #item- fragments, Reddit domains, and already-enriched leaves)', () => {
    expect(
      canOneHopEnrich({
        isStub: true,
        existingIsLeafEnriched: false,
        itemUrl: 'https://venue.example.com/events/synth-night',
        sourceUrl: 'https://venue.example.com/events',
      })
    ).toBe(true);

    expect(
      canOneHopEnrich({
        isStub: true,
        existingIsLeafEnriched: false,
        itemUrl: 'https://venue.example.com/events#item-event-synth-night-2026-06-10',
        sourceUrl: 'https://venue.example.com/events',
      })
    ).toBe(false);

    expect(
      canOneHopEnrich({
        isStub: true,
        existingIsLeafEnriched: false,
        itemUrl: 'https://www.reddit.com/r/music/comments/1abcde',
        sourceUrl: 'https://www.google.com/alerts/feeds/123',
      })
    ).toBe(false);

    expect(
      canOneHopEnrich({
        isStub: true,
        existingIsLeafEnriched: true,
        itemUrl: 'https://venue.example.com/events/synth-night',
        sourceUrl: 'https://venue.example.com/events',
      })
    ).toBe(false);
  });

  it('pairs (starts_at, ends_at, is_all_day) atomically, upgrading all-day stub to timed leaf without regression on subsequent hub re-poll', () => {
    const stub = makeBaseItem({
      is_all_day: true,
      starts_at: '2026-06-10T07:00:00.000Z',
      ends_at: '2026-06-11T07:00:00.000Z',
      is_leaf_enriched: false,
    });

    const leaf = makeBaseItem({
      summary: 'Full leaf description with lineup and set times',
      starts_at: '2026-06-11T03:00:00.000Z', // 8pm PDT
      ends_at: '2026-06-11T06:30:00.000Z',
      is_all_day: false,
      is_leaf_enriched: true,
      raw_text: 'Full leaf description with lineup and set times and ticket details',
      tags: ['21-plus'],
      attributes: {
        organizer: 'Metro Hall Presents', // leaf overwrites stub scalar key!
        age_restriction: '21+',
        exdates: ['2026-06-24T02:00:00.000Z'],
      },
    });

    const enriched = atomicRatchetMerge(stub, leaf);
    expect(enriched.is_leaf_enriched).toBe(true);
    expect(enriched.is_all_day).toBe(false);
    expect(enriched.starts_at).toBe('2026-06-11T03:00:00.000Z');
    expect(enriched.ends_at).toBe('2026-06-11T06:30:00.000Z');
    expect(enriched.tags).toEqual(['21-plus', 'live-music']);
    expect(enriched.attributes.organizer).toBe('Metro Hall Presents');
    expect(enriched.attributes.exdates).toEqual([
      '2026-06-17T02:00:00.000Z',
      '2026-06-24T02:00:00.000Z',
    ]);

    // Subsequent coarse hub re-poll does NOT clobber enriched leaf schedule, summary, or scalar attributes!
    const laterCoarseStub = makeBaseItem({
      summary: 'Tiny hub blurb',
      is_all_day: true,
      is_leaf_enriched: false,
      attributes: {
        organizer: 'Wrong Coarse Organizer',
      },
    });
    const afterRepoll = atomicRatchetMerge(enriched, laterCoarseStub);
    expect(afterRepoll.is_all_day).toBe(false);
    expect(afterRepoll.starts_at).toBe('2026-06-11T03:00:00.000Z');
    expect(afterRepoll.summary).toBe('Full leaf description with lineup and set times');
    expect(afterRepoll.attributes.organizer).toBe('Metro Hall Presents');
    expect(afterRepoll.content_hash).toBe(enriched.content_hash);
  });

  it('tracks price drops in attributes.previous_price and deletes previous_price on price increases', () => {
    const oldListing = makeBaseItem({
      entity_type: 'listing',
      starts_at: null,
      ends_at: null,
      is_all_day: false,
      price: 500,
      attributes: { category: 'electronics', condition: 'used' },
    });

    const droppedListing = makeBaseItem({
      entity_type: 'listing',
      starts_at: null,
      ends_at: null,
      is_all_day: false,
      price: 450,
      attributes: { category: 'electronics', condition: 'used' },
    });

    const mergedDrop = atomicRatchetMerge(oldListing, droppedListing);
    expect(mergedDrop.price).toBe(450);
    expect(mergedDrop.attributes.previous_price).toBe(500);

    const raisedListing = makeBaseItem({
      entity_type: 'listing',
      starts_at: null,
      ends_at: null,
      is_all_day: false,
      price: 480,
    });

    const mergedRaise = atomicRatchetMerge(mergedDrop, raisedListing);
    expect(mergedRaise.price).toBe(480);
    expect(mergedRaise.attributes.previous_price).toBeUndefined();
  });

  it('caps non-system open attribute keys at <= 8 while exempting system keys and enforcing media summary = null', () => {
    const oldMedia = makeBaseItem({
      entity_type: 'media',
      summary: 'Should be wiped',
      starts_at: '2026-06-10T00:00:00.000Z',
      attributes: {
        vibe: 'chaotic server energy',
        approx_location: true,
        alternate_urls: ['https://a.com/1'],
        k1: 'v1',
        k2: 'v2',
        k3: 'v3',
        k4: 'v4',
        k5: 'v5',
      },
    });
    const newMedia = makeBaseItem({
      entity_type: 'media',
      summary: 'Still should be null',
      attributes: {
        alternate_urls: ['https://b.com/2'],
        k6: 'v6',
        k7: 'v7',
        k8: 'v8',
        k9: 'v9',
        k10: 'v10',
      },
    });

    const merged = atomicRatchetMerge(oldMedia, newMedia);
    expect(merged.summary).toBeNull();
    expect(merged.starts_at).toBeNull();
    expect(merged.attributes.vibe).toBe('chaotic server energy');
    expect(merged.attributes.approx_location).toBe(true);
    expect(merged.attributes.alternate_urls).toEqual(['https://a.com/1', 'https://b.com/2']);

    const systemKeys = new Set([
      'exdates',
      'alternate_urls',
      'approx_location',
      'previous_price',
      'status',
      'vibe',
    ]);
    const nonSystemKeys = Object.keys(merged.attributes).filter((k) => !systemKeys.has(k));
    expect(nonSystemKeys.length).toBeLessThanOrEqual(8);
  });

  it('excludes tags from content_hash so tag backfill does not invalidate rule_verifications or trigger re-embeds unnecessarily', () => {
    const itemA = makeBaseItem({ tags: ['open-source'] });
    const itemB = makeBaseItem({ tags: ['open-source', 'video-games', 'anime'] });
    expect(computeItemContentHash(itemA)).toBe(computeItemContentHash(itemB));
  });
});
