import type { DbPoolLike } from '../pool.js';

export class TagsRepository {
  constructor(private readonly pool: DbPoolLike) {}

  async listAllowedTagDefinitions(): Promise<Array<{ slug: string; definition: string }>> {
    const res = await this.pool.query<{ slug: string; definition: string }>(
      `SELECT slug, definition FROM tags ORDER BY slug ASC`
    );
    return res.rows;
  }

  async listTagsWithCounts() {
    const res = await this.pool.query(
      `SELECT
         t.slug, t.name, t.definition, t.created_at,
         (t.tag_embedding IS NOT NULL) AS has_embedding,
         (SELECT COUNT(*)::int FROM items i WHERE (i.expires_at IS NULL OR i.expires_at > NOW()) AND i.tags @> ARRAY[t.slug]::text[]) AS item_count
       FROM tags t
       ORDER BY t.slug ASC`
    );
    return res.rows.map((r) => ({
      slug: String(r.slug),
      name: String(r.name),
      definition: String(r.definition),
      has_embedding: Boolean(r.has_embedding),
      item_count: Number(r.item_count ?? 0),
      created_at: new Date(r.created_at).toISOString(),
    }));
  }

  async upsertTag(params: {
    slug: string;
    name: string;
    definition: string;
    embeddingLiteral: string | null;
  }) {
    const res = await this.pool.query(
      `INSERT INTO tags (slug, name, definition, tag_embedding)
       VALUES ($1::text, $2::text, $3::text, $4::halfvec(1024))
       ON CONFLICT (slug) DO UPDATE
         SET name = EXCLUDED.name,
             definition = EXCLUDED.definition,
             tag_embedding = COALESCE(EXCLUDED.tag_embedding, tags.tag_embedding)
       RETURNING slug, name, definition, (tag_embedding IS NOT NULL) AS has_embedding, created_at`,
      [params.slug, params.name, params.definition, params.embeddingLiteral]
    );
    const r = res.rows[0];
    return {
      slug: String(r.slug),
      name: String(r.name),
      definition: String(r.definition),
      has_embedding: Boolean(r.has_embedding),
      item_count: 0,
      created_at: new Date(r.created_at).toISOString(),
    };
  }

  async deleteTagAndCleanReferences(slug: string): Promise<boolean> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const del = await client.query(`DELETE FROM tags WHERE slug = $1::text RETURNING slug`, [
        slug,
      ]);
      if (del.rows.length === 0) {
        await client.query('ROLLBACK');
        return false;
      }

      await client.query(
        `UPDATE feeds
         SET require_all_tags = array_remove(require_all_tags, $1::text),
             require_any_tags = array_remove(require_any_tags, $1::text),
             exclude_tags = array_remove(exclude_tags, $1::text)
         WHERE require_all_tags @> ARRAY[$1::text]::text[]
            OR require_any_tags @> ARRAY[$1::text]::text[]
            OR exclude_tags @> ARRAY[$1::text]::text[]`,
        [slug]
      );
      await client.query(
        `UPDATE sources
         SET auto_tags = array_remove(auto_tags, $1::text)
         WHERE auto_tags @> ARRAY[$1::text]::text[]`,
        [slug]
      );
      await client.query(
        `UPDATE items
         SET tags = array_remove(tags, $1::text)
         WHERE tags @> ARRAY[$1::text]::text[]`,
        [slug]
      );

      await client.query('COMMIT');
      return true;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async matchTagsByCosine(
    embeddingLiteral: string,
    minCosineSimilarity = 0.62
  ): Promise<string[]> {
    try {
      const res = await this.pool.query<{ slug: string }>(
        `SELECT slug
         FROM tags
         WHERE tag_embedding IS NOT NULL
           AND (1.0 - (tag_embedding <=> $1::halfvec(1024))) >= $2::float8
         ORDER BY (tag_embedding <=> $1::halfvec(1024)) ASC
         LIMIT 6`,
        [embeddingLiteral, minCosineSimilarity]
      );
      return res.rows.map((r) => String(r.slug));
    } catch {
      return [];
    }
  }
}
