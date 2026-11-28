import type { Context } from 'hono';
import type { Env } from '../types';
import { validationError } from '../utils/errors';

/** Read-only sampler: no AI, archive reads, user profile or read-state writes. */
export async function handleDiscover(c: Context<{ Bindings: Env }>) {
  const body = await c.req.json<{ exclude?: unknown }>();
  const exclude = body.exclude ?? [];
  if (!Array.isArray(exclude) || exclude.length > 500
    || exclude.some(id => typeof id !== 'string' || id.length > 128)) throw validationError('Invalid exclude list');
  let articles = await sample(c.env.DB, exclude);
  // Once unseen articles run out, fill the batch from older session picks.
  // Never duplicate an article within one batch.
  if (articles.length < 10 && exclude.length) {
    const fill = await sample(c.env.DB, articles.map(a => a.id));
    articles = articles.concat(fill.slice(0, 10 - articles.length));
  }
  // Only hydrate the ten chosen cards. Candidate pools carry IDs/read state only.
  // This avoids transferring/parsing up to 200 long titles per sampling pass.
  const ids = articles.map(a => a.id);
  const details = ids.length ? await c.env.DB.prepare(`SELECT a.id, a.title, s.title AS feed_title
    FROM articles a JOIN subscriptions s ON s.id = a.subscription_id
    WHERE a.id IN (SELECT value FROM json_each(?))`).bind(JSON.stringify(ids))
    .all<{ id: string; title: string; feed_title: string }>() : { results: [] };
  const byId = new Map(details.results.map(row => [row.id, row]));
  return c.json({ articles: articles.filter(a => byId.has(a.id)).map(a => ({ ...a,
    title: byId.get(a.id)!.title, feedTitle: byId.get(a.id)!.feed_title })) });
}

async function sample(db: D1Database, exclude: string[]) {
  const excluded = JSON.stringify(exclude);
  // One bounded result set, instead of repeating the 500-ID exclusion list in
  // up to twenty separate D1 queries. Ranking runs in D1, not Worker JS.
  const rows = await db.prepare(`WITH sources AS (
    SELECT subscription_id, MIN(is_read) AS read_priority, RANDOM() AS lottery FROM articles
    WHERE id NOT IN (SELECT value FROM json_each(?)) GROUP BY subscription_id
    ORDER BY read_priority, lottery LIMIT 20
  ), ranked AS (
    SELECT a.id, a.subscription_id, a.is_read, sources.read_priority, sources.lottery,
      ROW_NUMBER() OVER (PARTITION BY a.subscription_id ORDER BY a.is_read, RANDOM()) AS rank
    FROM articles a JOIN sources ON sources.subscription_id = a.subscription_id
    JOIN subscriptions s ON s.id = a.subscription_id
    WHERE a.id NOT IN (SELECT value FROM json_each(?))
  ) SELECT id, subscription_id, is_read FROM ranked WHERE rank <= 10 ORDER BY read_priority, lottery, rank`)
    .bind(excluded, excluded).all<{ id: string; subscription_id: string; is_read: number }>();
  const bySource = new Map<string, typeof rows.results>();
  for (const row of rows.results) {
    const pool = bySource.get(row.subscription_id) ?? [];
    pool.push(row); bySource.set(row.subscription_id, pool);
  }
  const pools = [...bySource.values()].map(results => ({ results }));
  const articles: Array<{ id: string; subscriptionId: string; isRead: boolean }> = [];
  // Round robin in two passes: all available unread candidates before read ones.
  for (const read of [0, 1]) {
    const queues = pools.map(pool => pool.results.filter(row => row.is_read === read));
    while (articles.length < 10 && queues.some(queue => queue.length)) {
      for (const queue of queues) {
        const row = queue.shift();
        if (row) articles.push({ id: String(row.id), subscriptionId: String(row.subscription_id),
          isRead: row.is_read === 1 });
        if (articles.length === 10) break;
      }
    }
  }
  return articles;
}
