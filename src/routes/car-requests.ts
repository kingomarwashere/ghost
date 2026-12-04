import { Hono } from 'hono';
import type { Env } from '../types';
import { getUser } from './auth';

// Users request cars they'd like added to the fleet → shown in the admin page.
const carRequests = new Hono<{ Bindings: Env }>();

// POST /api/car-requests  { car_name, color?, notes? }  — works anonymously;
// attaches user_id when a valid Bearer token is present.
carRequests.post('/', async (c) => {
  const b = await c.req.json().catch(() => null) as any;
  const car_name = String(b?.car_name ?? '').trim().slice(0, 100);
  if (!car_name) return c.json({ error: 'car name required' }, 400);
  const color = b?.color ? String(b.color).trim().slice(0, 40) : null;
  const notes = b?.notes ? String(b.notes).trim().slice(0, 500) : null;

  let userId: string | null = null;
  const token = c.req.header('Authorization')?.replace('Bearer ', '');
  if (token) { const u = await getUser(c.env.DB, token) as { id: string } | null; userId = u?.id ?? null; }

  const id = crypto.randomUUID().replace(/-/g, '').slice(0, 16);
  const now = Date.now();

  // Optional reference photo (data URL) → R2 under car-requests/<id>.
  let photoKey: string | null = null;
  const photo = typeof b?.photo === 'string' ? b.photo : '';
  const m = photo.match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/);
  if (m && c.env.PHOTOS) {
    try {
      const bytes = Uint8Array.from(atob(m[2]), (ch) => ch.charCodeAt(0));
      if (bytes.length > 0 && bytes.length <= 4_000_000) { // ≤4MB
        photoKey = `car-requests/${id}`;
        await c.env.PHOTOS.put(photoKey, bytes, { httpMetadata: { contentType: m[1] } });
      }
    } catch { /* bad image → just skip it, still save the request */ }
  }

  await c.env.DB.prepare(
    'INSERT INTO car_requests (id, user_id, car_name, color, notes, photo_key, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).bind(id, userId, car_name, color, notes, photoKey, 'pending', now, now).run();

  return c.json({ ok: true, id, photo: !!photoKey }, 201);
});

// GET /api/car-requests/photo/:id — serve a request's reference photo from R2.
carRequests.get('/photo/:id', async (c) => {
  const id = c.req.param('id').replace(/[^a-f0-9]/gi, '').slice(0, 16);
  const obj = await c.env.PHOTOS?.get(`car-requests/${id}`);
  if (!obj) return c.notFound();
  const h = new Headers();
  h.set('Content-Type', obj.httpMetadata?.contentType || 'image/jpeg');
  h.set('Cache-Control', 'public, max-age=86400');
  return new Response(obj.body, { headers: h });
});

export default carRequests;
