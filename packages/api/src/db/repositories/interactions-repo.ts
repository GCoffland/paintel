import {
  applyCanopyVote,
  parsePgHalfvecLiteral,
  replayCanopyPrototypes,
  toPgHalfvecLiteral,
  type ReactionInput,
  type ReactionType,
  type TastePrototype,
} from '@paintel/shared';
import type { DbPoolLike } from '../pool.js';

export class InteractionsRepository {
  constructor(private readonly pool: DbPoolLike) {}

  async dismissBatch(feedId: number, itemIds: readonly number[]): Promise<number[]> {
    const uniqueIds = Array.from(
      new Set(itemIds.map((id) => Math.trunc(id)).filter((id) => id > 0))
    );
    if (uniqueIds.length === 0) return [];

    const dismissRes = await this.pool.query<{ item_id: number }>(
      `INSERT INTO feed_interactions (feed_id, item_id, reaction, is_dismissed, updated_at)
       SELECT $1::int, x::bigint, NULL::text, TRUE, NOW()
       FROM unnest($2::bigint[]) AS x
       ON CONFLICT (feed_id, item_id) DO UPDATE
         SET is_dismissed = TRUE,
             updated_at = NOW()
       WHERE feed_interactions.reaction IS NULL
       RETURNING item_id`,
      [feedId, uniqueIds]
    );
    return dismissRes.rows.map((r) => Number(r.item_id));
  }

  async applyReactionTransaction(params: {
    feedId: number;
    feedSlug: string;
    itemId: number;
    inputReaction: ReactionInput;
  }): Promise<{
    ok: true;
    feed_slug: string;
    item_id: number;
    reaction: ReactionType | null;
    is_dismissed: boolean;
    prototypes_replayed: boolean;
  }> {
    const { feedId, feedSlug, itemId, inputReaction } = params;
    const client = await this.pool.connect();
    let replayed = false;

    try {
      await client.query('BEGIN');
      await client.query('SELECT id FROM feeds WHERE id = $1::int FOR UPDATE', [feedId]);

      const prevRes = await client.query<{
        reaction: ReactionType | null;
        is_dismissed: boolean;
      }>(
        `SELECT reaction, is_dismissed FROM feed_interactions WHERE feed_id = $1::int AND item_id = $2::bigint`,
        [feedId, itemId]
      );
      const oldReaction = prevRes.rows[0]?.reaction ?? null;

      let newReaction: ReactionType | null = null;
      let newDismissed = prevRes.rows[0]?.is_dismissed ?? false;

      if (inputReaction === 'dismiss') {
        newReaction = null;
        newDismissed = true;
      } else if (inputReaction === 'clear') {
        newReaction = null;
        newDismissed = false;
      } else {
        newReaction = inputReaction;
        if (newReaction === 'nudge' || newReaction === 'like' || newReaction === 'love') {
          newDismissed = false;
        }
      }

      await client.query(
        `INSERT INTO feed_interactions (feed_id, item_id, reaction, is_dismissed, updated_at)
         VALUES ($1::int, $2::bigint, $3::text, $4::boolean, NOW())
         ON CONFLICT (feed_id, item_id) DO UPDATE
           SET reaction = EXCLUDED.reaction,
               is_dismissed = EXCLUDED.is_dismissed,
               updated_at = NOW()`,
        [feedId, itemId, newReaction, newDismissed]
      );

      const itemEmbRes = await client.query<{ emb: string | null }>(
        `SELECT embedding::text AS emb FROM items WHERE id = $1::bigint`,
        [itemId]
      );
      const itemVec = parsePgHalfvecLiteral(itemEmbRes.rows[0]?.emb);

      if (!itemVec && oldReaction === null) {
        await client.query('COMMIT');
        return {
          ok: true,
          feed_slug: feedSlug,
          item_id: itemId,
          reaction: newReaction,
          is_dismissed: newDismissed,
          prototypes_replayed: false,
        };
      }

      if (oldReaction === null && newReaction !== null && itemVec) {
        const existingProtosRes = await client.query<{
          id: number;
          polarity: number;
          vote_count: number;
          evidence_mass: number;
          max_unit: number;
          strength: number;
          proto_text: string;
          last_reinforced_at: string;
        }>(
          `SELECT id, polarity, vote_count, evidence_mass, max_unit, strength,
                  prototype::text AS proto_text, last_reinforced_at
           FROM feed_taste_prototypes
           WHERE feed_id = $1::int`,
          [feedId]
        );

        const currentProtos: TastePrototype[] = existingProtosRes.rows
          .map((r): TastePrototype | null => {
            const vec = parsePgHalfvecLiteral(r.proto_text);
            if (!vec) return null;
            return {
              id: Number(r.id),
              polarity: (Number(r.polarity) === 1 ? 1 : -1) as 1 | -1,
              vote_count: Number(r.vote_count),
              evidence_mass: Number(r.evidence_mass),
              max_unit: Number(r.max_unit),
              strength: Number(r.strength),
              prototype: vec,
              last_reinforced_at: new Date(r.last_reinforced_at).toISOString(),
            };
          })
          .filter((x): x is TastePrototype => x !== null);

        const updatedProtos = applyCanopyVote(currentProtos, {
          reaction: newReaction,
          embedding: itemVec,
          nowIso: new Date().toISOString(),
        });

        await client.query(`DELETE FROM feed_taste_prototypes WHERE feed_id = $1::int`, [feedId]);
        for (const p of updatedProtos) {
          await client.query(
            `INSERT INTO feed_taste_prototypes
               (feed_id, polarity, vote_count, evidence_mass, max_unit, strength, prototype, last_reinforced_at)
             VALUES ($1::int, $2::smallint, $3::int, $4::float8, $5::float8, $6::float8, $7::halfvec(1024), $8::timestamptz)`,
            [
              feedId,
              p.polarity,
              p.vote_count,
              p.evidence_mass,
              p.max_unit,
              p.strength,
              toPgHalfvecLiteral(p.prototype),
              p.last_reinforced_at,
            ]
          );
        }
      } else if (oldReaction !== null && oldReaction !== newReaction) {
        replayed = true;
        await client.query(`DELETE FROM feed_taste_prototypes WHERE feed_id = $1::int`, [feedId]);

        const histRes = await client.query<{
          reaction: ReactionType;
          updated_at: string;
          emb: string;
        }>(
          `SELECT fi.reaction, fi.updated_at, i.embedding::text AS emb
           FROM feed_interactions fi
           JOIN items i ON i.id = fi.item_id
           WHERE fi.feed_id = $1::int
             AND fi.reaction IS NOT NULL
             AND i.embedding IS NOT NULL
           ORDER BY fi.updated_at ASC, fi.item_id ASC`,
          [feedId]
        );

        const history = histRes.rows
          .map((h) => {
            const vec = parsePgHalfvecLiteral(h.emb);
            if (!vec) return null;
            return {
              reaction: h.reaction,
              embedding: vec,
              updatedAt: new Date(h.updated_at).toISOString(),
            };
          })
          .filter((x): x is NonNullable<typeof x> => x !== null);

        const replayedProtos = replayCanopyPrototypes(history);
        for (const p of replayedProtos) {
          await client.query(
            `INSERT INTO feed_taste_prototypes
               (feed_id, polarity, vote_count, evidence_mass, max_unit, strength, prototype, last_reinforced_at)
             VALUES ($1::int, $2::smallint, $3::int, $4::float8, $5::float8, $6::float8, $7::halfvec(1024), $8::timestamptz)`,
            [
              feedId,
              p.polarity,
              p.vote_count,
              p.evidence_mass,
              p.max_unit,
              p.strength,
              toPgHalfvecLiteral(p.prototype),
              p.last_reinforced_at,
            ]
          );
        }
      }

      await client.query('COMMIT');
      return {
        ok: true,
        feed_slug: feedSlug,
        item_id: itemId,
        reaction: newReaction,
        is_dismissed: newDismissed,
        prototypes_replayed: replayed,
      };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }
}
