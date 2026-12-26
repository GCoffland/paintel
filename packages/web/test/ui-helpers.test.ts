import { describe, it, expect } from 'vitest';
import {
  partitionDisplayAttributes,
  computePriceDropDisplay,
  bucketOccurrencesByDateKey,
  shouldRenderItemSummary,
  safeTrim,
  parseOptionalNumber,
  buildUpsertFeedPayload,
  filterAvailableTags,
  filterAvailableSources,
  ENTITY_TYPE_METADATA,
  countActiveAdvancedFilters,
  probabilityToPercent,
  percentToProbability,
  formatPollIntervalShort,
  isLikedReaction,
  shouldRemoveCardFromFilterOnReaction,
  formatPauseUntilLabel,
  normalizeSourceUrlInput,
  buildPatchSourcePayload,
} from '../src/lib/ui-helpers.js';

describe('paintel-web Card & Calendar Pure UI Helpers', () => {
  it('partitions user-visible scalar attributes into visible (first 3) and overflow (+N more), hiding internal system keys', () => {
    const res = partitionDisplayAttributes(
      {
        exdates: ['2026-06-10T00:00:00Z'],
        alternate_urls: ['https://x.com/1'],
        previous_price: 500,
        approx_location: true,
        category: 'hardware',
        condition: 'like new',
        seller_type: 'private',
        year: 2024,
        make: 'Lenovo',
      },
      3
    );

    expect(res.visible).toEqual([
      { key: 'category', label: 'category', value: 'hardware' },
      { key: 'condition', label: 'condition', value: 'like new' },
      { key: 'seller_type', label: 'seller type', value: 'private' },
    ]);
    expect(res.overflow).toEqual([
      { key: 'year', label: 'year', value: '2024' },
      { key: 'make', label: 'make', value: 'Lenovo' },
    ]);
  });

  it('computes previous_price strikethrough and percentage drop when previous_price > price', () => {
    expect(computePriceDropDisplay(425, false, { previous_price: 500 })).toEqual({
      currentText: '$425',
      previousText: '$500',
      dropPercent: 15,
    });
    expect(computePriceDropDisplay(0, true, {})).toEqual({
      currentText: 'Free',
      previousText: null,
      dropPercent: null,
    });
    expect(computePriceDropDisplay(null, false, {})).toEqual({
      currentText: null,
      previousText: null,
      dropPercent: null,
    });
  });

  it('enforces zero summary rendering on media cards', () => {
    expect(shouldRenderItemSummary('media', 'Some accidental text')).toBe(false);
    expect(shouldRenderItemSummary('article', 'Real summary')).toBe(true);
    expect(shouldRenderItemSummary('article', null)).toBe(false);
  });

  it('buckets server-expanded occurrences by YYYY-MM-DD local date key without duplicating RRULE logic', () => {
    const map = bucketOccurrencesByDateKey([
      {
        item_id: 1,
        title: 'Tuesday Synth',
        summary: null,
        url: 'https://a.example',
        image_url: null,
        occurrence_start: '2026-07-08T02:00:00.000Z', // 2026-07-07 19:00 PDT in America/Los_Angeles
        occurrence_end: '2026-07-08T05:00:00.000Z',
        is_all_day: false,
        is_recurring: true,
        timezone: 'America/Los_Angeles',
        location_name: 'Metro Hall',
        is_remote: false,
        price: null,
        is_free: true,
        tags: [],
        reaction: null,
        is_bookmarked: false,
      },
    ]);
    expect(map.get('2026-07-07')).toHaveLength(1);
  });

  it('safely trims and parses non-string runtime values (number, null, undefined, objects, arrays, Promises) without throwing .trim is not a function', () => {
    expect(safeTrim('  hello  ')).toBe('hello');
    expect(safeTrim(200)).toBe('200');
    expect(safeTrim(0)).toBe('0');
    expect(safeTrim(null)).toBe('');
    expect(safeTrim(undefined)).toBe('');
    expect(safeTrim(['a', 'b'])).toBe('');
    expect(safeTrim({ foo: 'bar' })).toBe('');
    expect(safeTrim(Promise.resolve('nope'))).toBe('');

    expect(parseOptionalNumber(200)).toBe(200);
    expect(parseOptionalNumber(0)).toBe(0);
    expect(parseOptionalNumber(' 21.5 ')).toBe(21.5);
    expect(parseOptionalNumber('')).toBeNull();
    expect(parseOptionalNumber('   ')).toBeNull();
    expect(parseOptionalNumber(null)).toBeNull();
    expect(parseOptionalNumber(undefined)).toBeNull();
    expect(parseOptionalNumber(Number.NaN)).toBeNull();
  });

  it('builds Create Standing-Query Feed payload cleanly with numeric Svelte <input type="number"> bindings and defaults radius_miles to 20 when Center City is provided', () => {
    // Exact reproduction of reported Create Feed failure:
    // Name="Local Events", Seed topics filled, Exclude Tags=[nsfw, online-only, politics, women-only],
    // Center City="Edmonds, Washington, USA", Radius left blank (null / ''), Max Price=200 (number!), Max Age=21 (number!)
    const payload = buildUpsertFeedPayload({
      name: '  Local Events  ',
      slug: null,
      allowedTypes: ['event', 'place'],
      seedTopicsText: 'live music, makerspace, board games',
      requireAllTags: [],
      requireAnyTags: [],
      excludeTags: ['nsfw', 'online-only', 'politics', 'women-only'],
      requireAnyKwText: '',
      requireAllKwText: null,
      excludeKwText: undefined,
      centerName: 'Edmonds, Washington, USA',
      centerLat: null,
      centerLng: undefined,
      radiusMiles: null, // Svelte clears <input type="number"> to null or leaves ''
      includeRemote: true,
      onlyFree: false,
      maxPrice: 200, // Svelte <input type="number"> binds runtime number 200!
      allowUnpriced: true,
      maxAgeDays: 21, // Svelte <input type="number"> binds runtime number 21!
      customRules: [
        { prompt: '  Family welcoming  ', mode: 'strict' },
        { prompt: null as unknown as string, mode: 'permissive' },
      ],
      autoScout: true,
      pushNotify: false,
      pushMinProb: 0.7,
    });

    expect(payload.slug).toBeUndefined();
    expect(payload.name).toBe('Local Events');
    expect(payload.allowed_types).toEqual(['event', 'place']);
    expect(payload.seed_topics).toEqual(['live music', 'makerspace', 'board games']);
    expect(payload.exclude_tags).toEqual(['nsfw', 'online-only', 'politics', 'women-only']);
    expect(payload.center_name).toBe('Edmonds, Washington, USA');
    expect(payload.radius_miles).toBe(20); // defaulted because center_name is non-empty!
    expect(payload.max_price).toBe(200);
    expect(payload.max_age_days).toBe(21);
    expect(payload.custom_rules).toEqual([{ prompt: 'Family welcoming', mode: 'strict' }]);

    // When Center City is blank and Radius is blank, radius_miles remains null
    const noCenterPayload = buildUpsertFeedPayload({
      name: 'Global Articles',
      slug: '',
      allowedTypes: [],
      seedTopicsText: '',
      requireAllTags: [],
      requireAnyTags: [],
      excludeTags: ['nsfw'],
      requireAnyKwText: '',
      requireAllKwText: '',
      excludeKwText: '',
      centerName: '   ',
      centerLat: '',
      centerLng: '',
      radiusMiles: '',
      includeRemote: true,
      onlyFree: false,
      maxPrice: '',
      allowUnpriced: true,
      maxAgeDays: '',
      customRules: [],
      autoScout: true,
      pushNotify: false,
      pushMinProb: '0.75',
    });
    expect(noCenterPayload.center_name).toBeNull();
    expect(noCenterPayload.radius_miles).toBeNull();
    expect(noCenterPayload.max_price).toBeNull();
    expect(noCenterPayload.max_age_days).toBeNull();
    expect(noCenterPayload.allowed_types).toHaveLength(7);
  });

  it('filters unselected tags for TagMultiSelect by #slug, name, and definition', () => {
    const sampleTags = [
      { slug: 'nsfw', name: 'NSFW / Adult', definition: 'Explicit adult content', created_at: '' },
      { slug: 'online-only', name: 'Online Only', definition: 'Virtual stream or webinar', created_at: '' },
      { slug: 'board-games', name: 'Board Games', definition: 'Tabletop RPGs and card nights', created_at: '' },
      { slug: 'live-music', name: 'Live Music', definition: 'Concerts, gigs, and DJ sets', created_at: '' },
    ];

    // Excludes already-selected slugs
    const unselected = filterAvailableTags(sampleTags, ['nsfw', 'online-only'], '');
    expect(unselected.map((t) => t.slug)).toEqual(['board-games', 'live-music']);

    // Supports leading '#' in search query and matches slug/name case-insensitively
    expect(filterAvailableTags(sampleTags, ['nsfw'], '#ONLINE').map((t) => t.slug)).toEqual([
      'online-only',
    ]);
    expect(filterAvailableTags(sampleTags, [], 'tabletop').map((t) => t.slug)).toEqual([
      'board-games',
    ]);
  });

  it('provides plain-English hover descriptions for all 7 post types', () => {
    expect(Object.keys(ENTITY_TYPE_METADATA)).toEqual([
      'event',
      'personal',
      'listing',
      'media',
      'discussion',
      'article',
      'place',
    ]);
    expect(ENTITY_TYPE_METADATA.listing.description.toLowerCase()).toContain('sale');
    expect(ENTITY_TYPE_METADATA.personal.description.toLowerCase()).toContain('friends');
    expect(ENTITY_TYPE_METADATA.media.description.toLowerCase()).toContain('memes');
  });

  it('counts non-default active settings in Advanced Filters & Rules accurately for badge and auto-expand', () => {
    // Brand-new feed defaults -> 0 active advanced filters
    const defaults = countActiveAdvancedFilters({
      isCreateMode: true,
      slug: '',
      requireAnyTags: [],
      requireAllTags: [],
      requireAnyKwText: '',
      requireAllKwText: '',
      excludeKwText: '',
      maxPrice: '',
      onlyFree: false,
      allowUnpriced: true,
      maxAgeDays: 21,
      autoScout: true,
      pushNotify: false,
      customRules: [],
    });
    expect(defaults.count).toBe(0);
    expect(defaults.summaries).toEqual([]);

    // Edited feed with Max Price=200, Block Words="crypto", Push Alerts=true, and 1 Custom AI Rule -> 4 active
    const customized = countActiveAdvancedFilters({
      isCreateMode: false,
      slug: 'local-events', // existing feed slug is NOT counted as custom in edit mode
      requireAnyTags: [],
      requireAllTags: [],
      requireAnyKwText: '',
      requireAllKwText: '',
      excludeKwText: 'crypto, webinar',
      maxPrice: 200,
      onlyFree: false,
      allowUnpriced: true,
      maxAgeDays: 21,
      autoScout: true,
      pushNotify: true,
      customRules: [
        { prompt: 'Beginner friendly', mode: 'strict' },
        { prompt: '   ', mode: 'permissive' }, // blank draft rule ignored
      ],
    });
    expect(customized.count).toBe(4);
    expect(customized.summaries).toEqual([
      'Block words',
      'Max $200',
      'Push alerts',
      '1 AI rule',
    ]);
  });

  it('converts push notification probability (0..1) to user-friendly match percentage (5..99%) and back', () => {
    expect(probabilityToPercent(0.7)).toBe(70);
    expect(probabilityToPercent(0.85)).toBe(85);
    expect(probabilityToPercent(null)).toBe(70);
    expect(percentToProbability(70)).toBe(0.7);
    expect(percentToProbability('85')).toBe(0.85);
    expect(percentToProbability(150)).toBe(0.99);
    expect(percentToProbability(1)).toBe(0.05);
    expect(percentToProbability('')).toBe(0.7);
  });

  it('rejects (0, 0) Null Island and empty coordinate strings as null in buildUpsertFeedPayload', () => {
    const zeroPayload = buildUpsertFeedPayload({
      name: 'Local Events',
      centerName: 'Edmonds, Washington, USA',
      centerLat: 0,
      centerLng: 0,
    });
    expect(zeroPayload.center_name).toBe('Edmonds, Washington, USA');
    expect(zeroPayload.center_lat).toBeNull();
    expect(zeroPayload.center_lng).toBeNull();
    expect(zeroPayload.radius_miles).toBe(20);

    const strZeroPayload = buildUpsertFeedPayload({
      name: 'Local Events',
      centerName: 'Edmonds, Washington, USA',
      centerLat: '0',
      centerLng: '0',
    });
    expect(strZeroPayload.center_lat).toBeNull();
    expect(strZeroPayload.center_lng).toBeNull();

    const partialPayload = buildUpsertFeedPayload({
      name: 'Local Events',
      centerName: 'Edmonds, Washington, USA',
      centerLat: 47.8107,
      centerLng: '',
    });
    expect(partialPayload.center_lat).toBeNull();
    expect(partialPayload.center_lng).toBeNull();
  });

  it('formats global vs custom source poll intervals, liked reactions, Inbox filter card removal, and Ollama pause countdown labels', () => {
    expect(formatPollIntervalShort(null, 180)).toBe('Global (3h)');
    expect(formatPollIntervalShort(null, 15)).toBe('Global (15m)');
    expect(formatPollIntervalShort(1, 180)).toBe('1m');
    expect(formatPollIntervalShort(60, 180)).toBe('1h');
    expect(formatPollIntervalShort(180, 180)).toBe('3h');
    expect(formatPollIntervalShort(1440, 180)).toBe('24h');
    expect(formatPollIntervalShort(45, 180)).toBe('45m');

    expect(isLikedReaction('love')).toBe(true);
    expect(isLikedReaction('like')).toBe(true);
    expect(isLikedReaction('nudge')).toBe(true);
    expect(isLikedReaction('dislike')).toBe(false);
    expect(isLikedReaction(null)).toBe(false);

    // In 'unseen', any vote (like, dislike, veto) or standalone dismiss removes the card
    expect(shouldRemoveCardFromFilterOnReaction('unseen', 'like', false)).toBe(true);
    expect(shouldRemoveCardFromFilterOnReaction('unseen', 'dislike', false)).toBe(true);
    expect(shouldRemoveCardFromFilterOnReaction('unseen', null, true)).toBe(true);
    expect(shouldRemoveCardFromFilterOnReaction('unseen', null, false)).toBe(false);

    // In 'liked', clearing or disliking removes the card, while switching like->love keeps it
    expect(shouldRemoveCardFromFilterOnReaction('liked', 'love', false)).toBe(false);
    expect(shouldRemoveCardFromFilterOnReaction('liked', null, false)).toBe(true);
    expect(shouldRemoveCardFromFilterOnReaction('liked', 'dislike', false)).toBe(true);

    // In 'all', liking keeps the card visible, while dismissing or disliking removes it
    expect(shouldRemoveCardFromFilterOnReaction('all', 'like', false)).toBe(false);
    expect(shouldRemoveCardFromFilterOnReaction('all', null, true)).toBe(true);
    expect(shouldRemoveCardFromFilterOnReaction('all', 'dislike', false)).toBe(true);
    expect(shouldRemoveCardFromFilterOnReaction('all', 'veto', false)).toBe(true);

    const baseNow = Date.parse('2026-12-25T10:00:00.000Z');
    expect(formatPauseUntilLabel(null, baseNow)).toBe('Until manually resumed');
    expect(formatPauseUntilLabel('2026-12-25T10:30:00.000Z', baseNow)).toContain('30m');
  });

  it('includes deduplicated include_source_ids/exclude_source_ids in feed payloads, counts active source filters, and filters available sources cleanly', () => {
    const payload = buildUpsertFeedPayload({
      name: 'Curated Tech',
      includeSourceIds: [12, 4, 12],
      excludeSourceIds: [9],
    });
    expect(payload.include_source_ids).toEqual([12, 4]);
    expect(payload.exclude_source_ids).toEqual([9]);

    const adv = countActiveAdvancedFilters({
      includeSourceIds: [12, 4],
      excludeSourceIds: [9],
      maxAgeDays: 21,
      allowUnpriced: true,
      autoScout: true,
    });
    expect(adv.count).toBe(2);
    expect(adv.summaries).toContain('Only 2 sources');
    expect(adv.summaries).toContain('Hide 1 source');

    const sampleSources = [
      { id: 1, name: 'Systems Blog', url: 'https://sys.example.org/rss.xml', status: 'active' as const },
      { id: 2, name: 'Local Venue', url: 'https://venue.example.org/events', status: 'active' as const },
      { id: 3, name: 'Spam Site', url: 'https://spam.example.org', status: 'rejected' as const },
    ];
    expect(filterAvailableSources(sampleSources, [1], '').map((s) => s.id)).toEqual([2]);
    expect(filterAvailableSources(sampleSources, [], 'sys').map((s) => s.id)).toEqual([1]);
  });

  it('normalizes Email / IMAP Label inputs to imap://<label> and builds safe PATCH /api/sources/:id payloads across rss, imap, scrape, and ical rows', () => {
    expect(normalizeSourceUrlInput('paintel-nsfw', 'imap')).toBe('imap://paintel-nsfw');
    expect(normalizeSourceUrlInput('  imap://Notifications/FetLife/ ', 'imap')).toBe(
      'imap://Notifications/FetLife'
    );
    expect(normalizeSourceUrlInput('https://blog.example.org/rss', 'rss')).toBe(
      'https://blog.example.org/rss'
    );

    // Edit IMAP source: name, mailbox label, #nsfw auto_tags, region_hint, custom numeric poll_interval_mins
    const imapPatch = buildPatchSourcePayload({
      sourceType: 'imap',
      name: '  FetLife & F5Bot Alerts  ',
      imapMailbox: 'paintel-nsfw',
      autoTags: ['nsfw', 'community', 'nsfw'],
      regionHint: '  Seattle, WA  ',
      intervalSelect: 'custom',
      intervalCustom: 15, // number from Svelte <input type="number">!
    });
    expect(imapPatch).toEqual({
      name: 'FetLife & F5Bot Alerts',
      url: 'imap://paintel-nsfw',
      auto_tags: ['nsfw', 'community'],
      region_hint: 'Seattle, WA',
      poll_interval_mins: 15,
    });

    // Edit RSS source: supports poll_interval_mins preset or Follow Global Default (null) + clearing region_hint -> null
    const rssPatch = buildPatchSourcePayload({
      sourceType: 'rss',
      name: 'Tech Feed',
      autoTags: ['tech'],
      regionHint: '   ',
      intervalSelect: 'global',
      intervalCustom: null,
      extractionMode: 'fast_rss',
      defaultEntityType: 'discussion',
    });
    expect(rssPatch).toEqual({
      name: 'Tech Feed',
      auto_tags: ['tech'],
      region_hint: null,
      poll_interval_mins: null,
      extraction_mode: 'fast_rss',
      default_entity_type: 'discussion',
    });

    expect(() =>
      buildPatchSourcePayload({
        sourceType: 'scrape',
        name: 'Bad Custom Mins',
        autoTags: [],
        regionHint: '',
        intervalSelect: 'custom',
        intervalCustom: 0,
      })
    ).toThrow(/polling/i);
  });
});
