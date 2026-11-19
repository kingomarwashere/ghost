import { Hono } from 'hono';
import type { Env, Report } from '../types';

const reports = new Hono<{ Bindings: Env }>();

const DENY_THRESHOLD = 3; // auto-remove after 3 more denies than confirms

// Freshness is confidence-based, not a flat clock. Each type gets a base lifetime;
// every "still there" confirmation (direct or via a nearby re-report) pushes the
// expiry out, so a cop people keep seeing stays on the map while a one-off nobody
// re-confirms fades. This is what makes Waze's data feel alive.
const TTL_BY_TYPE: Record<string, number> = {
  police: 90 * 60 * 1000,
  speed_trap: 90 * 60 * 1000,
  accident: 3 * 60 * 60 * 1000,
  hazard: 2 * 60 * 60 * 1000,
  roadwork: 12 * 60 * 60 * 1000,
  closure: 12 * 60 * 60 * 1000,
  traffic: 45 * 60 * 1000,
  weather: 90 * 60 * 1000,
  blocked_lane: 2 * 60 * 60 * 1000,
};
const DEFAULT_TTL_MS = 2 * 60 * 60 * 1000;
const CONFIRM_EXTEND_MS = 30 * 60 * 1000; // each confirmation keeps it alive +30 min…
const MAX_LIFE_MS = 6 * 60 * 60 * 1000; // …but never more than 6 h total
const DEDUP_RADIUS_DEG = 0.00055; // ~60 m — a re-report this close = a confirmation
const DEDUP_WINDOW_MS = 20 * 60 * 1000; // only merge into a sighting seen this recently

const ttlFor = (type: string) => TTL_BY_TYPE[type] ?? DEFAULT_TTL_MS;

function nanoid(): string {
  return crypto.randomUUID().replace(/-/g, '').slice(0, 16);
}

async function reporterHash(req: Request): Promise<string> {
  const ip = req.headers.get('CF-Connecting-IP') ?? 'unknown';
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(ip + 'radar-salt'));
  return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('').slice(0, 16);
}

// GET /api/reports?swlat=&swlng=&nelat=&nelng=
reports.get('/', async (c) => {
  const { swlat, swlng, nelat, nelng } = c.req.query();
  if (!swlat || !swlng || !nelat || !nelng) {
    return c.json({ error: 'bounds required: swlat, swlng, nelat, nelng' }, 400);
  }

  const now = Date.now();
  const rows = await c.env.DB.prepare(`
    SELECT id, lat, lng, type, description, confirms, denies, created_at, expires_at
    FROM reports
    WHERE lat BETWEEN ? AND ?
      AND lng BETWEEN ? AND ?
      AND expires_at > ?
      AND (denies - confirms) < ?
    ORDER BY created_at DESC
    LIMIT 200
  `).bind(
    parseFloat(swlat), parseFloat(nelat),
    parseFloat(swlng), parseFloat(nelng),
    now, DENY_THRESHOLD
  ).all<Report>();

  return c.json(rows.results);
});

// POST /api/reports
reports.post('/', async (c) => {
  const body = await c.req.json<Partial<Report>>();
  const { lat, lng, type = 'police', description } = body;

  if (lat == null || lng == null) return c.json({ error: 'lat and lng required' }, 400);
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return c.json({ error: 'invalid coordinates' }, 400);

  const validTypes = ['police', 'speed_trap', 'accident', 'hazard', 'traffic', 'closure', 'roadwork', 'weather', 'blocked_lane'];
  if (!validTypes.includes(type)) return c.json({ error: 'invalid type' }, 400);

  const hash = await reporterHash(c.req.raw);
  const now = Date.now();

  // Dedup: a fresh same-type sighting within ~60 m of an existing live pin is a
  // CONFIRMATION, not a duplicate — merge it in (bump confirms + extend life) so
  // two drivers reporting the same cop produce one trusted pin, not two.
  const near = await c.env.DB.prepare(`
    SELECT id FROM reports
    WHERE type = ? AND expires_at > ? AND created_at > ?
      AND lat BETWEEN ? AND ? AND lng BETWEEN ? AND ?
    ORDER BY (ABS(lat - ?) + ABS(lng - ?)) ASC
    LIMIT 1
  `).bind(
    type, now, now - DEDUP_WINDOW_MS,
    lat - DEDUP_RADIUS_DEG, lat + DEDUP_RADIUS_DEG,
    lng - DEDUP_RADIUS_DEG, lng + DEDUP_RADIUS_DEG,
    lat, lng,
  ).first<{ id: string }>();

  if (near) {
    await c.env.DB.prepare(`
      UPDATE reports
      SET confirms = confirms + 1,
          expires_at = MIN(created_at + ?, MAX(expires_at, ?))
      WHERE id = ?
    `).bind(MAX_LIFE_MS, now + CONFIRM_EXTEND_MS, near.id).run();
    return c.json({ id: near.id, merged: true }, 200);
  }

  // Rate limit only genuinely new reports (merges above don't count).
  const recent = await c.env.DB.prepare(`
    SELECT COUNT(*) as cnt FROM reports
    WHERE reporter_hash = ? AND created_at > ?
  `).bind(hash, now - 5 * 60 * 1000).first<{ cnt: number }>();

  if (recent && recent.cnt >= 3) return c.json({ error: 'too many reports, slow down' }, 429);

  const id = nanoid();
  const histId = nanoid();
  const expires = now + ttlFor(type);

  await c.env.DB.batch([
    c.env.DB.prepare(`
      INSERT INTO reports (id, lat, lng, type, description, confirms, denies, created_at, expires_at, reporter_hash)
      VALUES (?, ?, ?, ?, ?, 0, 0, ?, ?, ?)
    `).bind(id, lat, lng, type, description ?? null, now, expires, hash),
    c.env.DB.prepare(`
      INSERT INTO report_history (id, lat, lng, type, created_at)
      VALUES (?, ?, ?, ?, ?)
    `).bind(histId, lat, lng, type, now),
  ]);

  return c.json({ id, expires_at: expires }, 201);
});

// GET /api/pigs — all active police reports across NSW
reports.get('/pigs', async (c) => {
  const now = Date.now();
  const rows = await c.env.DB.prepare(`
    SELECT id, lat, lng, description, created_at, expires_at, confirms, denies
    FROM reports
    WHERE type = 'police'
      AND expires_at > ?
      AND (denies - confirms) < 3
      AND lat BETWEEN -37.51 AND -28.15
      AND lng BETWEEN 140.99 AND 153.64
    ORDER BY created_at DESC
    LIMIT 1000
  `).bind(now).all<Report>();
  return c.json(rows.results);
});

// POST /api/reports/:id/confirm — "still there" keeps it alive (+30 min, capped 6 h).
reports.post('/:id/confirm', async (c) => {
  const { id } = c.req.param();
  const now = Date.now();
  const result = await c.env.DB.prepare(
    `UPDATE reports
     SET confirms = confirms + 1,
         expires_at = MIN(created_at + ?, MAX(expires_at, ?))
     WHERE id = ? AND expires_at > ?`
  ).bind(MAX_LIFE_MS, now + CONFIRM_EXTEND_MS, id, now).run();

  if (!result.meta.changes) return c.json({ error: 'report not found or expired' }, 404);
  return c.json({ ok: true });
});

// POST /api/reports/:id/deny
reports.post('/:id/deny', async (c) => {
  const { id } = c.req.param();
  const result = await c.env.DB.prepare(
    'UPDATE reports SET denies = denies + 1 WHERE id = ? AND expires_at > ?'
  ).bind(id, Date.now()).run();

  if (!result.meta.changes) return c.json({ error: 'report not found or expired' }, 404);
  return c.json({ ok: true });
});

export default reports;
