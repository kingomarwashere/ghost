// ─── LIVE TRIP SHARING ───────────────────────────────────────────────────────
// Share a live link to your drive: friends watch your position + ETA move on a map
// in real time, and get an "arrived" state when you make it. D1-backed, polled by
// the viewer page (public/trip.html). Schema is created lazily (no manual migration).

import { Hono } from 'hono';
import type { Env } from '../types';

const trips = new Hono<{ Bindings: Env }>();

// URL-safe, unambiguous token — long enough to be unguessable in a share link.
const TOK_CHARS = 'abcdefghijkmnpqrstuvwxyz23456789';
const mkToken = () => Array.from({ length: 10 }, () => TOK_CHARS[Math.floor(Math.random() * TOK_CHARS.length)]).join('');

const MAX_AGE_MS = 3 * 60 * 60 * 1000;   // a share link is good for 3h
const ENDED_LINGER_MS = 15 * 60 * 1000;  // keep showing an arrived/ended trip 15 min
const STALE_MS = 60 * 1000;              // no ping in 60s → viewer shows "signal lost"

let _schemaReady = false;
async function ensureSchema(db: Env['DB']) {
  if (_schemaReady) return;
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS live_trips (
        token TEXT PRIMARY KEY, name TEXT,
        dest_lat REAL, dest_lng REAL, dest_name TEXT,
        lat REAL, lng REAL, bearing REAL,
        eta_s INTEGER, remaining_m INTEGER,
        status TEXT DEFAULT 'active',
        created_at INTEGER, updated_at INTEGER)`,
    )
    .run();
  _schemaReady = true;
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

// POST /api/trip — start sharing; returns the share token + link.
trips.post('/', async (c) => {
  await ensureSchema(c.env.DB);
  const b = await c.req.json().catch(() => ({} as any));
  if (num(b.lat) == null || num(b.lng) == null) return c.json({ error: 'lat/lng required' }, 400);
  const token = mkToken();
  const now = Date.now();
  await c.env.DB.prepare(
    `INSERT INTO live_trips
       (token, name, dest_lat, dest_lng, dest_name, lat, lng, bearing, eta_s, remaining_m, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
  )
    .bind(
      token,
      (b.name ?? '').toString().slice(0, 24),
      num(b.dest_lat), num(b.dest_lng), (b.dest_name ?? '').toString().slice(0, 80),
      num(b.lat), num(b.lng), num(b.bearing),
      num(b.eta_s), num(b.remaining_m),
      now, now,
    )
    .run();
  const origin = new URL(c.req.url).origin;
  return c.json({ token, url: `${origin}/trip?t=${token}` }, 201);
});

// POST /api/trip/:token/ping — push my live position/ETA (called every few seconds).
trips.post('/:token/ping', async (c) => {
  await ensureSchema(c.env.DB);
  const token = c.req.param('token');
  const b = await c.req.json().catch(() => ({} as any));
  const now = Date.now();
  const status = b.status === 'arrived' || b.status === 'ended' ? b.status : 'active';
  const res = await c.env.DB.prepare(
    `UPDATE live_trips
       SET lat=?, lng=?, bearing=?, eta_s=?, remaining_m=?, status=?, updated_at=?
     WHERE token=? AND created_at > ?`,
  )
    .bind(num(b.lat), num(b.lng), num(b.bearing), num(b.eta_s), num(b.remaining_m), status, now, token, now - MAX_AGE_MS)
    .run();
  if (!res.meta.changes) return c.json({ error: 'trip not found or expired' }, 404);
  return c.json({ ok: true });
});

// POST /api/trip/:token/end — mark the drive finished.
trips.post('/:token/end', async (c) => {
  await ensureSchema(c.env.DB);
  const token = c.req.param('token');
  const b = await c.req.json().catch(() => ({} as any));
  const status = b.status === 'arrived' ? 'arrived' : 'ended';
  await c.env.DB.prepare(`UPDATE live_trips SET status=?, updated_at=? WHERE token=?`)
    .bind(status, Date.now(), token)
    .run();
  return c.json({ ok: true });
});

// GET /api/trip/:token — viewer polls this for the live state.
trips.get('/:token', async (c) => {
  await ensureSchema(c.env.DB);
  const token = c.req.param('token');
  const now = Date.now();
  const t = await c.env.DB.prepare(`SELECT * FROM live_trips WHERE token=?`).bind(token).first<any>();
  if (!t) return c.json({ error: 'not found' }, 404);
  if (now - t.created_at > MAX_AGE_MS) return c.json({ error: 'expired' }, 404);
  if (t.status !== 'active' && now - t.updated_at > ENDED_LINGER_MS) return c.json({ error: 'ended' }, 404);
  return c.json({
    status: t.status,
    name: t.name || null,
    dest: t.dest_lat != null ? { lat: t.dest_lat, lng: t.dest_lng, name: t.dest_name || null } : null,
    lat: t.lat, lng: t.lng, bearing: t.bearing,
    eta_s: t.eta_s, remaining_m: t.remaining_m,
    updated_at: t.updated_at,
    stale: now - t.updated_at > STALE_MS,
  });
});

export default trips;
