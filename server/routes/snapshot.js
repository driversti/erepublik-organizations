import { Router } from 'express';
import crypto from 'crypto';
import { getDb } from '../db.js';

const router = Router();

const WINDOW_MS = 60_000;
const MAX_ATTEMPTS = 5;
const attempts = new Map(); // ip -> number[] (timestamps)

function rateLimited(ip) {
  const now = Date.now();
  const recent = (attempts.get(ip) || []).filter((t) => now - t < WINDOW_MS);
  recent.push(now);
  attempts.set(ip, recent);
  return recent.length > MAX_ATTEMPTS;
}

function constantTimeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

router.post('/snapshot/run', async (req, res) => {
  const password = process.env.SNAPSHOT_PASSWORD;
  if (!password) return res.status(503).json({ error: 'feature disabled' });

  if (rateLimited(req.ip)) return res.status(429).json({ error: 'too many attempts' });

  const provided = req.body?.password ?? '';
  if (!constantTimeEqual(provided, password)) {
    return res.status(401).json({ error: 'invalid password' });
  }

  try {
    const r = await fetch(`${process.env.CRAWLER_URL}/run`, {
      method: 'POST',
      headers: { 'X-Crawler-Token': process.env.CRAWLER_TOKEN || '' },
    });
    if (r.status === 401) return res.status(502).json({ error: 'crawler auth misconfigured' });
    const body = await r.json().catch(() => ({}));
    return res.status(r.status).json(body);
  } catch (e) {
    return res.status(502).json({ error: 'crawler unreachable' });
  }
});

router.get('/snapshot/status', (_req, res) => {
  try {
    const row = getDb().prepare('SELECT * FROM snapshots ORDER BY id DESC LIMIT 1').get();
    res.json(row || null);
  } catch (e) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

export default router;
