import type { CustomRule } from '@paintel/shared';
import { compileFeedStreamSql } from '../services/feed-sql.js';
import { evaluateFeedAlerts } from './alerts.js';
import { isAbortError, type JobExecutionContext } from './job-manager.js';
import type { WorkerDeps } from './types.js';

export async function syncFeedRulesInternal(
  deps: WorkerDeps,
  feedId: number,
  ctx?: JobExecutionContext
): Promise<string> {
  ctx?.throwIfAborted();
  const startMs = Date.now();
  const loaded = await deps.repos.feeds.loadFeedWithPrototypesById(feedId);
  if (!loaded) return 'Feed not found';
  const { feed, posProtos, negProtos } = loaded;

  let verifiedCount = 0;
  if (feed.custom_rules.length > 0) {
    const preQuery = compileFeedStreamSql({
      feed,
      positivePrototypes: posProtos,
      negativePrototypes: negProtos,
      asOfTs: new Date().toISOString(),
      refreshSeed: 0,
      limit: 50,
      offset: 0,
      forAlerts: false,
      skipCustomRules: true,
    });

    const candRes = await deps.pool.query<Record<string, any>>(
      preQuery.sql,
      preQuery.values
    );

    for (let i = 0; i < candRes.rows.length; i++) {
      ctx?.throwIfAborted();
      const item = candRes.rows[i];
      for (const rule of feed.custom_rules as CustomRule[]) {
        ctx?.throwIfAborted();
        const check = await deps.pool.query<{ verdict: string }>(
          `SELECT verdict FROM rule_verifications
           WHERE item_id = $1::bigint AND rule_hash = $2::text AND content_hash = $3::text`,
          [item.id, rule.rule_hash, item.content_hash]
        );
        if (check.rows.length > 0) continue;

        try {
          ctx?.update({
            current_step: `Evaluating AI rule (${i + 1}/${candRes.rows.length}) with ${deps.config.ollamaChatModel} for "${feed.name}"`,
            target_url: item.url ?? null,
            progress_current: i + 1,
            progress_total: candRes.rows.length,
            uses_gpu: true,
          });
          const itemDesc = `[${item.entity_type}] ${item.title}\nSummary: ${item.summary ?? ''}\nLocation: ${item.location_name ?? 'N/A'}\nPrice: ${item.is_free ? 'Free' : item.price ?? 'Unpriced'}\nTags: ${(item.tags ?? []).join(', ')}\nAttributes: ${JSON.stringify(item.attributes ?? {})}`;
          const verdictRes = await deps.ollama.verifyCustomRule({
            rulePrompt: rule.prompt,
            itemText: itemDesc,
            signal: ctx?.signal,
          });
          await deps.pool.query(
            `INSERT INTO rule_verifications (item_id, rule_hash, content_hash, verdict, reason, verified_at)
             VALUES ($1::bigint, $2::text, $3::text, $4::text, $5::text, NOW())
             ON CONFLICT (item_id, rule_hash) DO UPDATE
               SET content_hash = EXCLUDED.content_hash,
                   verdict = EXCLUDED.verdict,
                   reason = EXCLUDED.reason,
                   verified_at = NOW()`,
            [
              item.id,
              rule.rule_hash,
              item.content_hash,
              verdictRes.verdict,
              verdictRes.reason,
            ]
          );
          verifiedCount++;
        } catch (err) {
          if (isAbortError(err)) throw err;
        }
      }
    }

    if (verifiedCount > 0) {
      await deps.repos.logs.insertLog({
        stage: 'rules',
        level: 'info',
        items_in: candRes.rows.length,
        items_out: verifiedCount,
        duration_ms: Date.now() - startMs,
        message: `Verified ${verifiedCount} custom rule checks for feed ${feed.slug}`,
      });
    }
  }

  if (feed.push_notify) {
    await evaluateFeedAlerts(deps, feedId, ctx?.signal);
  }

  return `Verified ${verifiedCount} rule check(s) for ${feed.name}`;
}

export async function syncAllActiveFeedsRulesAndAlertsInternal(
  deps: WorkerDeps,
  ctx?: JobExecutionContext
): Promise<void> {
  const feeds = await deps.pool.query<{ id: number }>(
    `SELECT id FROM feeds WHERE is_active = TRUE AND (jsonb_array_length(custom_rules) > 0 OR push_notify = TRUE)`
  );
  for (const f of feeds.rows) {
    ctx?.throwIfAborted();
    await syncFeedRulesInternal(deps, f.id, ctx);
  }
}

export async function backfillTagRetroactiveInternal(
  deps: WorkerDeps,
  tag: {
    slug: string;
    name: string;
    definition: string;
    embeddingLiteral: string;
  },
  ctx: JobExecutionContext
): Promise<string> {
  const startMs = Date.now();
  try {
    const candidatesRes = await deps.pool.query<{
      id: number;
      title: string;
      summary: string | null;
    }>(`SELECT id, title, summary FROM match_items_for_tag($1::halfvec(1024), 150)`, [
      tag.embeddingLiteral,
    ]);

    const matchedIds: number[] = [];
    const totalBatches = Math.max(1, Math.ceil(candidatesRes.rows.length / 25));
    for (let i = 0; i < candidatesRes.rows.length; i += 25) {
      ctx.throwIfAborted();
      const batchIdx = Math.floor(i / 25) + 1;
      ctx.update({
        current_step: `Verifying tag #${tag.slug} batch ${batchIdx}/${totalBatches} with ${deps.config.ollamaChatModel}`,
        progress_current: batchIdx,
        progress_total: totalBatches,
        uses_gpu: true,
      });
      const batch = candidatesRes.rows.slice(i, i + 25);
      const ids = await deps.ollama.verifyTagBatch({
        tagSlug: tag.slug,
        tagName: tag.name,
        tagDefinition: tag.definition,
        candidates: batch,
        signal: ctx.signal,
      });
      matchedIds.push(...ids);
    }

    if (matchedIds.length > 0) {
      await deps.pool.query(
        `UPDATE items
         SET tags = (SELECT ARRAY(SELECT DISTINCT unnest(array_append(tags, $2::text)) ORDER BY 1))
         WHERE id = ANY($1::bigint[]) AND NOT (tags @> ARRAY[$2::text]::text[])`,
        [matchedIds, tag.slug]
      );
    }

    await syncAllActiveFeedsRulesAndAlertsInternal(deps, ctx);
    await deps.repos.logs.insertLog({
      stage: 'sync',
      level: 'info',
      items_in: candidatesRes.rows.length,
      items_out: matchedIds.length,
      duration_ms: Date.now() - startMs,
      message: `Retroactively backfilled tag "${tag.slug}" onto ${matchedIds.length} items`,
    });
    return `Tagged ${matchedIds.length} matching post(s) with #${tag.slug}`;
  } catch (err) {
    if (isAbortError(err)) throw err;
    await deps.repos.logs.insertLog({
      stage: 'sync',
      level: 'warn',
      duration_ms: Date.now() - startMs,
      message: `Tag backfill failed for ${tag.slug}: ${(err as Error).message}`,
    });
    return `Tag backfill failed: ${(err as Error).message}`;
  }
}
