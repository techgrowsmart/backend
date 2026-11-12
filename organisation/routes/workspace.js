const express = require('express');
const { existsSync, readFileSync, writeFileSync, renameSync, unlinkSync } = require('fs');
const path = require('path');
const crypto = require('crypto');
const multer = require('multer');
const { createBannerAdvertising } = require('./bannerAdvertising');

const plans = [
  { id: 1, name: 'Quarterly', duration_months: 3, base_price: 499 },
  { id: 2, name: 'Half-Yearly', duration_months: 6, base_price: 899 },
  { id: 3, name: 'Annual', duration_months: 12, base_price: 1599 },
];

function fail(message, status = 400) { throw Object.assign(new Error(message), { status }); }
function text(value, max = 5000) { return typeof value === 'string' ? value.trim().slice(0, max) : ''; }
function validUrl(value) { if (!value) return true; try { return ['http:', 'https:'].includes(new URL(value).protocol); } catch { return false; } }

// Organisation workspaces (profile, location, contacts, media, subscription, comments,
// Go Live and banner advertising), stored in <data folder>/portal.json.
function createWorkspaceRoutes({ directory, basePath, authenticate, accounts, demo }) {
  const databaseFile = path.join(directory, 'portal.json');
  const initial = {
    organisation: demo.organisation, location: demo.location, contacts: demo.contact,
    social: [], media: [], subscription: null, payments: [],
    settings: { email_updates: true, show_phone: true, show_email: true },
    activity: [{ id: crypto.randomUUID(), message: 'Demo academy created. Welcome to your workspace!', at: new Date().toISOString() }],
  };
  const workspaces = existsSync(databaseFile) ? JSON.parse(readFileSync(databaseFile, 'utf8')) : [initial];
  function persist() { writeFileSync(databaseFile + '.tmp', JSON.stringify(workspaces, null, 2)); renameSync(databaseFile + '.tmp', databaseFile); }
  function record(w, message) { w.activity.unshift({ id: crypto.randomUUID(), message, at: new Date().toISOString() }); w.activity = w.activity.slice(0, 30); w.organisation.updated_at = new Date().toISOString(); persist(); }
  const advertising = createBannerAdvertising(directory, (w, message) => record(w, message), basePath);

  // File URLs are derived from the current mount path rather than trusted from storage.
  const mediaUrl = (w, m) => `${basePath}/organisations/${w.organisation.id}/media/${m.id}/content`;
  const mediaList = w => w.media.map(m => ({ ...m, s3_url: mediaUrl(w, m) }));

  function checklist(w) {
    return [
      { label: 'Organisation details', section: 'edit', complete: Boolean(w.organisation.organisation_name && w.organisation.description && w.organisation.category) },
      { label: 'Location & address', section: 'location', complete: Boolean(w.location.city && w.location.formatted_address) },
      { label: 'Contact details', section: 'contacts', complete: Boolean(w.contacts.contact_person_name && w.contacts.email && w.contacts.phone) },
      { label: 'Photos & documents', section: 'media', complete: w.media.some(m => m.mime_type.startsWith('image/')) },
    ];
  }
  function snapshot(w) {
    w.comments ||= [];
    delete w.teacher_links; // Drop legacy saved links from the removed association feature.
    const checks = checklist(w);
    w.organisation.profile_completion_percentage = checks.filter(c => c.complete).length * 25;
    if (w.subscription?.status === 'active' && new Date(w.subscription.end_date) < new Date()) { w.subscription.status = 'expired'; w.organisation.publication_status = 'expired'; }
    return { ...w, media: mediaList(w), checklist: checks, profile_completion: w.organisation.profile_completion_percentage, plan: plans.find(p => p.id === w.subscription?.plan_id) || null, checkout_plan: plans.find(p => p.id === (w.pending_subscription || w.subscription)?.plan_id) || null, plans, mode: 'local_demo' };
  }

  const router = express.Router();
  router.use(authenticate);
  router.get('/my', (req, res) => res.json(workspaces.filter(w => w.organisation.owner_user_id === req.user.id).map(w => snapshot(w).organisation)));
  router.post('/', (req, res) => {
    const fields = ['organisation_name', 'category', 'description', 'address', 'city', 'state', 'pin_code', 'website_url'];
    const organisation = Object.fromEntries(fields.map(k => [k, text(req.body[k])]));
    if (!organisation.organisation_name || !organisation.description || !organisation.city) fail('Name, description and city are required.');
    if (!validUrl(organisation.website_url)) fail('Enter a valid HTTP or HTTPS website.');
    const id = Math.max(0, ...workspaces.map(w => w.organisation.id)) + 1;
    const w = { organisation: { ...organisation, id, owner_user_id: req.user.id, publication_status: 'draft', created_at: new Date().toISOString() }, location: {}, contacts: {}, social: [], media: [], subscription: null, payments: [], settings: { email_updates: true, show_phone: true, show_email: true }, activity: [] };
    workspaces.push(w); record(w, 'Organisation created'); res.status(201).json(snapshot(w).organisation);
  });
  router.use('/:id', (req, res, next) => {
    const w = workspaces.find(w => w.organisation.id === Number(req.params.id));
    if (!w) return res.status(404).json({ error: 'Organisation not found.' });
    if (w.organisation.owner_user_id !== req.user.id && req.user.role !== 'admin') return res.status(403).json({ error: 'You cannot access this organisation.' });
    res.locals.workspace = w; next();
  });
  router.get('/:id/workspace', (_req, res) => res.json(snapshot(res.locals.workspace)));
  router.use('/:id/advertising', advertising.router);
  router.get('/:id/dashboard', (_req, res) => res.json(snapshot(res.locals.workspace)));
  router.get('/:id', (_req, res) => res.json(res.locals.workspace.organisation));
  router.post('/:id/go-live', (_req, res) => {
    const w = res.locals.workspace;
    snapshot(w);
    if (checklist(w).some(c => !c.complete)) fail('Complete your profile before going live.');
    w.organisation.go_live_requested = true;
    w.organisation.publication_status = w.subscription?.status === 'active' ? 'live' : 'pending_payment';
    record(w, w.organisation.publication_status === 'live' ? 'Listing published on your local portal' : 'Go Live requested. Complete payment to publish your listing.');
    res.json(snapshot(w));
  });
  router.post('/:id/renewal', (req, res) => {
    const w = res.locals.workspace;
    const plan = plans.find(p => p.id === Number(req.body.plan_id));
    if (!plan) fail('Choose a valid renewal plan.');
    w.pending_subscription = { id: crypto.randomUUID(), plan_id: plan.id, status: 'pending_payment', created_at: new Date().toISOString() };
    record(w, `${plan.name} renewal selected. Current access remains unchanged until payment.`);
    res.json(snapshot(w));
  });
  router.delete('/:id/renewal', (_req, res) => {
    const w = res.locals.workspace;
    if (!w.pending_subscription) fail('There is no pending renewal.', 404);
    w.pending_subscription = null;
    record(w, 'Pending renewal cancelled. Existing subscription is unchanged.');
    res.json(snapshot(w));
  });
  router.get('/:id/comments', (_req, res) => res.json(res.locals.workspace.comments || []));
  router.post('/:id/comments', (req, res) => {
    const w = res.locals.workspace;
    const body = text(req.body.body, 2001);
    if (!body || body.length > 2000) fail('Write a comment between 1 and 2,000 characters.');
    w.comments ||= [];
    w.comments.unshift({ id: crypto.randomUUID(), body, author_id: req.user.id, author_name: accounts.displayName(req.user.id), created_at: new Date().toISOString() });
    record(w, 'A workspace comment was added'); res.status(201).json(snapshot(w));
  });
  router.put('/:id/comments/:commentId', (req, res) => {
    const w = res.locals.workspace;
    const comment = w.comments?.find(c => c.id === req.params.commentId);
    if (!comment) fail('Comment not found.', 404);
    if (comment.author_id !== req.user.id) fail('Only the author can edit this comment.', 403);
    const body = text(req.body.body, 2001);
    if (!body || body.length > 2000) fail('Write a comment between 1 and 2,000 characters.');
    Object.assign(comment, { body, updated_at: new Date().toISOString() }); record(w, 'A workspace comment was edited'); res.json(snapshot(w));
  });
  router.delete('/:id/comments/:commentId', (req, res) => {
    const w = res.locals.workspace;
    const comment = w.comments?.find(c => c.id === req.params.commentId);
    if (!comment) fail('Comment not found.', 404);
    w.comments = w.comments.filter(c => c.id !== comment.id); record(w, 'A workspace comment was deleted'); res.json(snapshot(w));
  });
  router.put('/:id', (req, res) => {
    const w = res.locals.workspace;
    const keys = ['organisation_name', 'category', 'description', 'address', 'city', 'state', 'pin_code', 'website_url'];
    for (const key of keys) {
      if (req.body[key] !== undefined) {
        const value = text(req.body[key]);
        if (['organisation_name', 'category', 'description', 'address', 'city', 'state'].includes(key) && !value) fail('Please complete all required fields.');
        if (key === 'pin_code' && !/^\d{6}$/.test(value)) fail('PIN code must contain six digits.');
        if (key === 'website_url' && !validUrl(value)) fail('Enter a valid HTTP or HTTPS website.');
      }
    }
    for (const key of keys) if (req.body[key] !== undefined) w.organisation[key] = text(req.body[key]);
    record(w, 'Organisation details updated'); res.json(snapshot(w));
  });
  for (const section of ['location', 'contacts', 'social', 'settings']) {
    router.get(`/:id/${section}`, (_req, res) => res.json(res.locals.workspace[section]));
    router.put(`/:id/${section}`, (req, res) => {
      const w = res.locals.workspace;
      if (section === 'location') {
        const lat = Number(req.body.latitude), lng = Number(req.body.longitude);
        if (!text(req.body.formatted_address) || !text(req.body.city) || !text(req.body.state) || !/^\d{6}$/.test(req.body.pin_code)) fail('Enter an address, city, state and six digit PIN code.');
        if (req.body.latitude === '' || req.body.longitude === '' || !Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) fail('Enter valid latitude and longitude.');
        w.location = { formatted_address: text(req.body.formatted_address), city: text(req.body.city), state: text(req.body.state), pin_code: text(req.body.pin_code), latitude: lat, longitude: lng };
      } else if (section === 'contacts') {
        if (!text(req.body.contact_person_name) || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(req.body.email) || !/^\d{10}$/.test(req.body.phone)) fail('Enter a contact name, valid email and ten digit phone number.');
        w.contacts = Object.fromEntries(['contact_person_name', 'designation', 'phone', 'email', 'alternate_phone'].map(k => [k, text(req.body[k], 200)]));
      } else if (section === 'social') {
        const links = req.body.links;
        if (!Array.isArray(links) || links.length > 8 || links.some(l => !text(l.platform) || !text(l.url) || !validUrl(l.url))) fail('Each social link needs a platform and valid HTTP or HTTPS URL.');
        w.social = links.map(l => ({ platform: text(l.platform, 40), url: text(l.url, 500) }));
        if (req.body.website_url !== undefined) { if (!validUrl(req.body.website_url)) fail('Enter a valid website URL.'); w.organisation.website_url = text(req.body.website_url, 500); }
      } else { w.settings = { email_updates: Boolean(req.body.email_updates), show_phone: Boolean(req.body.show_phone), show_email: Boolean(req.body.show_email) }; }
      record(w, `${section.charAt(0).toUpperCase() + section.slice(1)} updated`); res.json(snapshot(w));
    });
  }
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 }, fileFilter: (_req, file, cb) => cb(null, ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'].includes(file.mimetype)) });
  router.get('/:id/media', (_req, res) => res.json(mediaList(res.locals.workspace)));
  router.post('/:id/media', upload.single('file'), (req, res) => {
    if (!req.file) fail('Choose a JPG, PNG, WebP image or PDF, up to 5 MB.');
    const w = res.locals.workspace;
    const id = crypto.randomUUID();
    const file = req.file;
    writeFileSync(path.join(directory, id), file.buffer);
    const media = { id, file_name: file.originalname, mime_type: file.mimetype, file_size: file.size, media_type: file.mimetype === 'application/pdf' ? 'document' : 'photo', created_at: new Date().toISOString() };
    w.media.unshift({ ...media, s3_url: mediaUrl(w, media) });
    record(w, `Uploaded ${file.originalname}`); res.status(201).json(snapshot(w));
  });
  router.get('/:id/media/:mediaId/content', (req, res) => {
    const media = res.locals.workspace.media.find(m => m.id === req.params.mediaId);
    if (!media) return res.status(404).json({ error: 'File not found.' });
    res.setHeader('Content-Type', media.mime_type); res.setHeader('Content-Disposition', `inline; filename="${media.file_name.replace(/[^a-zA-Z0-9._-]/g, '_')}"`); res.sendFile(path.join(directory, media.id), { dotfiles: 'allow' });
  });
  router.delete('/:id/media/:mediaId', (req, res) => {
    const w = res.locals.workspace;
    const media = w.media.find(m => m.id === req.params.mediaId);
    if (!media) fail('File not found.', 404);
    w.media = w.media.filter(m => m.id !== media.id);
    if (existsSync(path.join(directory, media.id))) unlinkSync(path.join(directory, media.id));
    if (!w.media.some(m => m.mime_type.startsWith('image/')) && w.organisation.publication_status === 'live') w.organisation.publication_status = 'draft';
    record(w, `Removed ${media.file_name}`); res.json(snapshot(w));
  });
  router.post('/:id/subscription', (req, res) => {
    const w = res.locals.workspace;
    if (w.subscription?.status === 'active' && new Date(w.subscription.end_date) > new Date()) fail('Your plan is already active. You can choose another plan after it expires.');
    const plan = plans.find(p => p.id === Number(req.body.plan_id));
    if (!plan) fail('Choose a valid plan.');
    w.subscription = { id: crypto.randomUUID(), plan_id: plan.id, status: 'pending_payment', created_at: new Date().toISOString() };
    record(w, `${plan.name} plan selected`); res.json(snapshot(w));
  });
  router.post('/:id/payment/demo', (req, res) => {
    const w = res.locals.workspace;
    const checkout = w.pending_subscription || w.subscription;
    if (!checkout || checkout.status !== 'pending_payment') fail('Select a subscription plan first.');
    if (req.body.confirm_demo !== true) fail('Confirm the simulated payment to continue.');
    const plan = plans.find(p => p.id === checkout.plan_id);
    const paidAt = new Date();
    const renewalStart = w.subscription?.status === 'active' && new Date(w.subscription.end_date) > paidAt ? new Date(w.subscription.end_date) : paidAt;
    const start = w.pending_subscription && w.subscription?.start_date ? new Date(w.subscription.start_date) : paidAt;
    const end = new Date(renewalStart), originalDay = end.getDate();
    end.setDate(1); end.setMonth(end.getMonth() + plan.duration_months);
    const lastDay = new Date(end.getFullYear(), end.getMonth() + 1, 0).getDate();
    end.setDate(Math.min(originalDay, lastDay));
    w.subscription = { ...checkout, status: 'active', start_date: start.toISOString(), end_date: end.toISOString() };
    w.pending_subscription = null;
    if (w.organisation.go_live_requested && checklist(w).every(c => c.complete)) w.organisation.publication_status = 'live';
    w.payments.unshift({ id: 'DEMO-' + crypto.randomUUID().slice(0, 8).toUpperCase(), plan_name: plan.name, amount: Math.round(plan.base_price * 1.18 * 100) / 100, tax_amount: Math.round(plan.base_price * .18 * 100) / 100, status: 'completed', gateway: 'local_demo', created_at: paidAt.toISOString() });
    record(w, 'Demo payment completed; subscription activated'); res.json(snapshot(w));
  });
  router.post('/:id/publish', (req, res) => {
    const w = res.locals.workspace;
    snapshot(w);
    if (req.body.publish === false) { w.organisation.publication_status = 'draft'; w.organisation.go_live_requested = false; record(w, 'Listing returned to draft'); return res.json(snapshot(w)); }
    if (checklist(w).some(c => !c.complete)) fail('Complete all four profile sections before publishing.');
    if (w.subscription?.status !== 'active') fail('Activate a subscription before publishing.');
    w.organisation.publication_status = 'live'; record(w, 'Listing published on your local portal'); res.json(snapshot(w));
  });
  // eslint-disable-next-line no-unused-vars
  router.use((error, _req, res, _next) => res.status(error.status || (error instanceof multer.MulterError ? 400 : 500)).json({ error: error instanceof multer.MulterError ? 'Upload failed. Maximum file size is 5 MB.' : error.status ? error.message : 'Something went wrong. Please try again.' }));

  const publicPortal = express.Router();
  publicPortal.get('/:id', (req, res) => {
    const w = workspaces.find(w => w.organisation.id === Number(req.params.id));
    if (!w || snapshot(w).organisation.publication_status !== 'live') return res.status(404).json({ error: 'This listing is not published.' });
    const { organisation_name, category, description, address, city, state, pin_code, website_url } = w.organisation;
    res.json({ organisation: { id: w.organisation.id, organisation_name, category, description, address, city, state, pin_code, website_url }, location: w.location, social: w.social, contacts: { contact_person_name: w.contacts.contact_person_name, designation: w.contacts.designation, email: w.settings.show_email ? w.contacts.email : null, phone: w.settings.show_phone ? w.contacts.phone : null }, media: w.media.filter(m => m.mime_type.startsWith('image/')).map(m => ({ id: m.id, file_name: m.file_name, url: `${basePath}/public/organisations/${w.organisation.id}/media/${m.id}` })) });
  });
  publicPortal.get('/:id/media/:mediaId', (req, res) => {
    const w = workspaces.find(w => w.organisation.id === Number(req.params.id));
    const m = w?.media.find(m => m.id === req.params.mediaId && m.mime_type.startsWith('image/'));
    if (!w || snapshot(w).organisation.publication_status !== 'live' || !m) return res.sendStatus(404);
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.type(m.mime_type).sendFile(path.join(directory, m.id), { dotfiles: 'allow' });
  });

  return { router, publicPortal, publicAdvertising: advertising.publicRouter };
}

module.exports = { createWorkspaceRoutes, plans };
