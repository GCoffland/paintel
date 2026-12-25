import { compileFeedStreamSql } from '../services/feed-sql.js';
import type { WorkerDeps } from './types.js';

export async function evaluateFeedAlerts(
  deps: WorkerDeps,
  feedId: number,
  signal?: AbortSignal
): Promise<void> {
  const loaded = await deps.repos.feeds.loadFeedWithPrototypesById(feedId);
  if (!loaded || !loaded.feed.push_notify) return;

  const alertSql = compileFeedStreamSql({
    feed: loaded.feed,
    positivePrototypes: loaded.posProtos,
    negativePrototypes: loaded.negProtos,
    asOfTs: new Date().toISOString(),
    refreshSeed: 0,
    limit: 25,
    offset: 0,
    forAlerts: true,
  });

  const matches = await deps.pool.query<Record<string, any>>(
    alertSql.sql,
    alertSql.values
  );

  let sent = 0;
  for (const row of matches.rows) {
    const probPct = Math.round(Number(row.probability) * 100);
    const isPriceDrop =
      row.notified_at !== null &&
      row.entity_type === 'listing' &&
      row.eff_price !== null;
    const titlePrefix = isPriceDrop ? `[Price Drop -> $${row.eff_price}]` : `[${probPct}%]`;

    const delivered = await deps.ntfy.sendAlert(
      {
        title: `${titlePrefix} ${loaded.feed.name}: ${row.title}`,
        message: row.summary || row.location_name || row.url,
        clickUrl: row.url,
        tags: row.tags ?? [],
      },
      signal
    );

    if (delivered || !deps.config.ntfyUrl) {
      await deps.pool.query(
        `INSERT INTO feed_interactions (feed_id, item_id, notified_at, notified_price, updated_at)
         VALUES ($1::int, $2::bigint, NOW(), $3::numeric, NOW())
         ON CONFLICT (feed_id, item_id) DO UPDATE
           SET notified_at = NOW(),
               notified_price = EXCLUDED.notified_price,
               updated_at = NOW()`,
        [feedId, row.id, row.eff_price]
      );
      if (delivered) sent++;
    }
  }

  if (sent > 0) {
    await deps.repos.logs.insertLog({
      stage: 'alerts',
      level: 'info',
      items_in: matches.rows.length,
      items_out: sent,
      message: `Sent ${sent} ntfy push alerts for feed ${loaded.feed.slug}`,
    });
  }
}
