import type { DbPoolLike } from '../pool.js';

export class BookmarksRepository {
  constructor(private readonly pool: DbPoolLike) {}

  async listBookmarks(folder: string | null = null) {
    const res = await this.pool.query<Record<string, any>>(
      `SELECT
         b.item_id, b.folder, b.note, b.created_at,
         i.entity_type, i.title, i.summary, i.url, i.image_url,
         i.starts_at, i.location_name, i.price, i.is_free, i.tags, i.attributes
       FROM bookmarks b
       JOIN items i ON i.id = b.item_id
       WHERE ($1::text IS NULL OR b.folder = $1::text)
       ORDER BY b.created_at DESC`,
      [folder]
    );
    return res.rows.map((r) => ({
      item_id: Number(r.item_id),
      folder: String(r.folder),
      note: r.note ?? null,
      created_at: new Date(r.created_at).toISOString(),
      entity_type: r.entity_type,
      title: String(r.title),
      summary: r.entity_type === 'media' ? null : r.summary ?? null,
      url: String(r.url),
      image_url: r.image_url ?? null,
      starts_at: r.starts_at ? new Date(r.starts_at).toISOString() : null,
      location_name: r.location_name ?? null,
      price: r.price !== null && r.price !== undefined ? Number(r.price) : null,
      is_free: Boolean(r.is_free),
      tags: Array.isArray(r.tags) ? r.tags : [],
      attributes: r.attributes ?? {},
    }));
  }

  async upsertBookmark(itemId: number, folder: string, note: string | null) {
    await this.pool.query(
      `INSERT INTO bookmarks (item_id, folder, note)
       VALUES ($1::bigint, $2::text, $3::text)
       ON CONFLICT (item_id) DO UPDATE
         SET folder = EXCLUDED.folder,
             note = EXCLUDED.note`,
      [itemId, folder, note]
    );
    return { item_id: itemId, folder, note };
  }

  async patchBookmark(params: {
    itemId: number;
    folder: string | null;
    hasNoteField: boolean;
    note: string | null;
  }) {
    const res = await this.pool.query(
      `UPDATE bookmarks
       SET folder = COALESCE($2::text, folder),
           note = CASE WHEN $3::boolean THEN $4::text ELSE note END
       WHERE item_id = $1::bigint
       RETURNING item_id, folder, note`,
      [params.itemId, params.folder, params.hasNoteField, params.note]
    );
    if (res.rows.length === 0) return null;
    return {
      item_id: Number(res.rows[0].item_id),
      folder: String(res.rows[0].folder),
      note: res.rows[0].note ?? null,
    };
  }

  async deleteBookmark(itemId: number): Promise<void> {
    await this.pool.query(`DELETE FROM bookmarks WHERE item_id = $1::bigint`, [itemId]);
  }
}
