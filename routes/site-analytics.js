/**
 * Landing-site visitor analytics (gogrowsmart.com).
 *
 * The landing page sends a small heartbeat every 30s while a tab is open and
 * visible, plus a "leave" ping when the tab closes. From that we know:
 *   - unique visitors (one anonymous random id per browser)
 *   - total visits    (one per browser tab session)
 *   - live visitors   (sessions that checked in within LIVE_WINDOW_SECONDS)
 *
 * Public:  POST /api/site-analytics/heartbeat
 *          POST /api/site-analytics/leave
 * Admin:   GET  /api/admin/site-analytics
 *
 * Pings are sent as text/plain so browsers skip the CORS preflight and
 * navigator.sendBeacon works on tab close.
 */
const express = require('express');
const mongoose = require('mongoose');
const verifyToken = require('../utils/verifyToken');
const SiteHistory = require('../models/SiteHistory');

const router = express.Router();

const LIVE_WINDOW_SECONDS = 75; // heartbeat is every 30s, so this tolerates one missed beat
const MIN_WRITE_INTERVAL_MS = 10 * 1000; // ignore pings from the same session faster than this
const SESSION_TTL_SECONDS = 2 * 24 * 60 * 60; // old sessions are auto-deleted by MongoDB
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000; // "today" is counted in India time

const ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;
const BOT_PATTERN = /bot|crawl|spider|slurp|headless|lighthouse|pingdom|uptime|monitor|preview|facebookexternalhit|curl|wget|python|axios|node-fetch/i;

// ---------- Models ----------

const SiteVisitorSchema = new mongoose.Schema(
  {
    visitorId: { type: String, required: true, unique: true },
    firstSeen: { type: Date, required: true },
    lastSeen: { type: Date, required: true, index: true },
    visits: { type: Number, default: 0 },
  },
  { versionKey: false }
);

const SiteSessionSchema = new mongoose.Schema(
  {
    sessionId: { type: String, required: true, unique: true },
    visitorId: { type: String, required: true },
    startedAt: { type: Date, required: true },
    lastSeen: { type: Date, required: true },
    path: { type: String, default: '/' },
  },
  { versionKey: false }
);
// Doubles as the index for the "live now" query and the auto-cleanup TTL.
SiteSessionSchema.index({ lastSeen: 1 }, { expireAfterSeconds: SESSION_TTL_SECONDS });

const SiteVisitor = mongoose.models.SiteVisitor || mongoose.model('SiteVisitor', SiteVisitorSchema);
const SiteSession = mongoose.models.SiteSession || mongoose.model('SiteSession', SiteSessionSchema);

// ---------- Helpers ----------

// Remembers when each session last wrote, so a misbehaving client can't hammer the DB.
const lastWrite = new Map();
const cleanup = setInterval(() => {
  const cutoff = Date.now() - LIVE_WINDOW_SECONDS * 1000;
  for (const [id, t] of lastWrite) if (t < cutoff) lastWrite.delete(id);
}, 60 * 1000);
cleanup.unref?.();

const textBody = express.text({ type: ['text/plain', 'application/json'], limit: '2kb' });

function parsePing(req) {
  let data = req.body;
  if (typeof data === 'string') {
    try {
      data = JSON.parse(data);
    } catch {
      return null;
    }
  }
  if (!data || typeof data !== 'object') return null;

  const { visitorId, sessionId } = data;
  if (!ID_PATTERN.test(String(visitorId)) || !ID_PATTERN.test(String(sessionId))) return null;

  const path = typeof data.path === 'string' ? data.path.slice(0, 200) : '/';
  return { visitorId, sessionId, path };
}

function isBot(req) {
  return BOT_PATTERN.test(req.get('user-agent') || '');
}

function startOfTodayIST(now = Date.now()) {
  const istNow = now + IST_OFFSET_MS;
  return new Date(istNow - (istNow % 86400000) - IST_OFFSET_MS);
}

function requireAdmin(req, res, next) {
  const role = req.user && req.user.role;
  if (role !== 'admin' && role !== 'superadmin' && role !== 'moderator') {
    return res.status(403).json({ success: false, message: 'Access denied' });
  }
  next();
}

// ---------- Public endpoints (called by the landing page) ----------

router.post('/site-analytics/heartbeat', textBody, async (req, res) => {
  // Always answer quickly; analytics must never affect the visitor.
  const ping = parsePing(req);
  if (!ping || isBot(req)) return res.status(204).end();

  const nowMs = Date.now();
  const prev = lastWrite.get(ping.sessionId);
  if (prev && nowMs - prev < MIN_WRITE_INTERVAL_MS) return res.status(204).end();
  lastWrite.set(ping.sessionId, nowMs);

  try {
    const now = new Date(nowMs);
    const result = await SiteSession.updateOne(
      { sessionId: ping.sessionId },
      {
        $set: { lastSeen: now, path: ping.path },
        $setOnInsert: { visitorId: ping.visitorId, startedAt: now },
      },
      { upsert: true }
    );
    const isNewSession = result.upsertedCount > 0;

    await SiteVisitor.updateOne(
      { visitorId: ping.visitorId },
      {
        $set: { lastSeen: now },
        $setOnInsert: { firstSeen: now },
        $inc: { visits: isNewSession ? 1 : 0 },
      },
      { upsert: true }
    );
  } catch (err) {
    // Duplicate-key races between two near-simultaneous first pings are harmless.
    if (err && err.code !== 11000) console.error('[site-analytics] heartbeat failed:', err.message);
  }
  res.status(204).end();
});

router.post('/site-analytics/leave', textBody, async (req, res) => {
  const ping = parsePing(req);
  if (!ping) return res.status(204).end();
  lastWrite.delete(ping.sessionId);
  try {
    // Push lastSeen just outside the live window so the visitor stops counting as live right away.
    const gone = new Date(Date.now() - (LIVE_WINDOW_SECONDS + 1) * 1000);
    await SiteSession.updateOne({ sessionId: ping.sessionId }, { $set: { lastSeen: gone } });
  } catch (err) {
    console.error('[site-analytics] leave failed:', err.message);
  }
  res.status(204).end();
});

// ---------- Admin endpoint (called by the dashboard) ----------

router.get('/admin/site-analytics', verifyToken, requireAdmin, async (req, res) => {
  try {
    const now = Date.now();
    const liveSince = new Date(now - LIVE_WINDOW_SECONDS * 1000);

    const [trackedVisitors, visitorsToday, liveVisitorIds, visitsAgg, firstVisitor, history] = await Promise.all([
      SiteVisitor.estimatedDocumentCount(),
      SiteVisitor.countDocuments({ lastSeen: { $gte: startOfTodayIST(now) } }),
      // Count people, not tabs: one visitor with two open tabs is one live person.
      SiteSession.distinct('visitorId', { lastSeen: { $gte: liveSince } }),
      SiteVisitor.aggregate([{ $group: { _id: null, total: { $sum: '$visits' } } }]),
      SiteVisitor.findOne({}, { firstSeen: 1, _id: 0 }).sort({ firstSeen: 1 }).lean(),
      // Visits from before live tracking, imported from the server's access logs
      SiteHistory.findById('access-logs', { days: 0 }).lean(),
    ]);

    const trackedVisits = (visitsAgg[0] && visitsAgg[0].total) || 0;
    const pastVisitors = (history && history.uniqueVisitors) || 0;
    const pastVisits = (history && history.visits) || 0;

    res.set('Cache-Control', 'no-store');
    res.json({
      success: true,
      // All-time totals: imported history + live tracking
      totalVisitors: trackedVisitors + pastVisitors,
      totalVisits: trackedVisits + pastVisits,
      visitorsToday,
      liveNow: liveVisitorIds.length,
      liveWindowSeconds: LIVE_WINDOW_SECONDS,
      trackedVisitors,
      trackedVisits,
      trackingSince: firstVisitor ? firstVisitor.firstSeen : null,
      history: history
        ? {
            visitors: pastVisitors,
            visits: pastVisits,
            pageViews: history.pageViews || 0,
            from: history.from,
            to: history.to,
            importedAt: history.importedAt,
          }
        : null,
      updatedAt: new Date(now).toISOString(),
    });
  } catch (err) {
    console.error('[site-analytics] stats failed:', err.message);
    res.status(500).json({ success: false, message: 'Failed to load site analytics' });
  }
});

module.exports = router;
