import { describe, expect, it } from 'vitest';
import { toPgHalfvecLiteral } from '@paintel/shared';
import { createMigratedPglitePool } from './helpers/pglite-db.js';
import { BookmarksRepository } from '../src/db/repositories/bookmarks-repo.js';
import { FeedsRepository } from '../src/db/repositories/feeds-repo.js';
import { InteractionsRepository } from '../src/db/repositories/interactions-repo.js';
import { ItemsRepository } from '../src/db/repositories/items-repo.js';
import { LogsRepository } from '../src/db/repositories/logs-repo.js';
import { SettingsRepository } from '../src/db/repositories/settings-repo.js';
import { SourcesRepository } from '../src/db/repositories/sources-repo.js';
import { TagsRepository } from '../src/db/repositories/tags-repo.js';
import {
  compileCalendarEventsSql,
  compileFeedFilterCountsSql,
  compileFeedStreamSql,
  compileFilterFunnelSql,
} from '../src/services/feed-sql.js';

function basisVec(index: number): number[] {
  const v = new Array(1024).fill(0);
  v[index] = 1.0;
  return v;
}

describe('Typed Repositories & Feed SQL Compiler on real WASM PostgreSQL + pgvector + PostGIS', () => {
  it('executes SourcesRepository due-polling backoff math, SettingsRepository, and LogsRepository on real Postgres', async () => {
    const pool = await createMigratedPglitePool();
    try {
      const settingsRepo = new SettingsRepository(pool);
      const sourcesRepo = new SourcesRepository(pool);
      const logsRepo = new LogsRepository(pool);

      expect(await settingsRepo.getDefaultPollIntervalMins()).toBe(180);
      await settingsRepo.setDefaultPollIntervalMins(15);
      expect(await settingsRepo.getDefaultPollIntervalMins()).toBe(15);

      const src = await sourcesRepo.upsertSource({
        name: 'Downtown Venue Calendar',
        url: 'https://venue.example.org/events',
        sourceType: 'scrape',
        minifluxFeedId: null,
        autoTags: ['live-music'],
        timezoneHint: 'America/Los_Angeles',
        regionHint: 'Seattle, WA',
        defaultCoordsWkt: 'POINT(-122.3321 47.6062)',
        pollIntervalMins: null,
      });
      expect(src.poll_interval_mins).toBeNull();
      expect(src.default_lat).toBeCloseTo(47.6062, 4);
      expect(src.default_lng).toBeCloseTo(-122.3321, 4);

      // Never polled -> due immediately
      const dueInitial = await sourcesRepo.listDueScrapeAndIcalSources({
        forceAll: false,
        batchLimit: 5,
        globalDefaultMins: 15,
      });
      expect(dueInitial.map((s) => s.id)).toContain(src.id);

      // Record success -> sets last_polled_at = NOW(), no longer due within 15m unless forceAll
      await sourcesRepo.recordPollSuccess(src.id);
      const dueAfterSuccess = await sourcesRepo.listDueScrapeAndIcalSources({
        forceAll: false,
        batchLimit: 5,
        globalDefaultMins: 15,
      });
      expect(dueAfterSuccess.map((s) => s.id)).not.toContain(src.id);

      const forced = await sourcesRepo.listDueScrapeAndIcalSources({
        forceAll: true,
        batchLimit: 5,
        globalDefaultMins: 15,
      });
      expect(forced.map((s) => s.id)).toContain(src.id);

      // LogsRepository writes and queries joined source metadata
      await logsRepo.insertLog({
        stage: 'scrape',
        level: 'info',
        source_id: src.id,
        items_in: 4,
        items_out: 3,
        duration_ms: 120,
        message: 'Scraped venue hub',
      });
      const stageLogs = await logsRepo.listLogs({ stage: 'scrape', limit: 10 });
      expect(stageLogs).toHaveLength(1);
      expect(stageLogs[0].source_url).toBe('https://venue.example.org/events');
    } finally {
      await pool.end();
    }
  }, 45_000);

  it('executes ItemsRepository (3-state seen_urls, BIT(64) dHash, PostGIS cross-source event merge), FeedsRepository, feed-sql, and Canopy InteractionsRepository end-to-end', async () => {
    const pool = await createMigratedPglitePool();
    try {
      const sourcesRepo = new SourcesRepository(pool);
      const itemsRepo = new ItemsRepository(pool);
      const feedsRepo = new FeedsRepository(pool);
      const interactionsRepo = new InteractionsRepository(pool);
      const bookmarksRepo = new BookmarksRepository(pool);
      const tagsRepo = new TagsRepository(pool);

      const src = await sourcesRepo.upsertSource({
        name: 'City Events',
        url: 'https://events.example.org',
        sourceType: 'scrape',
        minifluxFeedId: null,
        autoTags: ['live-music'],
        timezoneHint: 'America/Los_Angeles',
        regionHint: null,
        defaultCoordsWkt: null,
        pollIntervalMins: 60,
      });

      const vecMusic = basisVec(0);
      const vecMeme = basisVec(1);
      const nowIso = new Date().toISOString();
      const eventStartIso = new Date(Date.now() + 2 * 86_400_000).toISOString();
      const eventEndIso = new Date(Date.now() + 2 * 86_400_000 + 7_200_000).toISOString();
      const expiresIso = new Date(Date.now() + 14 * 86_400_000).toISOString();

      // 1. Insert geotagged event + meme with BIT(64) dHash
      const eventId = await itemsRepo.upsertItem({
        sourceId: src.id,
        url: 'https://events.example.org/synth-night',
        urlHash: 'hash-synth-1',
        entityType: 'event',
        title: 'Modular Synth Night',
        summary: 'Live analog synthesizer showcase downtown',
        imageUrl: null,
        imageDhashBits: null,
        publishedAt: nowIso,
        startsAt: eventStartIso,
        endsAt: eventEndIso,
        isAllDay: false,
        timezone: 'America/Los_Angeles',
        rrule: null,
        rruleUntil: null,
        expiresAt: expiresIso,
        locationName: 'Substation',
        locationAddress: '645 NW 45th St',
        coordsWkt: 'POINT(-122.3644 47.6614)',
        isRemote: false,
        price: 15,
        isFree: false,
        tags: ['live-music', 'tech'],
        attributes: { genre: 'electronic' },
        rawText: 'Modular Synth Night analog hardware',
        isLeafEnriched: true,
        contentHash: 'ch-synth-1',
        embeddingLiteral: toPgHalfvecLiteral(vecMusic),
      });
      await itemsRepo.upsertSeenUrl({
        urlHash: 'hash-synth-1',
        url: 'https://events.example.org/synth-night',
        canonicalItemId: eventId,
        rssFingerprint: 'fp-1',
      });

      const dhashA = '10101010'.repeat(8);
      const dhashNear = '10101011' + '10101010'.repeat(7); // Hamming distance = 1 <= 4
      const memeId = await itemsRepo.upsertItem({
        sourceId: src.id,
        url: 'https://events.example.org/meme-1',
        urlHash: 'hash-meme-1',
        entityType: 'media',
        title: 'Patch Cable Spaghetti',
        summary: null,
        imageUrl: 'https://cdn.example.org/meme.jpg',
        imageDhashBits: dhashA,
        publishedAt: nowIso,
        startsAt: null,
        endsAt: null,
        isAllDay: false,
        timezone: 'UTC',
        rrule: null,
        rruleUntil: null,
        expiresAt: expiresIso,
        locationName: null,
        locationAddress: null,
        coordsWkt: null,
        isRemote: true,
        price: null,
        isFree: false,
        tags: ['humor', 'tech'],
        attributes: { vibe: 'modular synth cables' },
        rawText: null,
        isLeafEnriched: true,
        contentHash: 'ch-meme-1',
        embeddingLiteral: toPgHalfvecLiteral(vecMeme),
      });

      // Verify BIT(64) <~> Hamming dedup lookup
      const dupMedia = await itemsRepo.findDuplicateMediaByDhash(dhashNear);
      expect(dupMedia?.id).toBe(memeId);
      expect(dupMedia?.dist).toBe(1);

      // Verify PostGIS ST_DWithin cross-source duplicate event lookup (within 250m & +-1h)
      const crossDup = await itemsRepo.findCrossSourceEventDuplicate({
        excludeUrlHash: 'hash-other-source-url',
        startsAt: eventStartIso,
        isApproxLocation: false,
        coordsWkt: 'POINT(-122.3645 47.6615)',
        embeddingLiteral: toPgHalfvecLiteral(vecMusic),
      });
      expect(crossDup?.id).toBe(eventId);

      // 2. Create standing-query Feed with PostGIS center_coords & seed_embedding
      const createdFeed = await feedsRepo.createFeed({
        slug: 'synth-radar',
        name: 'Synth Radar',
        allowedTypes: ['event', 'media'],
        requireAllTags: [],
        requireAnyTags: ['tech'],
        excludeTags: ['nsfw'],
        requireAnyKeywords: [],
        requireAllKeywords: [],
        excludeKeywords: ['cancelled'],
        centerName: 'Ballard',
        centerWkt: 'POINT(-122.3750 47.6680)',
        radiusMiles: 10,
        includeRemote: true,
        maxPrice: 50,
        allowUnpriced: true,
        onlyFree: false,
        maxAgeDays: 30,
        seedTopics: ['modular synthesizers'],
        seedEmbeddingLiteral: toPgHalfvecLiteral(vecMusic),
        customRules: [],
        autoScout: false,
        pushNotify: false,
        pushMinProb: 0.7,
        isActive: true,
      });
      expect(createdFeed.slug).toBe('synth-radar');

      const loaded = await feedsRepo.loadFeedWithPrototypesBySlug('synth-radar');
      expect(loaded).not.toBeNull();

      // 3. Execute real compileFeedStreamSql & compileFeedFilterCountsSql against PostGIS + pgvector
      const counts0Sql = compileFeedFilterCountsSql({
        feed: loaded!.feed,
        asOfTs: nowIso,
      });
      const counts0 = (await pool.query(counts0Sql.sql, counts0Sql.values)).rows[0];
      expect(Number(counts0.unseen_count)).toBe(2);
      expect(Number(counts0.liked_count)).toBe(0);
      expect(Number(counts0.all_count)).toBe(2);

      const streamSql = compileFeedStreamSql({
        feed: loaded!.feed,
        positivePrototypes: loaded!.posProtos,
        negativePrototypes: loaded!.negProtos,
        asOfTs: nowIso,
        refreshSeed: 42,
        limit: 10,
        offset: 0,
        filter: 'unseen',
      });
      const streamRows = (await pool.query(streamSql.sql, streamSql.values)).rows;
      expect(streamRows).toHaveLength(2);
      expect(Number(streamRows[0].id)).toBe(eventId); // closer to vecMusic seed_embedding!

      // 4. Execute Canopy vote + undo replay + dismiss-batch transactions
      const vote1 = await interactionsRepo.applyReactionTransaction({
        feedId: loaded!.feed.id,
        feedSlug: 'synth-radar',
        itemId: eventId,
        inputReaction: 'love',
      });
      expect(vote1.reaction).toBe('love');
      expect(vote1.prototypes_replayed).toBe(false);

      const loadedAfterLove = await feedsRepo.loadFeedWithPrototypesBySlug('synth-radar');
      expect(loadedAfterLove!.posProtos).toHaveLength(1);

      // Batch dismiss remaining unvoted items (should dismiss memeId, NOT overwrite eventId 'love'!)
      const dismissedIds = await interactionsRepo.dismissBatch(loaded!.feed.id, [
        eventId,
        memeId,
      ]);
      expect(dismissedIds).toEqual([memeId]);

      const countsAfterTriage = (
        await pool.query(counts0Sql.sql, counts0Sql.values)
      ).rows[0];
      expect(Number(countsAfterTriage.unseen_count)).toBe(0);
      expect(Number(countsAfterTriage.liked_count)).toBe(1);
      expect(Number(countsAfterTriage.all_count)).toBe(1);

      // Undo vote on eventId -> triggers chronological Canopy replay -> 0 prototypes
      const undoRes = await interactionsRepo.applyReactionTransaction({
        feedId: loaded!.feed.id,
        feedSlug: 'synth-radar',
        itemId: eventId,
        inputReaction: 'clear',
      });
      expect(undoRes.reaction).toBeNull();
      expect(undoRes.prototypes_replayed).toBe(true);
      const loadedAfterClear = await feedsRepo.loadFeedWithPrototypesBySlug('synth-radar');
      expect(loadedAfterClear!.posProtos).toHaveLength(0);

      // 5. Execute Calendar & Filter Funnel SQL + Bookmarks + Tag deletion array_remove cleanup
      await bookmarksRepo.upsertBookmark(eventId, 'Weekend', 'Bring patch cables');
      const savedBookmarks = await bookmarksRepo.listBookmarks('Weekend');
      expect(savedBookmarks).toHaveLength(1);
      expect(savedBookmarks[0].note).toBe('Bring patch cables');

      const calSql = compileCalendarEventsSql({
        feed: loaded!.feed,
        asOfTs: nowIso,
        viewStart: new Date(Date.now() - 86_400_000).toISOString(),
        viewEnd: new Date(Date.now() + 10 * 86_400_000).toISOString(),
      });
      const calRows = (await pool.query(calSql.sql, calSql.values)).rows;
      expect(calRows).toHaveLength(1);
      expect(Number(calRows[0].id)).toBe(eventId);

      const funnelSql = compileFilterFunnelSql({ feed: loaded!.feed, asOfTs: nowIso });
      const funnelRow = (await pool.query(funnelSql.sql, funnelSql.values)).rows[0];
      expect(Number(funnelRow.after_custom_rules)).toBe(1); // eventId active, memeId dismissed

      // Delete tag 'tech' -> removes 'tech' from feeds, sources, and items arrays
      const tagDeleted = await tagsRepo.deleteTagAndCleanReferences('tech');
      expect(tagDeleted).toBe(true);
      const updatedItem = await itemsRepo.getEventForIcs(eventId);
      expect(updatedItem).not.toBeNull();
      const itemTagsCheck = await pool.query<{ tags: string[] }>(
        `SELECT tags FROM items WHERE id = $1::bigint`,
        [eventId]
      );
      expect(itemTagsCheck.rows[0].tags).toEqual(['live-music']);
    } finally {
      await pool.end();
    }
  }, 45_000);
});
