const express = require('express');
const crypto = require('crypto');
const { createBannerBilling, bannerGatewayConfig } = require('./bannerBilling');
const { getFromStorage, uploadToStorage, deleteFromStorage, sendStoredFile } = require('../services/s3Storage');

const defaults = [
  { id: 'mobile_home_top', device: 'mobile', name: 'Home · top banner', position: 'Above the learning feed', width: 1080, height: 360, rate: 150, increment: 10 },
  { id: 'mobile_feed_inline', device: 'mobile', name: 'Feed · inline banner', position: 'Between feed cards', width: 1080, height: 540, rate: 90, increment: 10 },
  { id: 'mobile_profile_bottom', device: 'mobile', name: 'Profile · bottom banner', position: 'Below the profile details', width: 1080, height: 270, rate: 60, increment: 10 },
  { id: 'web_home_top', device: 'web', name: 'Home · hero banner', position: 'Above the homepage content', width: 1200, height: 300, rate: 200, increment: 10 },
  { id: 'web_sidebar', device: 'web', name: 'Listing · sidebar banner', position: 'Inside the listing contact sidebar', width: 600, height: 500, rate: 100, increment: 10 },
  { id: 'web_listing_top', device: 'web', name: 'Listing · top banner', position: 'Above the public organisation listing', width: 1200, height: 240, rate: 125, increment: 10 },
  // Growsmart app points — identical in the Mobile app and Web portal; each belongs to one side.
  { id: 'teacher_dashboard', device: 'app', side: 'teacher', name: 'Teacher dashboard · below reviews', position: 'Teacher dashboard, directly after the Student Reviews card', width: 1272, height: 324, rate: 120, increment: 10 },
  { id: 'teacher_thoughts', device: 'app', side: 'teacher', name: 'GrowThoughts feed · between posts', position: 'Teacher GrowThoughts feed, after every 2–3 posts', width: 656, height: 324, rate: 80, increment: 10 },
  { id: 'student_dashboard_top', device: 'app', side: 'student', name: 'Student dashboard · after Tutors Spotlight', position: 'Student dashboard, between Tutors Spotlight and My Skills', width: 1200, height: 404, rate: 150, increment: 10 },
  { id: 'student_dashboard_bottom', device: 'app', side: 'student', name: 'Student dashboard · after Skill Spotlight', position: 'Student dashboard, at the end after Skill Spotlight', width: 1200, height: 404, rate: 100, increment: 10 },
  { id: 'student_thoughts', device: 'app', side: 'student', name: 'Student Thoughts feed · between posts', position: 'Student Thoughts feed, after every 2–4 posts (up to 5 times)', width: 688, height: 306, rate: 90, increment: 10 },
];

const HOUR = 3600000;
// How long a new booking keeps its hours while the advertiser completes Razorpay checkout.
const holdMinutes = () => Math.min(60, Math.max(5, Number(process.env.BANNER_HOLD_MINUTES) || 15));
// Public banner serving reads a cached copy at most this old; booking and payment decisions always read storage.
const SERVE_CACHE_MS = 15000;

/**
 * Prepaid banner bookings.
 *
 *   1. The advertiser checks a time. Each hour of a placement belongs to at most one booking.
 *   2. Booking holds the hours for `holdMinutes()` with status "pending_payment".
 *   3. Razorpay payment for the full booking total confirms it ("confirmed"). A payment that
 *      arrives after the hold lapsed still confirms if the hours are free; otherwise it is refunded.
 *   4. Only confirmed bookings are served, and only during their booked hours.
 *
 * Inventory is one JSON document (org_advertising / advertising.json). Every change goes through
 * mutate(): fresh read → change → compare-and-set write, retried on conflict.
 */
function createBannerAdvertising(directory, activity, basePath, store, { gatewayFactory } = {}) {
  const adStore = store.advertising;

  const fail = (message, status = 400) => { throw Object.assign(new Error(message), { status }); };
  const canManage = req => req.user.role === 'admin' || (req.user.id === 1 && req.user.email === 'demo@growsmart.example');

  // ── Inventory loading, migration and safe writes ───────────────────────────
  function normalise(stored) {
    const inv = stored && typeof stored === 'object' ? stored : {};
    inv.placements = Array.isArray(inv.placements) && inv.placements.length ? inv.placements : defaults.map(p => ({ ...p }));
    // Inventories saved before newer placements existed: add the missing defaults (keeps edited rates).
    for (const d of defaults) if (!inv.placements.some(p => p.id === d.id)) inv.placements.push({ ...d });
    inv.campaigns = Array.isArray(inv.campaigns) ? inv.campaigns : [];
    if (Array.isArray(inv.slots)) {
      // Version 1 stored hourly auctions. Those bids were never prepaid, so they are closed here;
      // advertisers book again under the prepaid model.
      for (const c of inv.campaigns) {
        if (c.status) continue;
        const hours = inv.slots.filter(s => s.bids?.some(b => b.campaign_id === c.id)).map(s => s.starts_at).sort();
        c.starts_at = hours[0] || c.created_at; c.hours = hours.length; c.ends_at = new Date(Date.parse(c.starts_at) + Math.max(1, hours.length) * HOUR).toISOString();
        c.rate = 0; c.total = 0; c.status = 'cancelled'; c.cancel_reason = 'Hourly bidding was replaced by prepaid booking.';
      }
      delete inv.slots;
    }
    inv.version = 2;
    return inv;
  }

  let serveCache = null; // { inv, at }
  let reloading = null;
  async function freshInventory() {
    const { inventory } = await adStore.loadVersioned();
    const inv = normalise(inventory);
    serveCache = { inv, at: Date.now() };
    return inv;
  }
  function cachedInventory() {
    if (serveCache && Date.now() - serveCache.at < SERVE_CACHE_MS) return Promise.resolve(serveCache.inv);
    reloading ||= freshInventory().finally(() => { reloading = null; });
    return reloading;
  }

  let queue = Promise.resolve();
  /** Runs `change(inventory)` on the latest stored inventory and saves it atomically. `change` must be synchronous. */
  function mutate(change) {
    const run = queue.then(async () => {
      for (let attempt = 0; attempt < 6; attempt++) {
        const { inventory, version } = await adStore.loadVersioned();
        const inv = normalise(inventory);
        const result = change(inv);
        if (await adStore.saveIfUnchanged(inv, version)) { serveCache = { inv, at: Date.now() }; return result; }
        await new Promise(resolve => setTimeout(resolve, 40 + Math.random() * 120));
      }
      fail('The advertising calendar is busy right now. Please try again.', 503);
    });
    queue = run.catch(() => {});
    return run;
  }

  // ── Booking rules ───────────────────────────────────────────────────────────
  const holds = (c, now = Date.now()) => c.status === 'confirmed' || (c.status === 'pending_payment' && Date.parse(c.hold_expires_at) > now);
  // Growsmart app points are sold separately for the Mobile app and the Web portal.
  // Bookings made before the platform choice existed have no platform and cover both.
  const PLATFORMS = ['mobile', 'web'];
  const samePlatform = (c, platform) => !c.platform || !platform || c.platform === platform;
  const overlaps = (c, placementId, start, end, platform) => c.placement_id === placementId && samePlatform(c, platform) && Date.parse(c.starts_at) < end && start < Date.parse(c.ends_at);
  const blockers = (inv, placementId, start, end, exceptId, platform) => inv.campaigns.filter(c => c.id !== exceptId && holds(c) && overlaps(c, placementId, start, end, platform));
  /** The platform a request is for: required ('mobile' | 'web') for app points, ignored for older portal positions. */
  function platformFor(p, value) {
    if (!p.side) return undefined;
    if (!PLATFORMS.includes(value)) fail('Choose Mobile app or Web portal.');
    return value;
  }
  const statusOf = c => c.status === 'pending_payment' && Date.parse(c.hold_expires_at) <= Date.now() ? 'expired' : c.status;
  const hoursOf = c => Array.from({ length: c.hours }, (_, i) => { const s = Date.parse(c.starts_at) + i * HOUR; return { starts_at: new Date(s).toISOString(), ends_at: new Date(s + HOUR).toISOString() }; });

  function schedule(body) {
    if (typeof body.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(body.date)) fail('Choose a valid date.');
    const hour = Number(body.hour), duration = Number(body.duration);
    if (!Number.isInteger(hour) || hour < 0 || hour > 23 || !Number.isInteger(duration) || duration < 1 || duration > 24) fail('Choose a start hour and a duration between 1 and 24 hours.');
    const start = new Date(`${body.date}T${String(hour).padStart(2, '0')}:00:00+05:30`);
    if (!Number.isFinite(start.getTime())) fail('Choose a valid calendar date.');
    const dateCheck = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(start);
    if (dateCheck !== body.date) fail('Choose a valid calendar date.');
    if (start.getTime() <= Date.now()) fail('Choose a time that has not started yet.');
    if (start.getTime() > Date.now() + 90 * 86400000) fail('Bookings are available up to 90 days ahead.');
    return { start: start.getTime(), end: start.getTime() + duration * HOUR, duration };
  }
  function placementIn(inv, id) { const p = inv.placements.find(p => p.id === id); if (!p) fail('Choose a valid banner position.'); return p; }

  function hourStates(inv, p, start, duration, organisationId, platform) {
    return Array.from({ length: duration }, (_, i) => {
      const s = start + i * HOUR, taken = blockers(inv, p.id, s, s + HOUR, undefined, platform)[0];
      return { starts_at: new Date(s).toISOString(), ends_at: new Date(s + HOUR).toISOString(), available: !taken, mine: taken?.organisation_id === organisationId, held_until: taken && taken.status === 'pending_payment' ? taken.hold_expires_at : null };
    });
  }

  function publicCampaign(c) {
    const status = statusOf(c);
    return { ...c, creative_file: undefined, status, hold_seconds_left: status === 'pending_payment' ? Math.max(0, Math.round((Date.parse(c.hold_expires_at) - Date.now()) / 1000)) : 0, hour_list: hoursOf(c), showing_now: status === 'confirmed' && Date.parse(c.starts_at) <= Date.now() && Date.now() < Date.parse(c.ends_at) };
  }
  function response(inv, req, organisationId, extra = {}) {
    return {
      placements: inv.placements,
      campaigns: inv.campaigns.filter(c => c.organisation_id === organisationId).map(publicCampaign),
      server_time: new Date().toISOString(), currency: 'INR', timezone: 'Asia/Kolkata', hold_minutes: holdMinutes(),
      gateway: bannerGatewayConfig(), mode: store.mode ? store.mode() : 'cassandra', can_manage_rates: canManage(req), ...extra,
    };
  }

  // ── Payment hooks used by the billing router ────────────────────────────────
  const billing = createBannerBilling({
    invoiceStore: store.bannerInvoices,
    gatewayFactory,
    async findCampaign(organisationId, campaignId) {
      const inv = await freshInventory();
      const c = inv.campaigns.find(c => c.id === campaignId && c.organisation_id === organisationId);
      if (!c) fail('Booking not found.', 404);
      return publicCampaign(c);
    },
    // Called before opening checkout: renews a lapsed hold when the hours are still free.
    async holdForPayment(organisationId, campaignId) {
      return mutate(inv => {
        const c = inv.campaigns.find(c => c.id === campaignId && c.organisation_id === organisationId);
        if (!c) fail('Booking not found.', 404);
        if (c.status === 'confirmed') fail('This booking is already paid.', 409);
        if (c.status !== 'pending_payment') fail('This booking was cancelled. Please book again.', 409);
        if (Date.parse(c.starts_at) <= Date.now()) fail('This booking’s start time has passed. Please book a new time.', 409);
        if (blockers(inv, c.placement_id, Date.parse(c.starts_at), Date.parse(c.ends_at), c.id, c.platform).length) fail('Another organisation booked some of these hours after your hold ended. Cancel this booking and choose another time.', 409);
        c.hold_expires_at = new Date(Math.max(Date.parse(c.hold_expires_at) || 0, Date.now() + holdMinutes() * 60000)).toISOString();
        return publicCampaign(c);
      });
    },
    // Called once a captured payment for the full total is verified. Returns 'confirmed', 'already' or a refund reason.
    async settle(campaignId, payment) {
      return mutate(inv => {
        const c = inv.campaigns.find(c => c.id === campaignId);
        if (!c) return { refund: 'Booking no longer exists.' };
        if (c.status === 'confirmed') return c.payment_id === payment.id ? { result: 'already' } : { refund: 'This booking was already paid by another payment.' };
        if (c.status !== 'pending_payment') return { refund: 'The booking was cancelled before payment completed.' };
        if (Date.parse(c.ends_at) <= Date.now()) { c.status = 'refunded'; return { refund: 'The booked time ended before payment completed.' }; }
        if (blockers(inv, c.placement_id, Date.parse(c.starts_at), Date.parse(c.ends_at), c.id, c.platform).length) { c.status = 'refunded'; return { refund: 'Another organisation booked these hours after the payment window ended.' }; }
        Object.assign(c, { status: 'confirmed', order_id: payment.order_id, payment_id: payment.id, paid_at: new Date().toISOString() });
        return { result: 'confirmed', campaign: c };
      });
    },
    async markRefunded(campaignId, refund) {
      return mutate(inv => {
        const c = inv.campaigns.find(c => c.id === campaignId);
        if (c && c.status !== 'confirmed') Object.assign(c, { status: 'refunded', refund_id: refund?.id || null, refunded_at: new Date().toISOString() });
      });
    },
  });

  // ── Organisation routes (signed in; res.locals.workspace is set) ────────────
  const router = express.Router({ mergeParams: true });
  router.use(billing.router);

  router.get('/', async (req, res, next) => {
    try { res.json(response(await freshInventory(), req, res.locals.workspace.organisation.id)); } catch (e) { next(e); }
  });

  router.put('/rates', async (req, res, next) => {
    try {
      if (!canManage(req)) fail('Only the admin rate manager can change the shared price list.', 403);
      const inv = await mutate(inv => {
        if (!Array.isArray(req.body.rates) || req.body.rates.length !== inv.placements.length) fail('Provide a rate for each placement.');
        const seen = new Set();
        inv.placements = req.body.rates.map(r => {
          const p = placementIn(inv, r.id); if (seen.has(p.id)) fail('A placement appears more than once.'); seen.add(p.id);
          if (!Number.isInteger(r.rate) || r.rate < 1 || r.rate > 100000) fail('Rates must be whole rupees from 1 to 100,000 per hour.');
          return { ...p, rate: r.rate };
        });
        return inv;
      });
      await activity(res.locals.workspace, 'Banner advertising rates updated');
      res.json(response(inv, req, res.locals.workspace.organisation.id));
    } catch (e) { next(e); }
  });

  router.get('/availability', async (req, res, next) => {
    try {
      const inv = await freshInventory();
      const p = placementIn(inv, req.query.placement_id);
      const platform = platformFor(p, req.query.platform);
      const { start, duration } = schedule({ date: req.query.date, hour: req.query.hour, duration: req.query.duration });
      const slots = hourStates(inv, p, start, duration, res.locals.workspace.organisation.id, platform);
      res.json({ slots, rate: p.rate, total: p.rate * duration, available: slots.every(s => s.available), hold_minutes: holdMinutes(), server_time: new Date().toISOString() });
    } catch (e) { next(e); }
  });

  router.post('/campaigns', async (req, res, next) => {
    let creativeKey = null;
    try {
      const w = res.locals.workspace;
      const name = typeof req.body.name === 'string' ? req.body.name.trim() : '';
      if (!name || name.length > 100) fail('Enter a booking name of 1 to 100 characters.');
      let target; try { target = new URL(req.body.target_url); } catch { fail('Enter a valid destination URL.'); }
      if (!['http:', 'https:'].includes(target.protocol)) fail('Use an HTTP or HTTPS destination.');
      const media = (w.media || []).find(m => m.id === req.body.media_id && ['image/png', 'image/jpeg', 'image/webp'].includes(m.mime_type));
      if (!media) fail('Upload or choose a JPG, PNG or WebP banner image.');
      const audience = req.body.audience ?? 'both';
      if (!['teacher', 'student', 'both'].includes(audience)) fail('Choose Teacher side, Student side, or Both.');
      let targeting;
      if (req.body.targeting !== undefined) {
        const raw = req.body.targeting;
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('Choose a valid audience.');
        const location = key => { const value = raw[key] ?? ''; if (typeof value !== 'string' || value.trim().length > 80) fail('Location names must be at most 80 characters.'); return value.trim(); };
        const state = location('state'), city = location('city'), town = location('town');
        if (!state || !city || !town) fail('State, city / district and town / locality are required for Post banner.');
        if (!Array.isArray(raw.keywords) || raw.keywords.length < 1 || raw.keywords.length > 15 || raw.keywords.some(k => typeof k !== 'string' || !k.trim() || k.trim().length > 40)) fail('Add 1 to 15 keywords, each 1 to 40 characters.');
        targeting = { state, city, town, keywords: [...new Set(raw.keywords.map(k => k.trim().toLowerCase()))] };
      }
      const { start, end, duration } = schedule(req.body);
      const expectedTotal = Number(req.body.expected_total);
      if (!Number.isFinite(expectedTotal)) fail('Check the time again before booking.');

      // Copy the image first, so the booking keeps working even if the media item is deleted later.
      const buffer = await getFromStorage(`org-media/${w.organisation.id}/${media.id}`);
      if (!buffer) fail('This banner image file is missing on the server. Upload it again and choose it.', 409);
      const creative = crypto.randomUUID();
      creativeKey = `org-ads/${creative}`;
      await uploadToStorage(creativeKey, buffer, media.mime_type);

      const campaign = await mutate(inv => {
        const p = placementIn(inv, req.body.placement_id);
        if (p.side && audience !== p.side) fail(`This publishing point is on the ${p.side === 'teacher' ? 'Teacher' : 'Student'} side. Choose ${p.side === 'teacher' ? 'Teacher' : 'Student'} side only.`);
        if (p.side && !targeting) fail('State, city / district, town / locality and at least one education keyword are required.');
        const platform = platformFor(p, req.body.platform);
        const taken = blockers(inv, p.id, start, end, undefined, platform);
        if (taken.some(c => c.organisation_id === w.organisation.id)) fail('You already have a booking for some of these hours. Open My bookings to pay for or cancel it.', 409);
        if (taken.length) fail('Some of these hours were just booked by another organisation. Check the time again.', 409);
        const total = p.rate * duration;
        if (total !== expectedTotal) fail(`The price for this position is now ${p.rate} INR per hour (${total} INR total). Check the time again.`, 409);
        const c = {
          id: crypto.randomUUID(), organisation_id: w.organisation.id, name, placement_id: p.id, platform, audience, targeting,
          target_url: target.href, creative_file: creative, mime_type: media.mime_type, file_name: media.file_name,
          starts_at: new Date(start).toISOString(), ends_at: new Date(end).toISOString(), hours: duration, rate: p.rate, total,
          status: 'pending_payment', hold_expires_at: new Date(Date.now() + holdMinutes() * 60000).toISOString(), created_at: new Date().toISOString(),
        };
        inv.campaigns.unshift(c);
        return c;
      });
      creativeKey = null;
      await activity(w, `Banner booking "${name}" created for ${duration} hour${duration > 1 ? 's' : ''} (awaiting payment)`);
      res.status(201).json(response(await cachedInventory(), req, w.organisation.id, { created_id: campaign.id }));
    } catch (e) {
      if (creativeKey) deleteFromStorage(creativeKey).catch(() => {});
      next(e);
    }
  });

  router.post('/campaigns/:campaignId/cancel', async (req, res, next) => {
    try {
      const w = res.locals.workspace;
      const name = await mutate(inv => {
        const c = inv.campaigns.find(c => c.id === req.params.campaignId && c.organisation_id === w.organisation.id);
        if (!c) fail('Booking not found.', 404);
        if (c.status === 'confirmed') fail('Paid bookings cannot be cancelled here. Contact GrowSmart support for help with a paid booking.', 409);
        if (c.status !== 'pending_payment') fail('This booking is already closed.', 409);
        Object.assign(c, { status: 'cancelled', cancelled_at: new Date().toISOString() });
        return c.name;
      });
      await activity(w, `Banner booking "${name}" cancelled before payment`);
      res.json(response(await cachedInventory(), req, w.organisation.id));
    } catch (e) { next(e); }
  });

  router.get('/campaigns/:campaignId/creative', async (req, res, next) => {
    try {
      const inv = await cachedInventory();
      const c = inv.campaigns.find(c => c.id === req.params.campaignId && c.organisation_id === res.locals.workspace.organisation.id);
      if (!c) return res.sendStatus(404);
      const buffer = await getFromStorage(`org-ads/${c.creative_file}`);
      if (!buffer) return res.status(404).json({ error: 'This banner image is missing on the server.' });
      sendStoredFile(res, buffer, { type: c.mime_type, cache: 'private, max-age=300' });
    } catch (e) { next(e); }
  });

  // eslint-disable-next-line no-unused-vars
  router.use((error, req, res, _next) => {
    if (!error.status) console.error(`Banner advertising error (${req.method} ${req.originalUrl}):`, error);
    res.status(error.status || 500).json({ error: error.status ? error.message : 'Could not save the advertising change. Please try again.' });
  });

  // ── Public advertising router ────────────────────────────────────────────────
  const publicRouter = express.Router();

  // Razorpay → GrowSmart server notification. Confirms bookings even if the advertiser's browser closed.
  publicRouter.post('/razorpay-webhook', billing.webhook);

  // The confirmed bookings showing in this placement right now (one per platform at most).
  function live(inv, placementId) {
    const now = Date.now();
    return inv.campaigns.filter(c => c.placement_id === placementId && c.status === 'confirmed' && Date.parse(c.starts_at) <= now && now < Date.parse(c.ends_at));
  }
  const PLATFORM_ALIASES = { mobile: 'mobile', ios: 'mobile', android: 'mobile', app: 'mobile', web: 'web' };
  const viewerPlatform = value => PLATFORM_ALIASES[typeof value === 'string' ? value.trim().toLowerCase() : ''];

  const normalize = value => typeof value === 'string' ? value.trim().toLowerCase() : '';
  const bannerJson = (c, p) => ({ id: c.id, name: c.name, target_url: c.target_url, image_url: `${basePath}/public/advertising/creative/${c.id}`, width: p.width, height: p.height, placement_id: p.id, label: 'Advertisement' });

  /**
   * Does the booking currently showing in placement `p` target this viewer?
   * viewer = { side, platform, state, city, town, keywords: string[] }
   *
   * Growsmart app points (p.side set) are strict — the banner shows if and only if:
   *   • the booking was made for the viewer's platform (Mobile app / Web portal),
   *   • the booking was made for this side (Teacher / Student),
   *   • the viewer's State / union territory, City / district AND Town / locality all equal the booking's, and
   *   • at least one booking keyword is in the viewer's "Expertised In" / "Interested In".
   * Older portal positions (no side) keep their original, lenient rules.
   */
  function targets(campaign, p, viewer) {
    if (!campaign) return false;
    const t = campaign.targeting;
    const keywords = new Set((viewer.keywords || []).map(normalize).filter(Boolean));
    if (p.side) {
      if (campaign.platform && campaign.platform !== viewer.platform) return false;
      if (viewer.side !== p.side || campaign.audience !== p.side) return false;
      if (!t || !t.keywords?.length) return false;
      const locationOk = ['state', 'city', 'town'].every(key => normalize(t[key]) && normalize(t[key]) === normalize(viewer[key]));
      return locationOk && t.keywords.some(k => keywords.has(normalize(k)));
    }
    const sideOk = !campaign.audience || campaign.audience === 'both' || campaign.audience === viewer.side;
    const locationOk = !t || ['state', 'city', 'town'].every(key => !t[key] || normalize(t[key]) === normalize(viewer[key]));
    const keywordOk = !t?.keywords?.length || t.keywords.some(k => keywords.has(normalize(k)));
    return sideOk && locationOk && keywordOk;
  }

  // Seconds until the next IST hour starts (bookings are whole IST hours), so apps refresh right on time.
  const IST_OFFSET_MS = 5.5 * HOUR;
  const secondsToNextHour = () => Math.ceil((HOUR - ((Date.now() + IST_OFFSET_MS) % HOUR)) / 1000);
  // Refresh sooner than the next hour when a cached copy might hide a just-confirmed booking.
  const refreshIn = () => Math.min(secondsToNextHour(), 120);

  publicRouter.get('/active', async (req, res, next) => {
    try {
      const inv = await cachedInventory();
      const p = inv.placements.find(p => p.id === req.query.placement_id);
      if (!p) return res.status(400).json({ error: 'Unknown placement.' });
      const side = req.query.audience ?? (p.side || 'student');
      if (side !== 'teacher' && side !== 'student') return res.status(400).json({ error: 'Choose a teacher or student display side.' });
      const viewer = { side, platform: viewerPlatform(req.query.platform), state: req.query.state, city: req.query.city, town: req.query.town, keywords: normalize(req.query.keywords).split(',') };
      const c = live(inv, p.id).find(winner => targets(winner, p, viewer));
      res.setHeader('Cache-Control', 'no-store');
      res.json({ banner: c ? bannerJson(c, p) : null, refresh_in: refreshIn() });
    } catch (e) { next(e); }
  });

  // ── Signed-in Growsmart teacher / student: banner for one app point ─────────────
  // The viewer's location and keywords are read from their saved profile (never trusted from the app):
  //   Teacher → teachers1.statename / city / town + expertised
  //   Student → student.state / city / town + intrested
  // The main GrowSmart database and token check are loaded on first use, so this module
  // can start without them (tests, organisation-only deployments).
  const viewerCache = new Map(); // `${side}:${email}` -> { at, viewer }
  const VIEWER_TTL_MS = 60000;

  async function loadViewer(side, email) {
    const key = `${side}:${email}`;
    const hit = viewerCache.get(key);
    if (hit && Date.now() - hit.at < VIEWER_TTL_MS) return hit.viewer;
    const mainDb = require('../../config/db');
    const { parseProfileTags } = require('../../utils/profileTags');
    let viewer = { side, state: '', city: '', town: '', keywords: [] };
    if (side === 'teacher') {
      const result = await mainDb.execute('SELECT statename, city, town, expertised FROM teachers1 WHERE email = ?', [email], { prepare: true });
      const row = result.rows.find(r => r.statename || r.city || r.town) || result.rows[0];
      if (row) viewer = { side, state: row.statename || '', city: row.city || '', town: row.town || '', keywords: parseProfileTags(row.expertised) };
    } else {
      const result = await mainDb.execute('SELECT state, city, town, intrested FROM student WHERE email = ? ALLOW FILTERING', [email], { prepare: true });
      const row = result.rows[0];
      if (row) viewer = { side, state: row.state || '', city: row.city || '', town: row.town || '', keywords: parseProfileTags(row.intrested) };
    }
    viewerCache.set(key, { at: Date.now(), viewer });
    if (viewerCache.size > 5000) viewerCache.delete(viewerCache.keys().next().value);
    return viewer;
  }

  publicRouter.get('/for-me', (req, res, next) => require('../../utils/verifyToken')(req, res, next), async (req, res, next) => {
    try {
      const inv = await cachedInventory();
      const p = inv.placements.find(p => p.id === req.query.placement_id);
      if (!p || !p.side) return res.status(400).json({ error: 'Unknown Growsmart app placement.' });
      res.setHeader('Cache-Control', 'no-store');
      const email = typeof req.user?.email === 'string' ? req.user.email.trim() : '';
      const winners = live(inv, p.id);
      if (!email || !winners.length) return res.json({ banner: null, refresh_in: refreshIn() });
      // The app says which platform it runs on; location and keywords come from the saved profile.
      const viewer = { ...(await loadViewer(p.side, email)), platform: viewerPlatform(req.query.platform) };
      const c = winners.find(winner => targets(winner, p, viewer));
      res.json({ banner: c ? bannerJson(c, p) : null, refresh_in: refreshIn() });
    } catch (e) { next(e); }
  });

  publicRouter.get('/creative/:campaignId', async (req, res, next) => {
    try {
      const inv = await cachedInventory();
      const c = inv.campaigns.find(c => c.id === req.params.campaignId);
      if (!c || !live(inv, c.placement_id).some(x => x.id === c.id)) return res.sendStatus(404);
      const buffer = await getFromStorage(`org-ads/${c.creative_file}`);
      if (!buffer) return res.sendStatus(404);
      sendStoredFile(res, buffer, { type: c.mime_type, cache: 'public, max-age=300', crossOrigin: true });
    } catch (e) { next(e); }
  });

  // eslint-disable-next-line no-unused-vars
  publicRouter.use((error, req, res, _next) => {
    if (!error.status) console.error(`Public advertising error (${req.method} ${req.originalUrl}):`, error);
    res.status(error.status || 500).json({ error: error.status ? error.message : 'Something went wrong. Please try again.' });
  });

  // Warm the serving cache on startup.
  cachedInventory().catch(err => console.error('Failed to load advertising inventory:', err));

  return { router, publicRouter, _mutate: mutate };
}

module.exports = { createBannerAdvertising };
