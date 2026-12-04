const express = require('express');
const { existsSync, readFileSync, writeFileSync, renameSync, unlinkSync } = require('fs');
const path = require('path');
const crypto = require('crypto');
const multer = require('multer');
const { createBannerAdvertising } = require('./bannerAdvertising');
const { pdfFromLines } = require('./bannerInvoice');
const { createTeacherLinks } = require('./teacherLinks');
const razorpay = require('../services/razorpay');

const plans = [
  { id: 1, name: 'Quarterly', duration_months: 3, base_price: 499 },
  { id: 2, name: 'Half-Yearly', duration_months: 6, base_price: 899 },
  { id: 3, name: 'Annual', duration_months: 12, base_price: 1599 },
];

function fail(message, status = 400) { throw Object.assign(new Error(message), { status }); }
function text(value, max = 5000) { return typeof value === 'string' ? value.trim().slice(0, max) : ''; }
function validUrl(value) { if (!value) return true; try { return ['http:', 'https:'].includes(new URL(value).protocol); } catch { return false; } }

// Organisation workspaces (profile, location, contacts, media, subscription, comments,
// Go Live and banner advertising), stored in Cassandra (AstraDB).
function createWorkspaceRoutes({ directory, basePath, authenticate, accounts, demo, store }) {
  const workspaceStore = store.workspaces;
  const mediaStore = store.media;

  // Load demo workspace if no workspaces exist
  async function ensureDemoWorkspace() {
    const all = await workspaceStore.findAll();
    if (all.length === 0) {
      const demoWs = {
        organisation: demo.organisation, location: demo.location, contacts: demo.contact,
        social: [], media: [], subscription: null, payments: [],
        settings: { email_updates: true, show_phone: true, show_email: true },
        activity: [{ id: crypto.randomUUID(), message: 'Demo academy created. Welcome to your workspace!', at: new Date().toISOString() }],
      };
      await workspaceStore.create({ ownerUserId: demo.user.id, data: demoWs });
    }
  }

  const advertising = createBannerAdvertising(directory, async (w, message) => {
    await record(w, message);
  }, basePath, store);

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

  async function record(w, message) {
    w.activity ||= [];
    w.activity.unshift({ id: crypto.randomUUID(), message, at: new Date().toISOString() });
    w.activity = w.activity.slice(0, 30);
    w.organisation.updated_at = new Date().toISOString();
    await workspaceStore.update(w.id, w);
  }

  function snapshot(w) {
    w.comments ||= [];
    delete w.teacher_links;
    const checks = checklist(w);
    w.organisation.profile_completion_percentage = checks.filter(c => c.complete).length * 25;
    if (w.subscription?.status === 'active' && new Date(w.subscription.end_date) < new Date()) { w.subscription.status = 'expired'; w.organisation.publication_status = 'expired'; }
    return { ...w, media: mediaList(w), checklist: checks, profile_completion: w.organisation.profile_completion_percentage, plan: plans.find(p => p.id === w.subscription?.plan_id) || null, checkout_plan: plans.find(p => p.id === (w.pending_subscription || w.subscription)?.plan_id) || null, plans, payment_orders: undefined, gateway: razorpay.gatewayConfig('subscription'), mode: 'cassandra' };
  }

  const router = express.Router();
  router.use(authenticate);

  // Load workspace helper
  async function loadWorkspace(req, res, next) {
    try {
      const w = await workspaceStore.findById(Number(req.params.id));
      if (!w) return res.status(404).json({ error: 'Organisation not found.' });
      if (w.organisation.owner_user_id !== req.user.id && req.user.role !== 'admin') return res.status(403).json({ error: 'You cannot access this organisation.' });
      res.locals.workspace = w;
      next();
    } catch (error) {
      next(error);
    }
  }

  router.get('/my', async (req, res, next) => {
    try {
      const wss = await workspaceStore.findByOwner(req.user.id);
      res.json(wss.map(w => snapshot(w).organisation));
    } catch (error) { next(error); }
  });

  router.post('/', async (req, res, next) => {
    try {
      const fields = ['organisation_name', 'category', 'description', 'address', 'city', 'state', 'pin_code', 'website_url'];
      const organisation = Object.fromEntries(fields.map(k => [k, text(req.body[k])]));
      if (!organisation.organisation_name || !organisation.description || !organisation.city) fail('Name, description and city are required.');
      if (!validUrl(organisation.website_url)) fail('Enter a valid HTTP or HTTPS website.');
      const data = {
        organisation: { ...organisation, publication_status: 'draft', created_at: new Date().toISOString() },
        location: {}, contacts: {}, social: [], media: [], subscription: null, payments: [],
        settings: { email_updates: true, show_phone: true, show_email: true },
        activity: [], comments: [],
      };
      const w = await workspaceStore.create({ ownerUserId: req.user.id, data });
      await record(w, 'Organisation created');
      res.status(201).json(snapshot(w).organisation);
    } catch (error) { next(error); }
  });

  const teacherLinks = createTeacherLinks({ store, basePath, record });

  router.get('/:id/workspace', loadWorkspace, (_req, res) => res.json(snapshot(res.locals.workspace)));
  router.use('/:id/teachers', loadWorkspace, teacherLinks.orgRouter);
  router.use('/:id/advertising', loadWorkspace, advertising.router);
  router.get('/:id/dashboard', loadWorkspace, (_req, res) => res.json(snapshot(res.locals.workspace)));
  router.get('/:id', loadWorkspace, (_req, res) => res.json(res.locals.workspace.organisation));

  router.post('/:id/go-live', loadWorkspace, async (req, res, next) => {
    try {
      const w = res.locals.workspace;
      snapshot(w);
      if (checklist(w).some(c => !c.complete)) fail('Complete your profile before going live.');
      w.organisation.go_live_requested = true;
      w.organisation.publication_status = w.subscription?.status === 'active' ? 'live' : 'pending_payment';
      await record(w, w.organisation.publication_status === 'live' ? 'Listing published' : 'Go Live requested. Complete payment to publish your listing.');
      res.json(snapshot(w));
    } catch (error) { next(error); }
  });

  router.post('/:id/renewal', loadWorkspace, async (req, res, next) => {
    try {
      const w = res.locals.workspace;
      const plan = plans.find(p => p.id === Number(req.body.plan_id));
      if (!plan) fail('Choose a valid renewal plan.');
      w.pending_subscription = { id: crypto.randomUUID(), plan_id: plan.id, status: 'pending_payment', created_at: new Date().toISOString() };
      await record(w, `${plan.name} renewal selected. Current access remains unchanged until payment.`);
      res.json(snapshot(w));
    } catch (error) { next(error); }
  });

  router.delete('/:id/renewal', loadWorkspace, async (req, res, next) => {
    try {
      const w = res.locals.workspace;
      if (!w.pending_subscription) fail('There is no pending renewal.', 404);
      w.pending_subscription = null;
      await record(w, 'Pending renewal cancelled. Existing subscription is unchanged.');
      res.json(snapshot(w));
    } catch (error) { next(error); }
  });

  router.get('/:id/comments', loadWorkspace, (_req, res) => res.json(res.locals.workspace.comments || []));

  router.post('/:id/comments', loadWorkspace, async (req, res, next) => {
    try {
      const w = res.locals.workspace;
      const body = text(req.body.body, 2001);
      if (!body || body.length > 2000) fail('Write a comment between 1 and 2,000 characters.');
      w.comments ||= [];
      const authorName = accounts.displayName(req.user.id);
      w.comments.unshift({ id: crypto.randomUUID(), body, author_id: req.user.id, author_name: authorName, created_at: new Date().toISOString() });
      await record(w, 'A workspace comment was added');
      res.status(201).json(snapshot(w));
    } catch (error) { next(error); }
  });

  router.put('/:id/comments/:commentId', loadWorkspace, async (req, res, next) => {
    try {
      const w = res.locals.workspace;
      const comment = w.comments?.find(c => c.id === req.params.commentId);
      if (!comment) fail('Comment not found.', 404);
      if (comment.author_id !== req.user.id) fail('Only the author can edit this comment.', 403);
      const body = text(req.body.body, 2001);
      if (!body || body.length > 2000) fail('Write a comment between 1 and 2,000 characters.');
      Object.assign(comment, { body, updated_at: new Date().toISOString() });
      await record(w, 'A workspace comment was edited');
      res.json(snapshot(w));
    } catch (error) { next(error); }
  });

  router.delete('/:id/comments/:commentId', loadWorkspace, async (req, res, next) => {
    try {
      const w = res.locals.workspace;
      const comment = w.comments?.find(c => c.id === req.params.commentId);
      if (!comment) fail('Comment not found.', 404);
      w.comments = w.comments.filter(c => c.id !== comment.id);
      await record(w, 'A workspace comment was deleted');
      res.json(snapshot(w));
    } catch (error) { next(error); }
  });

  router.put('/:id', loadWorkspace, async (req, res, next) => {
    try {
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
      await record(w, 'Organisation details updated');
      res.json(snapshot(w));
    } catch (error) { next(error); }
  });

  for (const section of ['location', 'contacts', 'social', 'settings']) {
    router.get(`/:id/${section}`, loadWorkspace, (_req, res) => res.json(res.locals.workspace[section]));

    router.put(`/:id/${section}`, loadWorkspace, async (req, res, next) => {
      try {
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
        } else {
          w.settings = { email_updates: Boolean(req.body.email_updates), show_phone: Boolean(req.body.show_phone), show_email: Boolean(req.body.show_email) };
        }
        await record(w, `${section.charAt(0).toUpperCase() + section.slice(1)} updated`);
        res.json(snapshot(w));
      } catch (error) { next(error); }
    });
  }

  // ── Media upload ────────────────────────────────────────────────────────────
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 }, fileFilter: (_req, file, cb) => cb(null, ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'].includes(file.mimetype)) });

  router.get('/:id/media', loadWorkspace, (_req, res) => res.json(mediaList(res.locals.workspace)));

  router.post('/:id/media', loadWorkspace, upload.single('file'), async (req, res, next) => {
    try {
      if (!req.file) fail('Choose a JPG, PNG, WebP image or PDF, up to 5 MB.');
      const w = res.locals.workspace;
      const id = crypto.randomUUID();
      const file = req.file;
      const { uploadToStorage, detectFileType } = require('../services/s3Storage');
      // Trust the file's bytes, not the name or browser-declared type (e.g. a renamed .heic or an HTML file).
      const mimeType = detectFileType(file.buffer);
      if (!mimeType) fail('This file is not a valid JPG, PNG, WebP image or PDF. Export it in one of those formats and upload it again.');

      // Store file in S3 (or local disk as fallback)
      const storageKey = `org-media/${w.organisation.id}/${id}`;
      await uploadToStorage(storageKey, file.buffer, mimeType);

      const fileName = text(file.originalname, 200) || `upload-${id.slice(0, 8)}`;
      const media = { id, file_name: fileName, mime_type: mimeType, file_size: file.size, media_type: mimeType === 'application/pdf' ? 'document' : 'photo', created_at: new Date().toISOString() };
      w.media.unshift({ ...media, s3_url: mediaUrl(w, media) });
      await record(w, `Uploaded ${fileName}`);
      res.status(201).json(snapshot(w));
    } catch (error) {
      if (error instanceof multer.MulterError) return res.status(400).json({ error: 'Upload failed. Maximum file size is 5 MB.' });
      next(error);
    }
  });

  router.get('/:id/media/:mediaId/content', loadWorkspace, async (req, res, next) => {
    try {
      const media = res.locals.workspace.media.find(m => m.id === req.params.mediaId);
      if (!media) return res.status(404).json({ error: 'File not found.' });
      const { getFromStorage, sendStoredFile } = require('../services/s3Storage');
      const buffer = await getFromStorage(`org-media/${res.locals.workspace.organisation.id}/${media.id}`);
      if (!buffer) return res.status(404).json({ error: 'This image file is missing on the server. Upload it again.' });
      sendStoredFile(res, buffer, { type: media.mime_type, cache: 'private, max-age=300', filename: media.file_name });
    } catch (error) { next(error); }
  });

  router.delete('/:id/media/:mediaId', loadWorkspace, async (req, res, next) => {
    try {
      const w = res.locals.workspace;
      const media = w.media.find(m => m.id === req.params.mediaId);
      if (!media) fail('File not found.', 404);
      const { deleteFromStorage } = require('../services/s3Storage');
      await deleteFromStorage(`org-media/${w.organisation.id}/${media.id}`).catch(() => {});
      w.media = w.media.filter(m => m.id !== media.id);
      if (!w.media.some(m => m.mime_type.startsWith('image/')) && w.organisation.publication_status === 'live') w.organisation.publication_status = 'draft';
      await record(w, `Removed ${media.file_name}`);
      res.json(snapshot(w));
    } catch (error) { next(error); }
  });

  // ── Subscription ────────────────────────────────────────────────────────────
  router.post('/:id/subscription', loadWorkspace, async (req, res, next) => {
    try {
      const w = res.locals.workspace;
      if (w.subscription?.status === 'active' && new Date(w.subscription.end_date) > new Date()) fail('Your plan is already active. You can choose another plan after it expires.');
      const plan = plans.find(p => p.id === Number(req.body.plan_id));
      if (!plan) fail('Choose a valid plan.');
      w.subscription = { id: crypto.randomUUID(), plan_id: plan.id, status: 'pending_payment', created_at: new Date().toISOString() };
      await record(w, `${plan.name} plan selected`);
      res.json(snapshot(w));
    } catch (error) { next(error); }
  });

  // ── Razorpay subscription payments ─────────────────────────────────────────
  // Flow: POST payment/order → Razorpay Checkout in the browser → POST payment/verify
  // (signature + captured amount checked with Razorpay). POST payment/reconcile recovers
  // a payment when the browser closed before verification finished.
  const paymentLocks = new Set();
  async function withPaymentLock(id, task) {
    if (paymentLocks.has(id)) fail('A payment for this organisation is already being processed. Please wait a moment.', 409);
    paymentLocks.add(id);
    try { return await task(); } finally { paymentLocks.delete(id); }
  }

  function activateSubscription(w, order, payment) {
    const plan = plans.find(p => p.id === order.plan_id);
    if (!plan) fail('The plan for this payment no longer exists. Contact support with your payment reference.', 409);
    const paidAt = new Date();
    const current = w.subscription?.status === 'active' && new Date(w.subscription.end_date) > paidAt ? w.subscription : null;
    const renewalStart = current ? new Date(current.end_date) : paidAt;
    const start = current?.start_date ? new Date(current.start_date) : paidAt;
    const end = new Date(renewalStart), originalDay = end.getDate();
    end.setDate(1); end.setMonth(end.getMonth() + plan.duration_months);
    const lastDay = new Date(end.getFullYear(), end.getMonth() + 1, 0).getDate();
    end.setDate(Math.min(originalDay, lastDay));
    w.subscription = { id: order.subscription_id, plan_id: plan.id, status: 'active', created_at: w.subscription?.created_at || order.created_at, start_date: start.toISOString(), end_date: end.toISOString() };
    if (w.pending_subscription) w.pending_subscription = null;
    if (w.organisation.go_live_requested && checklist(w).every(c => c.complete)) w.organisation.publication_status = 'live';
    order.status = 'paid'; order.payment_id = payment.id; order.paid_at = paidAt.toISOString();
    w.payments ||= [];
    w.payments.unshift({
      id: `GS-SUB-${paidAt.toISOString().slice(0, 10).replace(/-/g, '')}-${crypto.randomUUID().slice(0, 8).toUpperCase()}`,
      plan_name: plan.name, amount: order.amount_paise / 100, tax_amount: Math.round(plan.base_price * 18) / 100,
      status: 'completed', gateway: 'razorpay', mode: order.key_id.startsWith('rzp_test_') ? 'test' : 'live',
      razorpay_order_id: order.order_id, razorpay_payment_id: payment.id, method: payment.method || null,
      created_at: paidAt.toISOString(),
    });
    return plan;
  }

  router.post('/:id/payment/order', loadWorkspace, async (req, res, next) => {
    try {
      const result = await withPaymentLock(res.locals.workspace.id, async () => {
        const w = res.locals.workspace;
        const gateway = razorpay.gatewayClient('subscription');
        const checkout = w.pending_subscription || w.subscription;
        if (!checkout || checkout.status !== 'pending_payment') fail('Select a subscription plan first.');
        const plan = plans.find(p => p.id === checkout.plan_id);
        if (!plan) fail('Choose a valid plan.');
        const amountPaise = Math.round(plan.base_price * 118); // plan price + 18% GST, in paise
        const keyId = razorpay.credentials('subscription').key;
        w.payment_orders ||= [];
        let order = w.payment_orders.find(o => o.status === 'created' && o.subscription_id === checkout.id && o.plan_id === plan.id && o.amount_paise === amountPaise && o.key_id === keyId);
        if (!order) {
          const created = await gateway.orders.create({
            amount: amountPaise, currency: 'INR', receipt: `org_${w.organisation.id}_${crypto.randomUUID().slice(0, 20)}`,
            notes: { purpose: 'organisation_subscription', organisation_id: String(w.organisation.id), plan: plan.name, subscription_id: checkout.id },
          });
          order = { order_id: created.id, subscription_id: checkout.id, plan_id: plan.id, amount_paise: amountPaise, key_id: keyId, kind: w.pending_subscription ? 'renewal' : 'new', status: 'created', created_at: new Date().toISOString() };
          w.payment_orders.unshift(order);
          w.payment_orders = w.payment_orders.slice(0, 20);
          await workspaceStore.update(w.id, w);
        }
        return {
          order_id: order.order_id, amount: order.amount_paise, currency: 'INR', key_id: order.key_id, mode: razorpay.gatewayConfig('subscription').mode,
          name: 'GrowSmart', description: `${plan.name} listing plan · ${w.organisation.organisation_name}`,
          prefill: { name: w.contacts?.contact_person_name || '', email: w.contacts?.email || req.user.email || '', contact: w.contacts?.phone || '' },
        };
      });
      res.json(result);
    } catch (error) { next(error); }
  });

  router.post('/:id/payment/verify', loadWorkspace, async (req, res, next) => {
    try {
      const { razorpay_order_id: orderId, razorpay_payment_id: paymentId, razorpay_signature: signature } = req.body || {};
      if (typeof orderId !== 'string' || typeof paymentId !== 'string' || typeof signature !== 'string') fail('Payment verification details are missing.');
      const result = await withPaymentLock(res.locals.workspace.id, async () => {
        const w = await workspaceStore.findById(res.locals.workspace.id) || res.locals.workspace; // freshest copy inside the lock
        const order = (w.payment_orders || []).find(o => o.order_id === orderId);
        if (!order) fail('Payment order not found for this organisation.', 404);
        if (order.status === 'paid') return snapshot(w);
        const { key, secret } = razorpay.credentials('subscription');
        if (order.key_id !== key) fail('This order was created with a previous Razorpay key. Contact support with your payment reference.', 409);
        razorpay.verifySignature(order.order_id, paymentId, signature, secret);
        const gateway = razorpay.gatewayClient('subscription');
        const payment = await razorpay.fetchCapturedPayment(gateway, paymentId, order.amount_paise);
        razorpay.validateCaptured(payment, { paymentId, orderId: order.order_id, amountPaise: order.amount_paise });
        const plan = activateSubscription(w, order, payment);
        await record(w, `Payment received via Razorpay (${paymentId}); ${plan.name} plan activated`);
        return snapshot(w);
      });
      res.json(result);
    } catch (error) { next(error); }
  });

  router.post('/:id/payment/reconcile', loadWorkspace, async (req, res, next) => {
    try {
      const result = await withPaymentLock(res.locals.workspace.id, async () => {
        const w = await workspaceStore.findById(res.locals.workspace.id) || res.locals.workspace;
        const keyId = razorpay.credentials('subscription').key;
        const pending = (w.payment_orders || []).filter(o => o.status === 'created' && o.key_id === keyId);
        if (!pending.length) return { ...snapshot(w), reconcile: { recovered: 0 } };
        const gateway = razorpay.gatewayClient('subscription');
        let recovered = 0;
        // Oldest first so renewals stack in the order they were paid.
        for (const order of [...pending].reverse()) {
          const payment = await razorpay.findCapturedForOrder(gateway, order.order_id, order.amount_paise);
          if (!payment || payment.status !== 'captured') continue;
          razorpay.validateCaptured(payment, { paymentId: payment.id, orderId: order.order_id, amountPaise: order.amount_paise });
          const plan = activateSubscription(w, order, payment);
          await record(w, `Payment confirmed with Razorpay (${payment.id}); ${plan.name} plan activated`);
          recovered++;
        }
        return { ...snapshot(w), reconcile: { recovered } };
      });
      res.json(result);
    } catch (error) { next(error); }
  });

  router.get('/:id/payments/:paymentId/receipt', loadWorkspace, (req, res, next) => {
    try {
      const w = res.locals.workspace;
      const p = (w.payments || []).find(x => x.id === req.params.paymentId && x.gateway === 'razorpay');
      if (!p) fail('Receipt not found.', 404);
      const time = value => new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' }).format(new Date(value));
      const base = p.amount - p.tax_amount;
      const pdf = pdfFromLines([
        'GROWSMART - ORGANISATION LISTING SUBSCRIPTION', 'PAYMENT RECEIPT', '',
        `Receipt: ${p.id}`, `Status: ${p.mode === 'test' ? 'TEST PAYMENT' : 'PAID'}`, `Paid on: ${time(p.created_at)} IST`, '',
        `Billed to: ${w.organisation.organisation_name}`,
        ...(w.contacts?.email ? [`Email: ${w.contacts.email}`] : []),
        ...(w.organisation.address ? [`Address: ${[w.organisation.address, w.organisation.city, w.organisation.state, w.organisation.pin_code].filter(Boolean).join(', ')}`] : []), '',
        `Plan: ${p.plan_name}`, `Plan price: INR ${base.toFixed(2)}`, `GST (18%): INR ${p.tax_amount.toFixed(2)}`, `TOTAL PAID: INR ${p.amount.toFixed(2)}`, '',
        `Razorpay order: ${p.razorpay_order_id}`, `Payment reference: ${p.razorpay_payment_id}`, ...(p.method ? [`Payment method: ${p.method}`] : []), '',
        'Payment category: Organisation listing subscription.',
        ...(p.mode === 'test' ? ['Razorpay test transaction - no real funds collected.'] : []),
      ]);
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="${p.id.replace(/[^A-Za-z0-9-]/g, '')}.pdf"`);
      res.setHeader('Cache-Control', 'private, no-store');
      res.send(pdf);
    } catch (error) { next(error); }
  });

  router.post('/:id/publish', loadWorkspace, async (req, res, next) => {
    try {
      const w = res.locals.workspace;
      snapshot(w);
      if (req.body.publish === false) { w.organisation.publication_status = 'draft'; w.organisation.go_live_requested = false; await record(w, 'Listing returned to draft'); return res.json(snapshot(w)); }
      if (checklist(w).some(c => !c.complete)) fail('Complete all four profile sections before publishing.');
      if (w.subscription?.status !== 'active') fail('Activate a subscription before publishing.');
      w.organisation.publication_status = 'live';
      await record(w, 'Listing published');
      res.json(snapshot(w));
    } catch (error) { next(error); }
  });

  // eslint-disable-next-line no-unused-vars
  router.use((error, req, res, _next) => {
    if (!error.status) console.error(`Organisation workspace error (${req.method} ${req.originalUrl}):`, error);
    res.status(error.status || 500).json({ error: error.status ? error.message : 'Something went wrong. Please try again.' });
  });

  // ── Public portal ──────────────────────────────────────────────────────────
  const publicPortal = express.Router();

  publicPortal.get('/:id', async (req, res, next) => {
    try {
      const w = await workspaceStore.findById(Number(req.params.id));
      if (!w || snapshot(w).organisation.publication_status !== 'live') return res.status(404).json({ error: 'This listing is not published.' });
      const { organisation_name, category, description, address, city, state, pin_code, website_url } = w.organisation;
      res.json({
        organisation: { id: w.organisation.id, organisation_name, category, description, address, city, state, pin_code, website_url },
        location: w.location,
        social: w.social,
        contacts: {
          contact_person_name: w.contacts.contact_person_name,
          designation: w.contacts.designation,
          email: w.settings.show_email ? w.contacts.email : null,
          phone: w.settings.show_phone ? w.contacts.phone : null,
        },
        media: w.media.filter(m => m.mime_type.startsWith('image/')).map(m => ({ id: m.id, file_name: m.file_name, url: `${basePath}/public/organisations/${w.organisation.id}/media/${m.id}` })),
      });
    } catch (error) { next(error); }
  });

  publicPortal.get('/:id/media/:mediaId', async (req, res, next) => {
    try {
      const w = await workspaceStore.findById(Number(req.params.id));
      const m = w?.media.find(m => m.id === req.params.mediaId && m.mime_type.startsWith('image/'));
      if (!w || snapshot(w).organisation.publication_status !== 'live' || !m) return res.sendStatus(404);
      const { getFromStorage, sendStoredFile } = require('../services/s3Storage');
      const buffer = await getFromStorage(`org-media/${w.organisation.id}/${m.id}`);
      if (!buffer) return res.sendStatus(404);
      // A media id never changes content, so browsers can reuse it; short enough that unpublishing takes effect soon.
      sendStoredFile(res, buffer, { type: m.mime_type, cache: 'public, max-age=3600', crossOrigin: true });
    } catch (error) { next(error); }
  });

  // Ensure demo workspace exists on startup
  ensureDemoWorkspace().catch(err => console.error('Failed to ensure demo workspace:', err));

  return { router, publicPortal, publicAdvertising: advertising.publicRouter, teacherRouter: teacherLinks.teacherRouter };
}

module.exports = { createWorkspaceRoutes, plans };