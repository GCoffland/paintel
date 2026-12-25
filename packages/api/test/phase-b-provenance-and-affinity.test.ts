import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { computeClampedSourceAffinityZ } from '@paintel/shared';
import { buildApiApp } from '../src/app.js';
import { loadApiConfig } from '../src/config.js';
import { runMigrations } from '../src/db/migrations.js';
import { createPgliteTestPool, type PgliteTestPool } from './helpers/pglite-db.js';

describe('Phase B3 & B4: Multi-Source Provenance (item_sources), Per-Feed Source Filters & Clamped Laplace z_source Affinity', () => {
  let testDb: PgliteTestPool;

  beforeAll(async () => {
    testDb = await createPgliteTestPool();
    await runMigrations(testDb);
  }, 60_000);

  afterAll(async () => {
    await testDb?.end();
  });

  it('computes clamped Laplace-smoothed source affinity log-odds safely without -Infinity collapse', () => {
    // Unvoted source -> 0.35 * ln(2 / 2) = 0
    expect(computeClampedSourceAffinityZ(0, 0)).toBeCloseTo(0, 6);

    // 1 single early dislike -> 0.35 * ln(2 / 3) ≈ -0.1419 (gentle nudge, NOT -Infinity!)
    const oneDislike = computeClampedSourceAffinityZ(0, 1.0);
    expect(oneDislike).toBeGreaterThan(-0.2);
    expect(oneDislike).toBeLessThan(0);

    // Heavy loves clamp cleanly at +0.75
    expect(computeClampedSourceAffinityZ(500, 0)).toBeCloseTo(0.75, 6);

    // Heavy vetoes clamp cleanly at -1.25
    expect(computeClampedSourceAffinityZ(0, 500)).toBeCloseTo(-1.25, 6);
  });

  it('tracks multi-source provenance in item_sources, filters feeds by include_source_ids/exclude_source_ids, and ranks new posts with z_source affinity on real PGlite', async () => {
    const config = loadApiConfig({
      PAINTEL_API_KEY: 'phase-b-secret',
    });
    const app = await buildApiApp({ config, pool: testDb });
    const auth = { authorization: 'Bearer phase-b-secret' };

    try {
      // 1. Create 3 sources via REST API (verifying extraction_mode + default_entity_type roundtrip)
      const s1Res = await app.inject({
        method: 'POST',
        url: '/api/sources',
        headers: auth,
        payload: {
          name: 'High Signal Systems Blog',
          url: 'https://signal.example.org/rss.xml',
          source_type: 'rss',
          extraction_mode: 'fast_rss',
          default_entity_type: 'article',
        },
      });
      expect(s1Res.statusCode).toBe(201);
      const srcGood = s1Res.json();
      expect(srcGood.extraction_mode).toBe('fast_rss');
      expect(srcGood.default_entity_type).toBe('article');

      const s2Res = await app.inject({
        method: 'POST',
        url: '/api/sources',
        headers: auth,
        payload: {
          name: 'Clickbait Aggregator',
          url: 'https://clickbait.example.org/rss.xml',
          source_type: 'rss',
          extraction_mode: 'llm_extract',
        },
      });
      expect(s2Res.statusCode).toBe(201);
      const srcBad = s2Res.json();

      // Patch srcBad extraction_mode -> fast_rss & default_entity_type -> discussion
      const patchRes = await app.inject({
        method: 'PATCH',
        url: `/api/sources/${srcBad.id}`,
        headers: auth,
        payload: {
          extraction_mode: 'fast_rss',
          default_entity_type: 'discussion',
        },
      });
      expect(patchRes.statusCode).toBe(200);
      expect(patchRes.json().extraction_mode).toBe('fast_rss');
      expect(patchRes.json().default_entity_type).toBe('discussion');

      const s3Res = await app.inject({
        method: 'POST',
        url: '/api/sources',
        headers: auth,
        payload: {
          name: 'Secondary Tech Mirror',
          url: 'https://mirror.example.org/rss.xml',
          source_type: 'rss',
          extraction_mode: 'fast_rss',
        },
      });
      expect(s3Res.statusCode).toBe(201);
      const srcMirror = s3Res.json();

      const sharedVecLit = `[${Array.from({ length: 1024 }, (_, idx) => (idx === 0 ? 1 : 0)).join(',')}]`;
      const nowIso = new Date().toISOString();

      // Insert historical items for voting + fresh unvoted items with IDENTICAL semantic embeddings
      const histGood1 = await app.repos.items.upsertItem({
        sourceId: srcGood.id,
        url: 'https://signal.example.org/hist-1',
        urlHash: 'b3_hist_good_1',
        entityType: 'article',
        title: 'Historical Good Post 1',
        summary: 'Solid architecture analysis.',
        imageUrl: null,
        imageDhashBits: null,
        publishedAt: nowIso,
        startsAt: null,
        endsAt: null,
        isAllDay: false,
        timezone: 'America/Los_Angeles',
        rrule: null,
        rruleUntil: null,
        expiresAt: null,
        locationName: null,
        locationAddress: null,
        coordsWkt: null,
        isRemote: true,
        price: null,
        isFree: false,
        tags: ['technology'],
        attributes: {},
        rawText: 'Solid architecture analysis.',
        isLeafEnriched: true,
        contentHash: 'ch_hist_good_1',
        embeddingLiteral: sharedVecLit,
      });

      const histBad1 = await app.repos.items.upsertItem({
        sourceId: srcBad.id,
        url: 'https://clickbait.example.org/hist-1',
        urlHash: 'b3_hist_bad_1',
        entityType: 'article',
        title: 'Historical Clickbait Post 1',
        summary: 'You will not believe item #7.',
        imageUrl: null,
        imageDhashBits: null,
        publishedAt: nowIso,
        startsAt: null,
        endsAt: null,
        isAllDay: false,
        timezone: 'America/Los_Angeles',
        rrule: null,
        rruleUntil: null,
        expiresAt: null,
        locationName: null,
        locationAddress: null,
        coordsWkt: null,
        isRemote: true,
        price: null,
        isFree: false,
        tags: ['technology'],
        attributes: {},
        rawText: 'Clickbait body.',
        isLeafEnriched: true,
        contentHash: 'ch_hist_bad_1',
        embeddingLiteral: sharedVecLit,
      });

      // Fresh item linked by BOTH srcGood and srcMirror (multi-source provenance!)
      const freshGoodId = await app.repos.items.upsertItem({
        sourceId: srcGood.id,
        url: 'https://signal.example.org/fresh-shared',
        urlHash: 'b3_fresh_good',
        entityType: 'article',
        title: 'Fresh High-Signal Post',
        summary: 'Fresh deep technical post.',
        imageUrl: null,
        imageDhashBits: null,
        publishedAt: nowIso,
        startsAt: null,
        endsAt: null,
        isAllDay: false,
        timezone: 'America/Los_Angeles',
        rrule: null,
        rruleUntil: null,
        expiresAt: null,
        locationName: null,
        locationAddress: null,
        coordsWkt: null,
        isRemote: true,
        price: null,
        isFree: false,
        tags: ['technology'],
        attributes: {},
        rawText: 'Fresh deep technical post.',
        isLeafEnriched: true,
        contentHash: 'ch_fresh_good',
        embeddingLiteral: sharedVecLit,
      });
      await app.repos.items.upsertItemSource(freshGoodId, srcMirror.id);

      const freshBadId = await app.repos.items.upsertItem({
        sourceId: srcBad.id,
        url: 'https://clickbait.example.org/fresh-2',
        urlHash: 'b3_fresh_bad',
        entityType: 'article',
        title: 'Fresh Clickbait Post',
        summary: 'Another clickbait headline.',
        imageUrl: null,
        imageDhashBits: null,
        publishedAt: nowIso,
        startsAt: null,
        endsAt: null,
        isAllDay: false,
        timezone: 'America/Los_Angeles',
        rrule: null,
        rruleUntil: null,
        expiresAt: null,
        locationName: null,
        locationAddress: null,
        coordsWkt: null,
        isRemote: true,
        price: null,
        isFree: false,
        tags: ['technology'],
        attributes: {},
        rawText: 'Another clickbait headline.',
        isLeafEnriched: true,
        contentHash: 'ch_fresh_bad',
        embeddingLiteral: sharedVecLit,
      });

      // 2. Create feed WITHOUT source filters first -> verify z_source ranking after reactions
      const createFeedRes = await app.inject({
        method: 'POST',
        url: '/api/feeds',
        headers: auth,
        payload: {
          name: 'Phase B Tech Stream',
          slug: 'phase-b-tech',
          allowed_types: ['article', 'discussion'],
        },
      });
      expect(createFeedRes.statusCode).toBe(201);
      expect(createFeedRes.json().include_source_ids).toEqual([]);
      expect(createFeedRes.json().exclude_source_ids).toEqual([]);

      // React positively to srcGood's historical post ('love' = +1.5) and negatively to srcBad's ('veto' = -2.0)
      await app.inject({
        method: 'POST',
        url: `/api/feeds/phase-b-tech/items/${histGood1}/react`,
        headers: auth,
        payload: { reaction: 'love' },
      });
      await app.inject({
        method: 'POST',
        url: `/api/feeds/phase-b-tech/items/${histBad1}/react`,
        headers: auth,
        payload: { reaction: 'veto' },
      });

      // Query unseen items with deterministic refresh_seed -> freshGoodId MUST outrank freshBadId via z_source!
      const streamRes = await app.inject({
        method: 'GET',
        url: '/api/feeds/phase-b-tech/items?filter=unseen&refresh_seed=42',
        headers: auth,
      });
      expect(streamRes.statusCode).toBe(200);
      const streamBody = streamRes.json();
      const goodCard = streamBody.items.find((x: any) => x.id === freshGoodId);
      const badCard = streamBody.items.find((x: any) => x.id === freshBadId);
      expect(goodCard).toBeDefined();
      expect(badCard).toBeDefined();
      expect(goodCard.score_breakdown.z_source).toBeGreaterThan(0.15);
      expect(badCard.score_breakdown.z_source).toBeLessThan(-0.2);
      expect(goodCard.probability).toBeGreaterThan(badCard.probability);

      // Verify multi-source provenance array on goodCard includes BOTH srcGood and srcMirror!
      expect(goodCard.sources.map((s: any) => s.id).sort()).toEqual(
        [srcGood.id, srcMirror.id].sort()
      );

      // 3. Update feed to include ONLY srcMirror (proving item_sources join matches even though items.source_id is srcGood!)
      const putMirrorOnly = await app.inject({
        method: 'PUT',
        url: '/api/feeds/phase-b-tech',
        headers: auth,
        payload: {
          name: 'Phase B Tech Stream',
          allowed_types: ['article', 'discussion'],
          include_source_ids: [srcMirror.id],
          exclude_source_ids: [srcBad.id],
        },
      });
      expect(putMirrorOnly.statusCode).toBe(200);
      expect(putMirrorOnly.json().include_source_ids).toEqual([srcMirror.id]);
      expect(putMirrorOnly.json().exclude_source_ids).toEqual([srcBad.id]);

      const filteredStream = await app.inject({
        method: 'GET',
        url: '/api/feeds/phase-b-tech/items?filter=unseen',
        headers: auth,
      });
      expect(filteredStream.statusCode).toBe(200);
      expect(filteredStream.json().items.map((x: any) => x.id)).toEqual([freshGoodId]);

      const funnelRes = await app.inject({
        method: 'GET',
        url: '/api/feeds/phase-b-tech/funnel',
        headers: auth,
      });
      expect(funnelRes.statusCode).toBe(200);
      expect(funnelRes.json().stages.after_sources).toBe(1);
    } finally {
      await app.close();
    }
  }, 30_000);
});
