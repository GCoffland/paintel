-- =============================================================================
-- 001_baseline.sql
-- Canonical non-destructive baseline schema for paintel (owned by paintel_user).
-- Matches the Stage-1 production schema (11 baseline tables, indexes, constraints,
-- and 6-column match_items_for_tag(p_vec, p_limit) signature) so fresh installs,
-- WASM PGlite contract tests, and live upgrades converge to identical DDL.
-- Requires `vector` (pgvector >= 0.7.0) and `postgis` extensions pre-enabled.
-- Contains ZERO DROP/TRUNCATE/ROLE/CREATE EXTENSION statements.
-- =============================================================================

CREATE TABLE IF NOT EXISTS tags (
  slug VARCHAR(64) PRIMARY KEY,
  name VARCHAR(100) NOT NULL,
  definition TEXT NOT NULL,
  tag_embedding halfvec(1024),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS sources (
  id SERIAL PRIMARY KEY,
  name VARCHAR(140) NOT NULL,
  url TEXT NOT NULL UNIQUE,
  source_type VARCHAR(16) NOT NULL DEFAULT 'scrape' CHECK (source_type IN ('scrape', 'rss', 'ical')),
  miniflux_feed_id BIGINT UNIQUE,
  status VARCHAR(16) NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'rejected')),
  is_verified_hub BOOLEAN NOT NULL DEFAULT FALSE,
  auto_tags TEXT[] NOT NULL DEFAULT '{}'::text[],
  timezone_hint VARCHAR(64) NOT NULL DEFAULT 'UTC',
  region_hint TEXT,
  default_coords GEOGRAPHY(POINT, 4326),
  last_markdown_hash TEXT,
  reject_reason TEXT,
  consecutive_failures INT NOT NULL DEFAULT 0,
  empty_polls INT NOT NULL DEFAULT 0,
  poll_interval_mins INT NOT NULL DEFAULT 180,
  last_polled_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_sources_status_polled
  ON sources (status, last_polled_at);

CREATE TABLE IF NOT EXISTS geocache (
  address_key TEXT PRIMARY KEY,
  formatted_address TEXT,
  coords GEOGRAPHY(POINT, 4326),
  retry_after TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS items (
  id BIGSERIAL PRIMARY KEY,
  source_id INT REFERENCES sources(id) ON DELETE SET NULL,
  url TEXT NOT NULL CHECK (url ~* '^https?://'),
  url_hash TEXT NOT NULL UNIQUE,
  entity_type VARCHAR(20) NOT NULL CHECK (
    entity_type IN ('event', 'personal', 'listing', 'media', 'discussion', 'article', 'place')
  ),
  title TEXT NOT NULL,
  summary TEXT,
  image_url TEXT CHECK (image_url IS NULL OR image_url ~* '^https?://'),
  image_dhash BIT(64),
  published_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  starts_at TIMESTAMPTZ,
  ends_at TIMESTAMPTZ,
  is_all_day BOOLEAN NOT NULL DEFAULT FALSE,
  timezone VARCHAR(64) NOT NULL DEFAULT 'UTC',
  rrule TEXT,
  rrule_until TIMESTAMPTZ,
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ,
  location_name TEXT,
  location_address TEXT,
  location_coords GEOGRAPHY(POINT, 4326),
  is_remote BOOLEAN NOT NULL DEFAULT FALSE,
  price NUMERIC(10, 2),
  is_free BOOLEAN NOT NULL DEFAULT FALSE,
  tags TEXT[] NOT NULL DEFAULT '{}'::text[],
  attributes JSONB NOT NULL DEFAULT '{}'::jsonb,
  raw_text TEXT,
  is_leaf_enriched BOOLEAN NOT NULL DEFAULT FALSE,
  content_hash TEXT NOT NULL,
  embedding halfvec(1024),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_event_end_after_start CHECK (
    ends_at IS NULL OR starts_at IS NULL OR ends_at >= starts_at
  ),
  CONSTRAINT chk_rrule_requires_start CHECK (
    rrule IS NULL OR starts_at IS NOT NULL
  ),
  CONSTRAINT chk_non_event_no_schedule CHECK (
    entity_type = 'event' OR (
      starts_at IS NULL AND ends_at IS NULL AND rrule IS NULL AND rrule_until IS NULL
    )
  ),
  CONSTRAINT chk_price_non_negative CHECK (
    price IS NULL OR price >= 0
  ),
  CONSTRAINT chk_media_summary_null CHECK (
    entity_type <> 'media' OR summary IS NULL
  )
);

CREATE INDEX IF NOT EXISTS idx_items_entity_expires
  ON items (entity_type, expires_at);

CREATE INDEX IF NOT EXISTS idx_items_published_at
  ON items (published_at DESC);

CREATE INDEX IF NOT EXISTS idx_items_starts_at
  ON items (starts_at)
  WHERE entity_type = 'event';

CREATE INDEX IF NOT EXISTS idx_items_tags_gin
  ON items USING GIN (tags);

CREATE INDEX IF NOT EXISTS idx_items_fts_gin
  ON items USING GIN (
    to_tsvector(
      'simple'::regconfig,
      coalesce(title, '') || ' ' || coalesce(summary, '') || ' ' || coalesce(location_name, '') || ' ' || coalesce(raw_text, '')
    )
  );

CREATE INDEX IF NOT EXISTS idx_items_location_coords_gist
  ON items USING GIST (location_coords);

CREATE INDEX IF NOT EXISTS idx_items_embedding_hnsw
  ON items USING hnsw (embedding halfvec_cosine_ops);

CREATE INDEX IF NOT EXISTS idx_items_image_dhash_hnsw
  ON items USING hnsw (image_dhash bit_hamming_ops)
  WHERE image_dhash IS NOT NULL;

CREATE TABLE IF NOT EXISTS seen_urls (
  url_hash TEXT PRIMARY KEY,
  url TEXT NOT NULL,
  canonical_item_id BIGINT REFERENCES items(id) ON DELETE SET NULL,
  rss_fingerprint TEXT,
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_seen_urls_canonical_item
  ON seen_urls (canonical_item_id);

CREATE INDEX IF NOT EXISTS idx_seen_urls_last_seen
  ON seen_urls (last_seen_at);

CREATE TABLE IF NOT EXISTS feeds (
  id SERIAL PRIMARY KEY,
  slug VARCHAR(64) NOT NULL UNIQUE,
  name VARCHAR(120) NOT NULL,
  allowed_types TEXT[] NOT NULL DEFAULT ARRAY['event', 'personal', 'listing', 'media', 'discussion', 'article', 'place']::text[],
  require_all_tags TEXT[] NOT NULL DEFAULT '{}'::text[],
  require_any_tags TEXT[] NOT NULL DEFAULT '{}'::text[],
  exclude_tags TEXT[] NOT NULL DEFAULT ARRAY['nsfw']::text[],
  require_any_keywords TEXT[] NOT NULL DEFAULT '{}'::text[],
  require_all_keywords TEXT[] NOT NULL DEFAULT '{}'::text[],
  exclude_keywords TEXT[] NOT NULL DEFAULT '{}'::text[],
  center_name TEXT,
  center_coords GEOGRAPHY(POINT, 4326),
  radius_miles NUMERIC(6, 1),
  include_remote BOOLEAN NOT NULL DEFAULT TRUE,
  max_price NUMERIC(10, 2),
  allow_unpriced BOOLEAN NOT NULL DEFAULT TRUE,
  only_free BOOLEAN NOT NULL DEFAULT FALSE,
  max_age_days INT DEFAULT 21,
  seed_topics TEXT[] NOT NULL DEFAULT '{}'::text[],
  seed_embedding halfvec(1024),
  custom_rules JSONB NOT NULL DEFAULT '[]'::jsonb,
  auto_scout BOOLEAN NOT NULL DEFAULT TRUE,
  push_notify BOOLEAN NOT NULL DEFAULT FALSE,
  push_min_prob NUMERIC(4, 3) NOT NULL DEFAULT 0.700 CHECK (push_min_prob > 0.0 AND push_min_prob < 1.0),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS feed_taste_prototypes (
  id BIGSERIAL PRIMARY KEY,
  feed_id INT NOT NULL REFERENCES feeds(id) ON DELETE CASCADE,
  polarity SMALLINT NOT NULL CHECK (polarity IN (-1, 1)),
  vote_count INT NOT NULL DEFAULT 1,
  evidence_mass REAL NOT NULL CHECK (evidence_mass > 0),
  max_unit REAL NOT NULL CHECK (max_unit > 0),
  strength REAL NOT NULL CHECK (strength > 0),
  prototype halfvec(1024) NOT NULL,
  last_reinforced_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_feed_taste_prototypes_feed_polarity
  ON feed_taste_prototypes (feed_id, polarity, strength DESC);

CREATE TABLE IF NOT EXISTS feed_interactions (
  feed_id INT NOT NULL REFERENCES feeds(id) ON DELETE CASCADE,
  item_id BIGINT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  reaction VARCHAR(12) CHECK (reaction IS NULL OR reaction IN ('veto', 'dislike', 'nudge', 'like', 'love')),
  is_dismissed BOOLEAN NOT NULL DEFAULT FALSE,
  notified_at TIMESTAMPTZ,
  notified_price NUMERIC(10, 2),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (feed_id, item_id)
);

CREATE INDEX IF NOT EXISTS idx_feed_interactions_feed_updated
  ON feed_interactions (feed_id, updated_at ASC, item_id ASC);

CREATE TABLE IF NOT EXISTS bookmarks (
  item_id BIGINT PRIMARY KEY REFERENCES items(id) ON DELETE CASCADE,
  folder VARCHAR(64) NOT NULL DEFAULT 'Saved',
  note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_bookmarks_folder_created
  ON bookmarks (folder, created_at DESC);

CREATE TABLE IF NOT EXISTS rule_verifications (
  item_id BIGINT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  rule_hash TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  verdict VARCHAR(12) NOT NULL CHECK (verdict IN ('pass', 'fail', 'unknown')),
  reason TEXT,
  verified_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (item_id, rule_hash)
);

CREATE UNLOGGED TABLE IF NOT EXISTS pipeline_logs (
  id BIGSERIAL PRIMARY KEY,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  stage VARCHAR(32) NOT NULL CHECK (
    stage IN (
      'scout', 'scrape', 'miniflux', 'ical', 'one_hop', 'extract',
      'geocode', 'image_hash', 'embed', 'rules', 'alerts', 'sync', 'gc'
    )
  ),
  level VARCHAR(10) NOT NULL CHECK (level IN ('info', 'warn', 'error')),
  source_id INT REFERENCES sources(id) ON DELETE SET NULL,
  items_in INT NOT NULL DEFAULT 0,
  items_out INT NOT NULL DEFAULT 0,
  duration_ms INT,
  message TEXT NOT NULL,
  details JSONB NOT NULL DEFAULT '{}'::jsonb
);

CREATE INDEX IF NOT EXISTS idx_pipeline_logs_created_stage
  ON pipeline_logs (created_at DESC, stage);

CREATE OR REPLACE FUNCTION match_items_for_tag(
  p_vec halfvec(1024),
  p_limit INT DEFAULT 150
)
RETURNS TABLE (
  id BIGINT,
  title TEXT,
  summary TEXT,
  raw_text TEXT,
  tags TEXT[],
  cosine_sim DOUBLE PRECISION
)
LANGUAGE sql
STABLE
AS $$
  SELECT
    i.id,
    i.title,
    i.summary,
    i.raw_text,
    i.tags,
    (1.0 - (i.embedding <=> p_vec))::double precision AS cosine_sim
  FROM items i
  WHERE i.embedding IS NOT NULL
    AND (i.expires_at IS NULL OR i.expires_at > NOW())
  ORDER BY i.embedding <=> p_vec ASC
  LIMIT p_limit;
$$;

-- Seed generic universal starter taxonomy ONLY when tags table is completely empty
INSERT INTO tags (slug, name, definition)
SELECT v.slug, v.name, v.definition
FROM (
  VALUES
    ('live-music', 'Live Music', 'Concerts, gigs, DJ nights, recitals, open mics, and live musical performances.'),
    ('arts-culture', 'Arts & Culture', 'Theater, gallery openings, film screenings, museum exhibits, literary readings, and cultural festivals.'),
    ('food-drink', 'Food & Drink', 'Restaurant openings, pop-up dinners, tastings, farmers markets, culinary classes, and beverage events.'),
    ('outdoors', 'Outdoors & Nature', 'Hiking, cycling, paddling, parks, trail work, gardening, wildlife, and outdoor recreation.'),
    ('tech', 'Technology & Engineering', 'Software, hardware, open-source releases, electronics, makerspaces, security, and engineering discussions.'),
    ('science', 'Science & Research', 'Scientific discoveries, academic talks, astronomy, physics, biology, and research publications.'),
    ('community', 'Community & Civic', 'Neighborhood gatherings, volunteer opportunities, mutual aid, workshops, swap meets, and local clubs.'),
    ('games-hobbies', 'Games & Hobbies', 'Tabletop RPGs, board games, video games, trivia nights, crafts, and hobbyist meetups.'),
    ('sports-fitness', 'Sports & Fitness', 'Running clubs, recreational leagues, climbing, martial arts, yoga, and athletic competitions.'),
    ('family-friendly', 'Family Friendly', 'Activities, shows, classes, and outings suitable for children and families.'),
    ('deals-secondhand', 'Deals & Secondhand', 'Used gear, garage sales, classifieds, freebies, and discounted marketplace listings.'),
    ('humor', 'Humor & Memes', 'Comedic posts, satire, visual memes, stand-up comedy, and lighthearted entertainment.'),
    ('politics', 'Politics & Policy', 'Partisan politics, elections, legislative debates, protests, and public policy commentary.'),
    ('nsfw', 'NSFW / Adult', 'Explicit adult content, 18+/21+ mature themes, or not-safe-for-work material.')
) AS v(slug, name, definition)
WHERE NOT EXISTS (SELECT 1 FROM tags)
ON CONFLICT (slug) DO NOTHING;
