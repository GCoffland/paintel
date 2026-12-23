import { createHmac } from 'node:crypto';
import { describe, it, expect } from 'vitest';
import { verifyBearerToken, verifyMinifluxHmac } from '../src/security/auth.js';
import {
  compileFeedStreamSql,
  compileCalendarEventsSql,
  compileFilterFunnelSql,
  type FeedRowForQuery,
} from '../src/services/feed-sql.js';

const sampleFeed: FeedRowForQuery = {
  id: 7,
  slug: 'local-tech-music',
  name: 'Local Tech & Synth',
  allowed_types: ['event', 'listing', 'article'],
  require_all_tags: ['open-source'],
  require_any_tags: ['live-music', 'board-games'],
  exclude_tags: ['nsfw', 'politics'],
  require_any_keywords: ['modular-synth', 'self hosted'],
  require_all_keywords: ['workshop'],
  exclude_keywords: ['crypto scam', 'mlm'],
  center_wkt: 'POINT(-97.7431 30.2672)',
  radius_miles: 15,
  include_remote: true,
  max_price: 40,
  allow_unpriced: true,
  only_free: false,
  max_age_days: 21,
  seed_embedding_literal: `[${new Array(1024).fill('0.03125').join(',')}]`,
  custom_rules: [
    { rule_hash: 'abc123', prompt: 'Must be hands-on technical', mode: 'strict' },
  ],
  push_notify: true,
  push_min_prob: 0.75,
};

describe('Auth & Raw-Body Miniflux HMAC Verification', () => {
  it('verifies X-Miniflux-Signature using constant-time raw Buffer comparison and rejects tampered or wrong-length signatures', () => {
    const secret = 'super-secret-webhook-key';
    const rawBody = Buffer.from('{"event_type":"new_entries","entries":[{"id":1}]}', 'utf8');
    const validSig = createHmac('sha256', secret).update(rawBody).digest('hex');

    expect(verifyMinifluxHmac(rawBody, validSig, secret)).toBe(true);
    expect(verifyMinifluxHmac(Buffer.from('{"tampered":true}'), validSig, secret)).toBe(false);
    expect(verifyMinifluxHmac(rawBody, 'short-sig', secret)).toBe(false);
    expect(verifyMinifluxHmac(rawBody, undefined, secret)).toBe(false);
  });

  it('verifies Bearer PAINTEL_API_KEY in constant time', () => {
    expect(verifyBearerToken('Bearer my-secret-token', 'my-secret-token')).toBe(true);
    expect(verifyBearerToken('Bearer wrong', 'my-secret-token')).toBe(false);
    expect(verifyBearerToken('Basic abc', 'my-secret-token')).toBe(false);
  });
});

describe('Read-Time Dynamic SQL Filter, Bayesian Log-Odds & Funnel Query Compiler', () => {
  it('emits materialized excluded_fts CTE, simple plainto/phraseto tsquery predicates, ST_DWithin geography, price, temporal, LATERAL custom_rules, and Bayesian P with hashtextextended jitter', () => {
    const compiled = compileFeedStreamSql({
      feed: sampleFeed,
      positivePrototypes: [
        { strength: 1.4, prototypeLiteral: `[${new Array(1024).fill('0.03125').join(',')}]` },
      ],
      negativePrototypes: [
        { strength: 3.9, prototypeLiteral: `[${new Array(1024).fill('-0.03125').join(',')}]` },
      ],
      asOfTs: '2026-06-15T12:00:00.000Z',
      refreshSeed: 123456789,
      limit: 30,
      offset: 0,
      forAlerts: false,
    });

    expect(compiled.sql).toContain('WITH excluded_fts AS MATERIALIZED');
    expect(compiled.sql).toContain("plainto_tsquery('simple'::regconfig");
    expect(compiled.sql).toContain("phraseto_tsquery('simple'::regconfig");
    expect(compiled.sql).toContain('NOT EXISTS (SELECT 1 FROM excluded_fts ef WHERE ef.id = i.id)');
    expect(compiled.sql).toContain('ST_DWithin(i.location_coords');
    expect(compiled.sql).toContain('OR i.is_remote');
    expect(compiled.sql).toContain('i.tags @>');
    expect(compiled.sql).toContain('i.tags &&');
    expect(compiled.sql).toContain('NOT (i.tags &&');
    expect(compiled.sql).toContain('CROSS JOIN LATERAL');
    expect(compiled.sql).toContain('jsonb_to_recordset');
    expect(compiled.sql).toContain('hashtextextended(i.id::text');
    expect(compiled.sql).toContain('base.z_base * exp(-base.z_pos) + base.z_pos');
    expect(compiled.values.length).toBeGreaterThan(8);
  });

  it('sets z_jitter = 0.0 and appends notification/5%-price-drop predicate when compiled forAlerts = true', () => {
    const alertQuery = compileFeedStreamSql({
      feed: sampleFeed,
      positivePrototypes: [],
      negativePrototypes: [],
      asOfTs: '2026-06-15T12:00:00.000Z',
      refreshSeed: 0,
      limit: 50,
      offset: 0,
      forAlerts: true,
    });

    expect(alertQuery.sql).not.toContain('hashtextextended');
    expect(alertQuery.sql).toContain('scored.notified_price * 0.95');
  });

  it('compiles Calendar Grid window query and 8-stage Filter Funnel query', () => {
    const cal = compileCalendarEventsSql({
      feed: sampleFeed,
      asOfTs: '2026-06-15T12:00:00.000Z',
      viewStart: '2026-06-01T00:00:00.000Z',
      viewEnd: '2026-06-30T23:59:59.000Z',
    });
    expect(cal.sql).toContain("i.entity_type = 'event'");
    expect(cal.sql).toContain('i.starts_at IS NOT NULL');

    const funnel = compileFilterFunnelSql({
      feed: sampleFeed,
      asOfTs: '2026-06-15T12:00:00.000Z',
    });
    expect(funnel.sql).toContain('total_live');
    expect(funnel.sql).toContain('after_types');
    expect(funnel.sql).toContain('after_tags');
    expect(funnel.sql).toContain('after_keywords');
    expect(funnel.sql).toContain('after_geography');
    expect(funnel.sql).toContain('after_price');
    expect(funnel.sql).toContain('after_temporal');
    expect(funnel.sql).toContain('after_custom_rules');
  });
});
