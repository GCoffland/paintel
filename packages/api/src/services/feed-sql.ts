import type { CustomRule, EntityType, FeedStreamFilter } from '@paintel/shared';

export interface FeedRowForQuery {
  id: number;
  slug: string;
  name: string;
  allowed_types: EntityType[];
  include_source_ids?: number[];
  exclude_source_ids?: number[];
  require_all_tags: string[];
  require_any_tags: string[];
  exclude_tags: string[];
  require_any_keywords: string[];
  require_all_keywords: string[];
  exclude_keywords: string[];
  center_wkt: string | null;
  radius_miles: number | null;
  include_remote: boolean;
  max_price: number | null;
  allow_unpriced: boolean;
  only_free: boolean;
  max_age_days: number | null;
  seed_embedding_literal: string | null;
  custom_rules: CustomRule[];
  push_notify: boolean;
  push_min_prob: number;
}

export interface SqlPrototypeParam {
  strength: number;
  prototypeLiteral: string;
}

export interface CompiledSql {
  sql: string;
  values: unknown[];
}

/**
 * Verifies that every parameter $1..$N in values[] is referenced in sql (preventing
 * PostgreSQL 42P18 "could not determine data type of parameter $N") and that every
 * $N occurrence in sql carries an explicit PostgreSQL ::type cast.
 */
export function assertValidParameterizedSql(
  sql: string,
  values: readonly unknown[] = []
): void {
  const stripped = sql.replace(/'([^']|'')*'/g, "''");
  const seenIndices = new Set<number>();
  const placeholderRe = /\$(\d+)(::[a-zA-Z_][a-zA-Z0-9_()[\]]*)?/g;
  let match: RegExpExecArray | null;
  while ((match = placeholderRe.exec(stripped)) !== null) {
    const idx = Number(match[1]);
    const cast = match[2];
    if (idx < 1 || idx > values.length) {
      throw new Error(
        `SQL placeholder $${idx} out of bounds for values length ${values.length}`
      );
    }
    if (!cast) {
      throw new Error(
        `SQL placeholder $${idx} is missing an explicit PostgreSQL ::type cast`
      );
    }
    seenIndices.add(idx);
  }
  for (let i = 1; i <= values.length; i++) {
    if (!seenIndices.has(i)) {
      throw new Error(
        `Bound SQL parameter $${i} is not referenced in query text (values length ${values.length})`
      );
    }
  }
}

const FTS_DOC_EXPR_I =
  "to_tsvector('simple'::regconfig, coalesce(i.title, '') || ' ' || coalesce(i.summary, '') || ' ' || coalesce(i.location_name, '') || ' ' || coalesce(i.raw_text, ''))";
const FTS_DOC_EXPR_RAW =
  "to_tsvector('simple'::regconfig, coalesce(title, '') || ' ' || coalesce(summary, '') || ' ' || coalesce(location_name, '') || ' ' || coalesce(raw_text, ''))";

function normalizeKeywordList(keywords: readonly string[]): string[] {
  if (!Array.isArray(keywords)) return [];
  return keywords
    .filter((kw): kw is string => typeof kw === 'string')
    .map((kw) => kw.replace(/-/g, ' ').trim().replace(/\s+/g, ' '))
    .filter((kw) => kw.length > 0);
}

function buildTsQueryGroupSql(
  keywords: readonly string[],
  combiner: '||' | '&&',
  addParam: (v: unknown) => string
): string | null {
  const cleaned = normalizeKeywordList(keywords);
  if (cleaned.length === 0) return null;

  const exprs = cleaned.map((kw) => {
    const p = addParam(kw);
    const fn = kw.includes(' ') ? 'phraseto_tsquery' : 'plainto_tsquery';
    return `${fn}('simple'::regconfig, ${p}::text)`;
  });

  if (exprs.length === 1) return exprs[0];
  return `(${exprs.join(` ${combiner} `)})`;
}

interface FilterFragments {
  cteSql: string;
  liveAndInteractionPred: string;
  typesPred: string;
  sourcesPred: string;
  tagsPred: string;
  keywordsPred: string;
  geoPred: string;
  pricePred: string;
  temporalStreamPred: string;
  customRulesJoinSql: string;
  customRulesPred: string;
}

function buildHardFilterFragments(
  feed: FeedRowForQuery,
  asOfParam: string,
  feedIdParam: string,
  addParam: (v: unknown) => string,
  options?: { includeTemporalStream?: boolean }
): FilterFragments {
  // 1. Live & Interaction Guard
  const liveAndInteractionPred = `(i.expires_at IS NULL OR i.expires_at > ${asOfParam}::timestamptz) AND NOT COALESCE(fi.is_dismissed, FALSE) AND COALESCE(fi.reaction, '') NOT IN ('dislike', 'veto')`;

  // 2. Types
  const allowedParam = addParam(feed.allowed_types);
  const typesPred = `i.entity_type = ANY(${allowedParam}::text[])`;

  // 2b. Per-Feed Multi-Source Provenance Filters (item_sources + items.source_id fallback)
  const includeSourceIds = Array.isArray(feed.include_source_ids)
    ? feed.include_source_ids.filter((n) => Number.isInteger(n) && n > 0)
    : [];
  const excludeSourceIds = Array.isArray(feed.exclude_source_ids)
    ? feed.exclude_source_ids.filter((n) => Number.isInteger(n) && n > 0)
    : [];
  const sourceClauses: string[] = [];
  if (includeSourceIds.length > 0) {
    const incParam = addParam(includeSourceIds);
    sourceClauses.push(
      `(i.source_id = ANY(${incParam}::int[]) OR EXISTS (SELECT 1 FROM item_sources isrc WHERE isrc.item_id = i.id AND isrc.source_id = ANY(${incParam}::int[])))`
    );
  }
  if (excludeSourceIds.length > 0) {
    const excParam = addParam(excludeSourceIds);
    sourceClauses.push(
      `(NOT (COALESCE(i.source_id, -1) = ANY(${excParam}::int[])) AND NOT EXISTS (SELECT 1 FROM item_sources isrc WHERE isrc.item_id = i.id AND isrc.source_id = ANY(${excParam}::int[])))`
    );
  }
  const sourcesPred = sourceClauses.length > 0 ? sourceClauses.join(' AND ') : 'TRUE';

  // 3. Boolean Tags
  const tagClauses: string[] = [];
  if (feed.require_all_tags.length > 0) {
    tagClauses.push(`i.tags @> ${addParam(feed.require_all_tags)}::text[]`);
  }
  if (feed.require_any_tags.length > 0) {
    tagClauses.push(`i.tags && ${addParam(feed.require_any_tags)}::text[]`);
  }
  if (feed.exclude_tags.length > 0) {
    tagClauses.push(`NOT (i.tags && ${addParam(feed.exclude_tags)}::text[])`);
  }
  const tagsPred = tagClauses.length > 0 ? tagClauses.join(' AND ') : 'TRUE';

  // 4. GIN Keywords (positive + negative MATERIALIZED CTE)
  const anyTsExpr = buildTsQueryGroupSql(feed.require_any_keywords, '||', addParam);
  const allTsExpr = buildTsQueryGroupSql(feed.require_all_keywords, '&&', addParam);
  let posTsExpr: string | null = null;
  if (anyTsExpr && allTsExpr) {
    posTsExpr = `(${anyTsExpr} && ${allTsExpr})`;
  } else {
    posTsExpr = anyTsExpr ?? allTsExpr;
  }

  const excTsExpr = buildTsQueryGroupSql(feed.exclude_keywords, '||', addParam);
  let cteSql = '';
  const kwClauses: string[] = [];

  if (posTsExpr) {
    kwClauses.push(
      `(CASE WHEN numnode(${posTsExpr}) > 0 THEN ${FTS_DOC_EXPR_I} @@ (${posTsExpr}) ELSE TRUE END)`
    );
  }
  if (excTsExpr) {
    cteSql = `WITH excluded_fts AS MATERIALIZED (
  SELECT id FROM items
  WHERE (expires_at IS NULL OR expires_at > ${asOfParam}::timestamptz)
    AND numnode(${excTsExpr}) > 0
    AND ${FTS_DOC_EXPR_RAW} @@ (${excTsExpr})
)`;
    kwClauses.push(`NOT EXISTS (SELECT 1 FROM excluded_fts ef WHERE ef.id = i.id)`);
  }
  const keywordsPred = kwClauses.length > 0 ? kwClauses.join(' AND ') : 'TRUE';

  // 5. Geography
  let geoPred = 'TRUE';
  if (feed.center_wkt && feed.radius_miles !== null && feed.radius_miles > 0) {
    const centerParam = addParam(feed.center_wkt);
    const metersParam = addParam(Number(feed.radius_miles) * 1609.344);
    const within = `ST_DWithin(i.location_coords, ST_GeogFromText(${centerParam}::text)::geography, ${metersParam}::float8)`;
    geoPred = feed.include_remote ? `(${within} OR i.is_remote)` : within;
  } else if (!feed.include_remote) {
    geoPred = `NOT i.is_remote`;
  }

  // 6. Price
  let pricePred = 'TRUE';
  if (feed.only_free) {
    pricePred = `(i.is_free OR i.price = 0 OR i.entity_type NOT IN ('event', 'listing'))`;
  } else if (feed.max_price !== null || !feed.allow_unpriced) {
    const maxPriceParam = addParam(feed.max_price);
    const allowUnpricedParam = addParam(feed.allow_unpriced);
    pricePred = `(i.is_free OR (i.price IS NOT NULL AND (${maxPriceParam}::numeric IS NULL OR i.price <= ${maxPriceParam}::numeric)) OR (i.price IS NULL AND (${allowUnpricedParam}::boolean OR i.entity_type NOT IN ('event', 'listing'))))`;
  }

  // 7. Temporal (Stream & Alerts — only allocate maxAgeParam when predicate is emitted!)
  let temporalStreamPred = 'TRUE';
  if (options?.includeTemporalStream !== false) {
    const maxAgeParam = addParam(feed.max_age_days);
    temporalStreamPred = `CASE
    WHEN i.entity_type = 'event' THEN (
      COALESCE(i.ends_at, i.starts_at + CASE WHEN i.is_all_day THEN INTERVAL '24 hours' ELSE INTERVAL '3 hours' END) >= ${asOfParam}::timestamptz
      OR (i.rrule IS NOT NULL AND (i.rrule_until IS NULL OR i.rrule_until >= ${asOfParam}::timestamptz))
      OR (i.starts_at IS NULL AND (${maxAgeParam}::int IS NULL OR i.published_at >= ${asOfParam}::timestamptz - make_interval(days => ${maxAgeParam}::int)))
    )
    WHEN i.entity_type = 'place' THEN TRUE
    ELSE (${maxAgeParam}::int IS NULL OR i.published_at >= ${asOfParam}::timestamptz - make_interval(days => ${maxAgeParam}::int))
  END`;
  }

  // 8. Custom Rules LATERAL join
  const rulesJsonParam = addParam(JSON.stringify(feed.custom_rules ?? []));
  const customRulesJoinSql = `CROSS JOIN LATERAL (
    SELECT
      COALESCE(BOOL_AND(
        CASE
          WHEN r.mode = 'strict' THEN COALESCE(rv.verdict = 'pass', FALSE)
          ELSE (rv.verdict IS NULL OR rv.verdict IN ('pass', 'unknown'))
        END
      ), TRUE) AS rules_ok,
      COALESCE(BOOL_OR(rv.verdict IS NULL), FALSE) AS is_verifying
    FROM jsonb_to_recordset(${rulesJsonParam}::jsonb) AS r(rule_hash text, mode text)
    LEFT JOIN rule_verifications rv
      ON rv.item_id = i.id
     AND rv.rule_hash = r.rule_hash
     AND rv.content_hash = i.content_hash
  ) cr`;

  void feedIdParam;

  return {
    cteSql,
    liveAndInteractionPred,
    typesPred,
    sourcesPred,
    tagsPred,
    keywordsPred,
    geoPred,
    pricePred,
    temporalStreamPred,
    customRulesJoinSql,
    customRulesPred: 'cr.rules_ok',
  };
}

export interface CompileFeedStreamInput {
  feed: FeedRowForQuery;
  positivePrototypes: readonly SqlPrototypeParam[];
  negativePrototypes: readonly SqlPrototypeParam[];
  asOfTs: string;
  refreshSeed: number;
  limit: number;
  offset: number;
  filter?: FeedStreamFilter;
  forAlerts?: boolean;
  skipCustomRules?: boolean;
}

export function compileFeedStreamSql(input: CompileFeedStreamInput): CompiledSql {
  const values: unknown[] = [];
  const addParam = (v: unknown): string => {
    values.push(v);
    return `$${values.length}`;
  };

  const feedIdParam = addParam(input.feed.id);
  const asOfParam = addParam(input.asOfTs);
  const frags = buildHardFilterFragments(input.feed, asOfParam, feedIdParam, addParam);

  // Bayesian z_base
  let zBaseExpr: string;
  if (!input.feed.seed_embedding_literal) {
    zBaseExpr = `CASE WHEN i.embedding IS NULL THEN 0.0 ELSE 1.10 END`;
  } else {
    const seedVecParam = addParam(input.feed.seed_embedding_literal);
    zBaseExpr = `CASE WHEN i.embedding IS NULL THEN 0.0 ELSE 6.0 * ((1.0 - (i.embedding <=> ${seedVecParam}::halfvec(1024))) - 0.45) END`;
  }

  // Bayesian z_pos over Top-16 positive prototypes
  const topPos = input.positivePrototypes.slice(0, 16);
  let zPosExpr = '0.0';
  if (topPos.length > 0) {
    const terms = topPos.map((p) => {
      const sParam = addParam(p.strength);
      const vParam = addParam(p.prototypeLiteral);
      return `(${sParam}::float8 * GREATEST(0.0, ((1.0 - (i.embedding <=> ${vParam}::halfvec(1024))) - 0.45) / 0.55))`;
    });
    zPosExpr = `CASE WHEN i.embedding IS NULL THEN 0.0 ELSE GREATEST(0.0, ${terms.join(', ')}) END`;
  }

  // Bayesian z_neg over Top-16 negative prototypes
  const topNeg = input.negativePrototypes.slice(0, 16);
  let zNegExpr = '0.0';
  if (topNeg.length > 0) {
    const terms = topNeg.map((n) => {
      const sParam = addParam(n.strength);
      const vParam = addParam(n.prototypeLiteral);
      return `(${sParam}::float8 * GREATEST(0.0, ((1.0 - (i.embedding <=> ${vParam}::halfvec(1024))) - 0.68) / 0.32))`;
    });
    zNegExpr = `CASE WHEN i.embedding IS NULL THEN 0.0 ELSE GREATEST(0.0, ${terms.join(', ')}) END`;
  }

  // z_age
  const zAgeExpr = `CASE WHEN i.starts_at IS NULL AND i.entity_type != 'place' THEN 0.04 * GREATEST(0.0, EXTRACT(EPOCH FROM (${asOfParam}::timestamptz - i.published_at)) / 86400.0) ELSE 0.0 END`;

  // z_jitter (0.0 on alerts)
  let zJitterExpr = '0.0';
  if (!input.forAlerts) {
    const seedParam = addParam(input.refreshSeed);
    zJitterExpr = `0.50 * (((abs(hashtextextended(i.id::text, ${seedParam}::bigint) % 10000) + 0.5) / 10000.0) - 0.5)`;
  }

  // Distance miles if feed has center_wkt
  let distanceMilesExpr = 'NULL::float8';
  if (input.feed.center_wkt) {
    const distCenterParam = addParam(input.feed.center_wkt);
    distanceMilesExpr = `CASE WHEN i.location_coords IS NOT NULL THEN ST_Distance(i.location_coords, ST_GeogFromText(${distCenterParam}::text)::geography) / 1609.344 ELSE NULL END`;
  }

  const limitParam = addParam(input.limit);
  const offsetParam = addParam(input.offset);

  let alertWhereAddon = '';
  if (input.forAlerts) {
    const minProbParam = addParam(input.feed.push_min_prob);
    alertWhereAddon = `
  AND scored.probability >= ${minProbParam}::float8
  AND (
    scored.notified_at IS NULL
    OR (
      scored.entity_type = 'listing'
      AND scored.eff_price IS NOT NULL
      AND scored.notified_price IS NOT NULL
      AND scored.notified_price > 0
      AND scored.eff_price <= scored.notified_price * 0.95
    )
  )`;
  }

  const rulesPredicate = input.skipCustomRules ? 'TRUE' : frags.customRulesPred;
  const effectiveFilter: FeedStreamFilter =
    input.filter ?? (input.forAlerts || input.skipCustomRules ? 'all' : 'unseen');

  let streamInteractionPred: string;
  if (effectiveFilter === 'unseen') {
    streamInteractionPred = `(i.expires_at IS NULL OR i.expires_at > ${asOfParam}::timestamptz) AND fi.reaction IS NULL AND NOT COALESCE(fi.is_dismissed, FALSE)`;
  } else if (effectiveFilter === 'liked') {
    streamInteractionPred = `(i.expires_at IS NULL OR i.expires_at > ${asOfParam}::timestamptz) AND fi.reaction IN ('love', 'like', 'nudge')`;
  } else {
    streamInteractionPred = frags.liveAndInteractionPred;
  }

  const ctePrefix = frags.cteSql ? `${frags.cteSql},\n` : 'WITH ';
  const sourceAffinityCte = `${ctePrefix}source_affinity AS (
  SELECT
    link.source_id,
    LEAST(0.75::float8, GREATEST(-1.25::float8,
      0.35::float8 * LN(
        (SUM(CASE fi_s.reaction
          WHEN 'love' THEN 1.5::float8
          WHEN 'like' THEN 1.0::float8
          WHEN 'nudge' THEN 0.5::float8
          ELSE 0.0::float8
        END) + 2.0::float8)
        /
        (SUM(CASE fi_s.reaction
          WHEN 'veto' THEN 2.0::float8
          WHEN 'dislike' THEN 1.0::float8
          ELSE 0.0::float8
        END) + 2.0::float8)
      )
    )) AS z_src
  FROM feed_interactions fi_s
  JOIN (
    SELECT item_id, source_id FROM item_sources
    UNION
    SELECT id AS item_id, source_id FROM items WHERE source_id IS NOT NULL
  ) link ON link.item_id = fi_s.item_id
  WHERE fi_s.feed_id = ${feedIdParam}::int
    AND fi_s.reaction IS NOT NULL
  GROUP BY link.source_id
)`;

  const sql = `${sourceAffinityCte}
SELECT *
FROM (
  SELECT
    base.*,
    CASE WHEN base.z_base >= 0.0 THEN base.z_base + base.z_pos ELSE base.z_base * exp(-base.z_pos) + base.z_pos END AS z_pos_combined,
    1.0 / (1.0 + exp(-GREATEST(-30.0, LEAST(30.0,
      (CASE WHEN base.z_base >= 0.0 THEN base.z_base + base.z_pos ELSE base.z_base * exp(-base.z_pos) + base.z_pos END)
      + base.z_source - base.z_neg - base.z_age + base.z_jitter
    )))) AS probability
  FROM (
    SELECT
      i.id,
      i.source_id,
      i.url,
      i.entity_type,
      i.title,
      i.summary,
      i.image_url,
      i.published_at,
      i.starts_at,
      i.ends_at,
      i.is_all_day,
      i.timezone,
      i.rrule,
      i.rrule_until,
      i.expires_at,
      i.location_name,
      i.location_address,
      CASE WHEN i.location_coords IS NOT NULL THEN ST_Y(i.location_coords::geometry) ELSE NULL END AS location_lat,
      CASE WHEN i.location_coords IS NOT NULL THEN ST_X(i.location_coords::geometry) ELSE NULL END AS location_lng,
      i.is_remote,
      i.price,
      i.is_free,
      CASE WHEN i.is_free THEN 0.00::numeric ELSE i.price END AS eff_price,
      i.tags,
      i.attributes,
      i.content_hash,
      i.is_leaf_enriched,
      fi.reaction,
      COALESCE(fi.is_dismissed, FALSE) AS is_dismissed,
      fi.notified_at,
      fi.notified_price,
      (b.item_id IS NOT NULL) AS is_bookmarked,
      b.folder AS bookmark_folder,
      b.note AS bookmark_note,
      cr.is_verifying,
      src_agg.item_sources_json,
      (${distanceMilesExpr}) AS distance_miles,
      (${zBaseExpr}) AS z_base,
      (${zPosExpr}) AS z_pos,
      (${zNegExpr}) AS z_neg,
      COALESCE(src_agg.z_source, 0.0::float8) AS z_source,
      (${zAgeExpr}) AS z_age,
      (${zJitterExpr}) AS z_jitter
    FROM items i
    LEFT JOIN feed_interactions fi ON fi.feed_id = ${feedIdParam}::int AND fi.item_id = i.id
    LEFT JOIN bookmarks b ON b.item_id = i.id
    LEFT JOIN LATERAL (
      SELECT
        COALESCE(MAX(sa.z_src), 0.0::float8) AS z_source,
        COALESCE(
          jsonb_agg(jsonb_build_object('id', s_meta.id, 'name', s_meta.name) ORDER BY s_meta.id ASC)
            FILTER (WHERE s_meta.id IS NOT NULL),
          '[]'::jsonb
        ) AS item_sources_json
      FROM (
        SELECT isrc.source_id FROM item_sources isrc WHERE isrc.item_id = i.id
        UNION
        SELECT i.source_id WHERE i.source_id IS NOT NULL
      ) linked_s
      LEFT JOIN source_affinity sa ON sa.source_id = linked_s.source_id
      LEFT JOIN sources s_meta ON s_meta.id = linked_s.source_id
    ) src_agg ON TRUE
    ${frags.customRulesJoinSql}
    WHERE ${streamInteractionPred}
      AND ${frags.typesPred}
      AND ${frags.sourcesPred}
      AND ${frags.tagsPred}
      AND ${frags.keywordsPred}
      AND ${frags.geoPred}
      AND ${frags.pricePred}
      AND ${frags.temporalStreamPred}
      AND ${rulesPredicate}
  ) base
) scored
WHERE TRUE${alertWhereAddon}
ORDER BY scored.probability DESC, scored.id DESC
LIMIT ${limitParam}::int OFFSET ${offsetParam}::int`;

  assertValidParameterizedSql(sql, values);
  return { sql, values };
}

export interface CompileCalendarInput {
  feed: FeedRowForQuery;
  asOfTs: string;
  viewStart: string;
  viewEnd: string;
  unscheduledOnly?: boolean;
}

export function compileCalendarEventsSql(input: CompileCalendarInput): CompiledSql {
  const values: unknown[] = [];
  const addParam = (v: unknown): string => {
    values.push(v);
    return `$${values.length}`;
  };

  const feedIdParam = addParam(input.feed.id);
  const asOfParam = addParam(input.asOfTs);
  const frags = buildHardFilterFragments(input.feed, asOfParam, feedIdParam, addParam, {
    includeTemporalStream: Boolean(input.unscheduledOnly),
  });

  let temporalPred: string;
  if (input.unscheduledOnly) {
    temporalPred = `i.entity_type = 'event' AND i.starts_at IS NULL AND (${frags.temporalStreamPred})`;
  } else {
    const viewStartParam = addParam(input.viewStart);
    const viewEndParam = addParam(input.viewEnd);
    temporalPred = `i.entity_type = 'event'
      AND i.starts_at IS NOT NULL
      AND i.starts_at <= ${viewEndParam}::timestamptz
      AND (
        (i.rrule IS NULL AND COALESCE(i.ends_at, i.starts_at + CASE WHEN i.is_all_day THEN INTERVAL '24 hours' ELSE INTERVAL '3 hours' END) >= ${viewStartParam}::timestamptz)
        OR (i.rrule IS NOT NULL AND (i.rrule_until IS NULL OR i.rrule_until >= ${viewStartParam}::timestamptz))
      )`;
  }

  const sql = `${frags.cteSql ? frags.cteSql + '\n' : ''}SELECT
  i.id,
  i.url,
  i.title,
  i.summary,
  i.image_url,
  i.starts_at,
  i.ends_at,
  i.is_all_day,
  i.timezone,
  i.rrule,
  i.rrule_until,
  i.location_name,
  i.location_address,
  i.is_remote,
  i.price,
  i.is_free,
  i.tags,
  i.attributes,
  fi.reaction,
  (b.item_id IS NOT NULL) AS is_bookmarked
FROM items i
LEFT JOIN feed_interactions fi ON fi.feed_id = ${feedIdParam}::int AND fi.item_id = i.id
LEFT JOIN bookmarks b ON b.item_id = i.id
${frags.customRulesJoinSql}
WHERE ${frags.liveAndInteractionPred}
  AND ${frags.typesPred}
  AND ${frags.sourcesPred}
  AND ${frags.tagsPred}
  AND ${frags.keywordsPred}
  AND ${frags.geoPred}
  AND ${frags.pricePred}
  AND ${temporalPred}
  AND ${frags.customRulesPred}
ORDER BY i.starts_at ASC NULLS LAST, i.id DESC
LIMIT 300`;

  assertValidParameterizedSql(sql, values);
  return { sql, values };
}

export function compileFilterFunnelSql(input: {
  feed: FeedRowForQuery;
  asOfTs: string;
}): CompiledSql {
  const values: unknown[] = [];
  const addParam = (v: unknown): string => {
    values.push(v);
    return `$${values.length}`;
  };

  const feedIdParam = addParam(input.feed.id);
  const asOfParam = addParam(input.asOfTs);
  const frags = buildHardFilterFragments(input.feed, asOfParam, feedIdParam, addParam);

  const c1 = `(${frags.liveAndInteractionPred})`;
  const c2 = `(${c1} AND ${frags.typesPred})`;
  const c2b = `(${c2} AND ${frags.sourcesPred})`;
  const c3 = `(${c2b} AND ${frags.tagsPred})`;
  const c4 = `(${c3} AND ${frags.keywordsPred})`;
  const c5 = `(${c4} AND ${frags.geoPred})`;
  const c6 = `(${c5} AND ${frags.pricePred})`;
  const c7 = `(${c6} AND ${frags.temporalStreamPred})`;
  const c8 = `(${c7} AND ${frags.customRulesPred})`;

  const sql = `${frags.cteSql ? frags.cteSql + '\n' : ''}SELECT
  COUNT(*) FILTER (WHERE ${c1})::int AS total_live,
  COUNT(*) FILTER (WHERE ${c2})::int AS after_types,
  COUNT(*) FILTER (WHERE ${c2b})::int AS after_sources,
  COUNT(*) FILTER (WHERE ${c3})::int AS after_tags,
  COUNT(*) FILTER (WHERE ${c4})::int AS after_keywords,
  COUNT(*) FILTER (WHERE ${c5})::int AS after_geography,
  COUNT(*) FILTER (WHERE ${c6})::int AS after_price,
  COUNT(*) FILTER (WHERE ${c7})::int AS after_temporal,
  COUNT(*) FILTER (WHERE ${c8})::int AS after_custom_rules,
  COUNT(*) FILTER (WHERE ${c7} AND cr.is_verifying)::int AS verifying_pending
FROM items i
LEFT JOIN feed_interactions fi ON fi.feed_id = ${feedIdParam}::int AND fi.item_id = i.id
${frags.customRulesJoinSql}
WHERE ${c1}`;

  assertValidParameterizedSql(sql, values);
  return { sql, values };
}

export function compileFeedFilterCountsSql(input: {
  feed: FeedRowForQuery;
  asOfTs: string;
}): CompiledSql {
  const values: unknown[] = [];
  const addParam = (v: unknown): string => {
    values.push(v);
    return `$${values.length}`;
  };

  const feedIdParam = addParam(input.feed.id);
  const asOfParam = addParam(input.asOfTs);
  const frags = buildHardFilterFragments(input.feed, asOfParam, feedIdParam, addParam);

  const sql = `${frags.cteSql ? frags.cteSql + '\n' : ''}SELECT
  COUNT(*) FILTER (WHERE fi.reaction IS NULL AND NOT COALESCE(fi.is_dismissed, FALSE))::int AS unseen_count,
  COUNT(*) FILTER (WHERE fi.reaction IN ('love', 'like', 'nudge'))::int AS liked_count,
  COUNT(*) FILTER (WHERE NOT COALESCE(fi.is_dismissed, FALSE) AND COALESCE(fi.reaction, '') NOT IN ('dislike', 'veto'))::int AS all_count
FROM items i
LEFT JOIN feed_interactions fi ON fi.feed_id = ${feedIdParam}::int AND fi.item_id = i.id
${frags.customRulesJoinSql}
WHERE (i.expires_at IS NULL OR i.expires_at > ${asOfParam}::timestamptz)
  AND (
    (NOT COALESCE(fi.is_dismissed, FALSE) AND COALESCE(fi.reaction, '') NOT IN ('dislike', 'veto'))
    OR fi.reaction IN ('love', 'like', 'nudge')
  )
  AND ${frags.typesPred}
  AND ${frags.sourcesPred}
  AND ${frags.tagsPred}
  AND ${frags.keywordsPred}
  AND ${frags.geoPred}
  AND ${frags.pricePred}
  AND ${frags.temporalStreamPred}
  AND ${frags.customRulesPred}`;

  assertValidParameterizedSql(sql, values);
  return { sql, values };
}
