const express = require('express');
const { existsSync, readFileSync, writeFileSync, renameSync, copyFileSync } = require('fs');
const path = require('path');
const crypto = require('crypto');
const { createBannerBilling, bannerGatewayConfig } = require('./bannerBilling');

const defaults = [
  { id: 'mobile_home_top', device: 'mobile', name: 'Home · top banner', position: 'Above the learning feed', width: 1080, height: 360, rate: 150, increment: 10 },
  { id: 'mobile_feed_inline', device: 'mobile', name: 'Feed · inline banner', position: 'Between feed cards', width: 1080, height: 540, rate: 90, increment: 10 },
  { id: 'mobile_profile_bottom', device: 'mobile', name: 'Profile · bottom banner', position: 'Below the profile details', width: 1080, height: 270, rate: 60, increment: 10 },
  { id: 'web_home_top', device: 'web', name: 'Home · hero banner', position: 'Above the homepage content', width: 1200, height: 300, rate: 200, increment: 10 },
  { id: 'web_sidebar', device: 'web', name: 'Listing · sidebar banner', position: 'Inside the listing contact sidebar', width: 600, height: 500, rate: 100, increment: 10 },
  { id: 'web_listing_top', device: 'web', name: 'Listing · top banner', position: 'Above the public organisation listing', width: 1200, height: 240, rate: 125, increment: 10 },
];

// Hourly banner auctions shared by every organisation. `basePath` is where the
// organisation portal is mounted (for example /api/org) and is used in image URLs.
function createBannerAdvertising(directory, activity, basePath) {
  const file = path.join(directory, 'advertising.json');
  const inventory = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : { placements: defaults, slots: [], campaigns: [] };
  const save = () => { writeFileSync(file + '.tmp', JSON.stringify(inventory, null, 2)); renameSync(file + '.tmp', file); };
  const fail = (message, status = 400) => { throw Object.assign(new Error(message), { status }); };
  const leader = slot => slot.bids.filter(b => !b.withdrawn).reduce((best, bid) => !best || bid.amount > best.amount ? bid : best, null);
  const canManage = req => req.user.role === 'admin' || (req.user.id === 1 && req.user.email === 'demo@growsmart.example');

  function describe(slot, organisationId) {
    const best = leader(slot), now = Date.now();
    const started = now >= Date.parse(slot.starts_at), ended = now >= Date.parse(slot.ends_at);
    return { id: slot.id, placement_id: slot.placement_id, starts_at: slot.starts_at, ends_at: slot.ends_at, reserve_price: slot.reserve_price, increment: slot.increment, leading_amount: best?.amount || 0, leading_bid_id: best?.id || null, leading_is_mine: best?.organisation_id === organisationId, bid_count: slot.bids.filter(b => !b.withdrawn).length, next_bid: best ? best.amount + slot.increment : slot.reserve_price, state: ended ? 'ended' : started ? (best ? 'live' : 'closed') : best ? 'bidding' : 'available' };
  }
  function dates(body) {
    if (typeof body.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(body.date)) fail('Choose a valid date.');
    const hour = Number(body.hour), duration = Number(body.duration);
    if (!Number.isInteger(hour) || hour < 0 || hour > 23 || !Number.isInteger(duration) || duration < 1 || duration > 24) fail('Choose a start hour and a duration between 1 and 24 hours.');
    const start = new Date(`${body.date}T${String(hour).padStart(2, '0')}:00:00+05:30`);
    if (!Number.isFinite(start.getTime())) fail('Choose a valid calendar date.');
    const dateCheck = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(start);
    if (!Number.isFinite(start.getTime()) || dateCheck !== body.date) fail('Choose a valid calendar date.');
    if (start.getTime() <= Date.now()) fail('Choose a future time. Bidding closes when an hour begins.');
    if (start.getTime() > Date.now() + 90 * 86400000) fail('Bookings are available up to 90 days ahead.');
    return Array.from({ length: duration }, (_, i) => new Date(start.getTime() + i * 3600000).toISOString());
  }
  function placement(id) { const item = inventory.placements.find(p => p.id === id); if (!item) fail('Choose a valid mobile or web placement.'); return item; }
  function virtualSlot(p, start) {
    return inventory.slots.find(s => s.placement_id === p.id && s.starts_at === start) || { id: '', placement_id: p.id, starts_at: start, ends_at: new Date(Date.parse(start) + 3600000).toISOString(), reserve_price: p.rate, increment: p.increment, bids: [] };
  }
  function response(organisationId) {
    return { placements: inventory.placements, campaigns: inventory.campaigns.filter(c => c.organisation_id === organisationId).map(c => ({ ...c, creative_file: undefined, slots: inventory.slots.filter(s => s.bids.some(b => b.campaign_id === c.id)).map(s => {
      const ownBids = s.bids.filter(b => b.campaign_id === c.id), best = leader(s);
      const mine = ownBids.filter(b => !b.withdrawn).reduce((a, b) => !a || b.amount > a.amount ? b : a, null);
      const status = !mine ? 'withdrawn' : best?.campaign_id === c.id ? Date.now() >= Date.parse(s.ends_at) ? 'completed' : Date.now() >= Date.parse(s.starts_at) ? 'live' : 'leading' : 'outbid';
      return { ...describe(s, organisationId), payment_status: billing.paid(c.id, s.id) ? 'paid' : c.payment_required ? 'unpaid' : 'demo', my_bid: mine?.amount || Math.max(...ownBids.map(b => b.amount)), status };
    }) })), server_time: new Date().toISOString(), currency: 'INR', timezone: 'Asia/Kolkata', gateway: bannerGatewayConfig(), mode: 'local_demo' };
  }
  const billing = createBannerBilling(directory, (organisationId, campaignId) => {
    const campaign = inventory.campaigns.find(c => c.id === campaignId && c.organisation_id === organisationId);
    if (!campaign) fail('Campaign not found.', 404);
    const items = inventory.slots.filter(slot => {
      const best = leader(slot);
      return best?.campaign_id === campaignId && Date.parse(slot.starts_at) <= Date.now() && Date.parse(slot.ends_at) > Date.now() && !billing.paid(campaignId, slot.id);
    }).map(slot => ({ slot_id: slot.id, starts_at: slot.starts_at, ends_at: slot.ends_at, rate: leader(slot).amount }));
    const bookingTotal = inventory.slots.reduce((sum, slot) => { const bids = slot.bids.filter(b => b.campaign_id === campaignId && !b.withdrawn); return sum + (bids.length ? Math.max(...bids.map(b => b.amount)) : 0); }, 0);
    return { campaign_id: campaignId, name: campaign.name, booking_total: bookingTotal, items, total: items.reduce((sum, item) => sum + item.rate, 0) };
  });

  const router = express.Router({ mergeParams: true });
  router.use(billing.router);
  router.get('/', (req, res) => res.json({ ...response(res.locals.workspace.organisation.id), can_manage_rates: canManage(req) }));
  router.put('/rates', (req, res) => {
    if (!canManage(req)) fail('Only the local demo rate manager can change the shared price list.', 403);
    if (!Array.isArray(req.body.rates) || req.body.rates.length !== inventory.placements.length) fail('Provide a rate for each placement.');
    const seen = new Set();
    const updates = req.body.rates.map(r => {
      const p = placement(r.id); if (seen.has(p.id)) fail('A placement appears more than once.'); seen.add(p.id);
      if (!Number.isInteger(r.rate) || r.rate < 1 || r.rate > 100000 || !Number.isInteger(r.increment) || r.increment < 1 || r.increment > 10000) fail('Rates must be whole rupees from 1 to 100,000; increments from 1 to 10,000.');
      return { ...p, rate: r.rate, increment: r.increment };
    });
    inventory.placements = updates; save(); activity(res.locals.workspace, 'Banner advertising demo rates updated');
    res.json({ ...response(res.locals.workspace.organisation.id), can_manage_rates: true });
  });
  router.get('/availability', (req, res) => {
    const p = placement(req.query.placement_id);
    const selected = dates({ date: req.query.date, hour: req.query.hour, duration: req.query.duration });
    res.json({ slots: selected.map(start => describe(virtualSlot(p, start), res.locals.workspace.organisation.id)), server_time: new Date().toISOString() });
  });
  router.post('/campaigns', (req, res) => {
    const w = res.locals.workspace, p = placement(req.body.placement_id);
    const name = typeof req.body.name === 'string' ? req.body.name.trim() : '';
    if (!name || name.length > 100) fail('Enter a campaign name of 1 to 100 characters.');
    let target; try { target = new URL(req.body.target_url); } catch { fail('Enter a valid destination URL.'); }
    if (!['http:', 'https:'].includes(target.protocol)) fail('Use an HTTP or HTTPS destination.');
    const media = w.media.find(m => m.id === req.body.media_id && ['image/png', 'image/jpeg', 'image/webp'].includes(m.mime_type));
    if (!media) fail('Upload or choose a JPG, PNG or WebP banner from your media library.');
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
    const selected = dates(req.body), amount = Number(req.body.amount);
    if (!Number.isInteger(amount) || amount < 1 || amount > 1000000) fail('Enter a whole rupee bid up to 1,000,000 per hour.');
    if (!Array.isArray(req.body.expected) || req.body.expected.length !== selected.length) fail('Check availability before placing your bid.');
    const slots = selected.map(start => virtualSlot(p, start));
    slots.forEach((slot, i) => {
      const best = leader(slot), expected = req.body.expected[i];
      if (expected?.starts_at !== slot.starts_at || expected?.leading_bid_id !== (best?.id || null)) fail('A competing bid changed this slot. Refresh availability and review the new price.', 409);
      if (best?.organisation_id === w.organisation.id) fail('Your organisation already leads one of these hours. Use a different schedule or manage that campaign.', 409);
      if (amount < (best ? best.amount + slot.increment : slot.reserve_price)) fail('Your bid must meet the minimum for every selected hour.');
    });
    const campaign = { payment_required: bannerGatewayConfig().enabled, audience, targeting, id: crypto.randomUUID(), organisation_id: w.organisation.id, name, placement_id: p.id, target_url: target.href, creative_file: crypto.randomUUID(), mime_type: media.mime_type, file_name: media.file_name, created_at: new Date().toISOString() };
    copyFileSync(path.join(directory, media.id), path.join(directory, campaign.creative_file));
    inventory.campaigns.unshift(campaign);
    slots.forEach(slot => { if (!slot.id) { slot.id = crypto.randomUUID(); inventory.slots.push(slot); } slot.bids.push({ id: crypto.randomUUID(), organisation_id: w.organisation.id, campaign_id: campaign.id, amount, placed_at: new Date().toISOString() }); });
    save(); activity(w, `Banner campaign “${name}” placed demo bids for ${slots.length} hourly slots`);
    res.status(201).json({ ...response(w.organisation.id), can_manage_rates: canManage(req) });
  });
  router.post('/bids', (req, res) => {
    const w = res.locals.workspace;
    const campaign = inventory.campaigns.find(c => c.id === req.body.campaign_id && c.organisation_id === w.organisation.id);
    const slot = inventory.slots.find(s => s.id === req.body.slot_id && s.bids.some(b => b.campaign_id === campaign?.id));
    if (!campaign || !slot) fail('Campaign slot not found.', 404);
    if (Date.now() >= Date.parse(slot.starts_at)) fail('Bidding is closed for this hour.', 409);
    const best = leader(slot);
    if (req.body.expected_leading_bid_id !== (best?.id || null)) fail('The leading bid changed. Refresh and review the next bid.', 409);
    if (best?.organisation_id === w.organisation.id) fail('Your organisation already leads this hour.');
    const amount = Number(req.body.amount);
    if (!Number.isInteger(amount) || amount > 1000000 || amount < (best ? best.amount + slot.increment : slot.reserve_price)) fail('Enter a bid that meets the displayed minimum.');
    slot.bids.push({ id: crypto.randomUUID(), organisation_id: w.organisation.id, campaign_id: campaign.id, amount, placed_at: new Date().toISOString() });
    save(); activity(w, `Raised a demo bid for “${campaign.name}”`); res.json({ ...response(w.organisation.id), can_manage_rates: canManage(req) });
  });
  router.post('/campaigns/:campaignId/withdraw', (req, res) => {
    const w = res.locals.workspace, campaign = inventory.campaigns.find(c => c.id === req.params.campaignId && c.organisation_id === w.organisation.id);
    if (!campaign) fail('Campaign not found.', 404);
    let count = 0;
    inventory.slots.filter(s => Date.parse(s.starts_at) > Date.now()).forEach(s => s.bids.filter(b => b.campaign_id === campaign.id && !b.withdrawn).forEach(b => { b.withdrawn = true; count++; }));
    if (!count) fail('There are no future bids to withdraw. Started hours are locked.');
    save(); activity(w, `Future banner bids withdrawn for “${campaign.name}”`); res.json({ ...response(w.organisation.id), can_manage_rates: canManage(req) });
  });
  router.get('/campaigns/:campaignId/creative', (req, res) => {
    const c = inventory.campaigns.find(c => c.id === req.params.campaignId && c.organisation_id === res.locals.workspace.organisation.id);
    if (!c) return res.sendStatus(404);
    res.type(c.mime_type).sendFile(path.join(directory, c.creative_file), { dotfiles: 'allow' });
  });
  // eslint-disable-next-line no-unused-vars
  router.use((error, _req, res, _next) => res.status(error.status || 500).json({ error: error.status ? error.message : 'Could not save the advertising change. Please try again.' }));

  const publicRouter = express.Router();
  function current(placementId) {
    const slot = inventory.slots.find(s => s.placement_id === placementId && Date.parse(s.starts_at) <= Date.now() && Date.parse(s.ends_at) > Date.now());
    const best = slot && leader(slot); const campaign = best && inventory.campaigns.find(c => c.id === best.campaign_id);
    return campaign && (!campaign.payment_required || billing.paid(campaign.id, slot.id)) ? campaign : undefined;
  }
  publicRouter.get('/active', (req, res) => {
    const p = inventory.placements.find(p => p.id === req.query.placement_id);
    if (!p) return res.status(400).json({ error: 'Unknown placement.' });
    const winner = current(p.id);
    const normalize = value => typeof value === 'string' ? value.trim().toLowerCase() : '';
    const t = winner?.targeting;
    const search = normalize(req.query.keywords).split(',').map(v => v.trim());
    const locationMatches = !t || ['state', 'city', 'town'].every(key => !t[key] || normalize(t[key]) === normalize(req.query[key]));
    const keywordMatches = !t?.keywords.length || t.keywords.some(k => search.includes(normalize(k)));
    const side = req.query.audience ?? 'student';
    if (side !== 'teacher' && side !== 'student') return res.status(400).json({ error: 'Choose a teacher or student display side.' });
    const sideMatches = !winner?.audience || winner.audience === 'both' || winner.audience === side;
    const c = locationMatches && keywordMatches && sideMatches ? winner : undefined;
    res.setHeader('Cache-Control', 'no-store');
    res.json({ banner: c ? { id: c.id, name: c.name, target_url: c.target_url, image_url: `${basePath}/public/advertising/creative/${c.id}`, width: p.width, height: p.height, placement_id: p.id, label: 'Advertisement · local demo' } : null });
  });
  publicRouter.get('/creative/:campaignId', (req, res) => {
    const c = inventory.campaigns.find(c => c.id === req.params.campaignId);
    if (!c || current(c.placement_id)?.id !== c.id) return res.sendStatus(404);
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin'); res.setHeader('Cache-Control', 'no-store');
    res.type(c.mime_type).sendFile(path.join(directory, c.creative_file), { dotfiles: 'allow' });
  });

  return { router, publicRouter };
}

module.exports = { createBannerAdvertising };
