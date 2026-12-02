const express = require('express');
const crypto = require('crypto');
const { bannerInvoicePdf } = require('./bannerInvoice');
const razorpay = require('../services/razorpay');

// Banner advertising is billed separately from organisation subscriptions. It uses
// BANNER_RAZORPAY_KEY_ID/SECRET when set, otherwise the main RAZORPAY_KEY_ID/SECRET.
const bannerGatewayConfig = () => razorpay.gatewayConfig('banner');
const bannerKeyId = () => razorpay.credentials('banner').key;
const webhookSecret = () => (process.env.BANNER_RAZORPAY_WEBHOOK_SECRET || process.env.RAZORPAY_WEBHOOK_SECRET || '').trim();

const problem = razorpay.problem;

function validateCapturedBannerPayment(invoice, payment, paymentId) {
  razorpay.validateCaptured(payment, { paymentId, orderId: invoice.order_id, amountPaise: invoice.total * 100 });
}
function validateBannerSignature(orderId, paymentId, signature, secret) {
  razorpay.verifySignature(orderId, paymentId, signature, secret);
}

/**
 * Razorpay billing for prepaid banner bookings. One booking = one Razorpay order for its full total.
 *
 * Hooks supplied by the booking module:
 *   findCampaign(orgId, campaignId)    → booking (throws 404 when it is not this organisation's)
 *   holdForPayment(orgId, campaignId)  → booking, after checking/renewing its hold; throws when it cannot be paid
 *   settle(campaignId, payment)        → { result: 'confirmed' | 'already' } or { refund: reason }
 *   markRefunded(campaignId, refund)
 * `gatewayFactory` is only overridden by the isolated billing test.
 */
function createBannerBilling({ invoiceStore, findCampaign, holdForPayment, settle, markRefunded, gatewayFactory }) {
  const gatewayOf = gatewayFactory || (() => razorpay.gatewayClient('banner'));
  const client = () => {
    if (!bannerGatewayConfig().enabled) problem('Online payments are not available right now. Razorpay keys are not configured on the server.', 503);
    return gatewayOf();
  };
  const publicInvoice = i => ({
    order_id: i.order_id, invoice_number: i.invoice_number, total: i.total, status: i.status, payment_id: i.payment_id || null,
    paid_at: i.paid_at || null, refund_id: i.refund_id || null, refund_reason: i.refund_reason || null, refunded_at: i.refunded_at || null,
    created_at: i.created_at, test: Boolean(i.key_id?.startsWith('rzp_test_')),
  });
  const itemsOf = c => c.hour_list.map(h => ({ slot_id: h.starts_at, starts_at: h.starts_at, ends_at: h.ends_at, rate: c.rate }));

  // One payment action per key at a time in this process (other servers are kept safe by settle()'s compare-and-set).
  const locks = new Map();
  function withLock(key, task) {
    const previous = locks.get(key) || Promise.resolve();
    const run = previous.then(task, task);
    const tail = run.catch(() => {});
    locks.set(key, tail);
    tail.then(() => { if (locks.get(key) === tail) locks.delete(key); });
    return run;
  }

  async function refundPayment(gateway, paymentId, reason) {
    const latest = await gateway.payments.fetch(paymentId);
    const remaining = Number(latest?.amount || 0) - Number(latest?.amount_refunded || 0);
    if (remaining <= 0) return { id: null, already: true };
    return gateway.payments.refund(paymentId, { amount: remaining, notes: { reason: String(reason).slice(0, 250) } });
  }

  /** Applies a verified, captured payment: confirms the booking, or refunds it when the booking can no longer be honoured. */
  async function finalize(invoice, payment, gateway) {
    const outcome = await settle(invoice.campaign_id, payment);
    if (outcome.result) {
      if (invoice.status !== 'paid') {
        Object.assign(invoice, { status: 'paid', payment_id: payment.id, payment_method: payment.method || null, paid_at: new Date().toISOString() });
        await invoiceStore.update(invoice.order_id, invoice);
      }
      return { invoice, refunded: false };
    }
    console.warn(`Banner payment ${payment.id} for order ${invoice.order_id} is being refunded: ${outcome.refund}`);
    const refund = await refundPayment(gateway, payment.id, outcome.refund);
    Object.assign(invoice, { status: 'refunded', payment_id: payment.id, refund_id: refund?.id || null, refund_reason: outcome.refund, refunded_at: new Date().toISOString() });
    await invoiceStore.update(invoice.order_id, invoice);
    await markRefunded(invoice.campaign_id, refund);
    return { invoice, refunded: true };
  }

  const resultJson = ({ invoice, refunded }) => ({
    invoice: publicInvoice(invoice), refunded,
    message: refunded ? `Your payment was received but could not be applied: ${invoice.refund_reason} A full refund has been started; Razorpay returns it to the original payment method in 5–7 working days.` : 'Payment verified. Your banner booking is confirmed.',
  });

  const router = express.Router({ mergeParams: true });

  router.get('/campaigns/:campaignId/tariff', async (req, res, next) => {
    try {
      const organisationId = res.locals.workspace.organisation.id;
      const campaign = await findCampaign(organisationId, String(req.params.campaignId));
      const invoices = await invoiceStore.findByCampaign(campaign.id, organisationId);
      res.json({ campaign, name: campaign.name, items: itemsOf(campaign), total: campaign.total, currency: 'INR', gateway: bannerGatewayConfig(), invoices: invoices.map(publicInvoice) });
    } catch (e) { next(e); }
  });

  router.post('/campaigns/:campaignId/order', async (req, res, next) => {
    const organisationId = res.locals.workspace.organisation.id;
    try {
      const result = await withLock(`order:${organisationId}:${req.params.campaignId}`, async () => {
        const gateway = client();
        const campaign = await holdForPayment(organisationId, String(req.params.campaignId));
        const key = bannerKeyId();
        const existing = await invoiceStore.findByCampaign(campaign.id, organisationId);
        if (existing.some(i => i.status === 'paid')) problem('This booking is already paid.', 409);
        let invoice = existing.find(i => i.status === 'pending' && i.key_id === key && i.total === campaign.total);
        if (!invoice) {
          const order = await gateway.orders.create({ amount: campaign.total * 100, currency: 'INR', receipt: `banner_${crypto.randomUUID().slice(0, 28)}`, notes: { purpose: 'banner_advertising', organisation_id: String(organisationId), campaign_id: campaign.id } });
          invoice = {
            campaign_id: campaign.id, name: campaign.name, items: itemsOf(campaign), total: campaign.total,
            invoice_number: `BAN-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${crypto.randomUUID().slice(0, 8).toUpperCase()}`,
            organisation_name: res.locals.workspace.organisation.organisation_name || `Organisation ${organisationId}`, organisation_id: organisationId,
            order_id: order.id, key_id: key, status: 'pending', created_at: new Date().toISOString(),
          };
          await invoiceStore.create(invoice);
        }
        const contacts = res.locals.workspace.contacts || {};
        return { order_id: invoice.order_id, amount: invoice.total * 100, currency: 'INR', key_id: key, mode: bannerGatewayConfig().mode, name: campaign.name, hold_expires_at: campaign.hold_expires_at, prefill: { name: contacts.contact_person_name || '', email: contacts.email || '', contact: contacts.phone || '' } };
      });
      res.json(result);
    } catch (e) { next(e); }
  });

  router.post('/campaigns/:campaignId/verify', async (req, res, next) => {
    try {
      const organisationId = res.locals.workspace.organisation.id;
      const orderId = req.body.razorpay_order_id;
      if (typeof orderId !== 'string') problem('Payment verification details are missing.');
      const result = await withLock(`pay:${orderId}`, async () => {
        const invoice = await invoiceStore.findByOrderId(orderId);
        if (!invoice || invoice.campaign_id !== req.params.campaignId || invoice.organisation_id !== organisationId) problem('Banner payment order not found.', 404);
        if (invoice.status === 'paid' || invoice.status === 'refunded') return { invoice, refunded: invoice.status === 'refunded' };
        const gateway = client();
        if (invoice.key_id !== bannerKeyId()) problem('This order was created with a previous Razorpay key. Contact the portal administrator.', 409);
        const paymentId = req.body.razorpay_payment_id;
        if (typeof paymentId !== 'string' || typeof req.body.razorpay_signature !== 'string') problem('Payment verification details are missing.');
        validateBannerSignature(invoice.order_id, paymentId, req.body.razorpay_signature, razorpay.credentials('banner').secret);
        const payment = await razorpay.fetchCapturedPayment(gateway, paymentId, invoice.total * 100);
        validateCapturedBannerPayment(invoice, payment, paymentId);
        return finalize(invoice, payment, gateway);
      });
      res.json(resultJson(result));
    } catch (e) { next(e); }
  });

  router.get('/campaigns/:campaignId/invoices/:orderId/download', async (req, res, next) => {
    try {
      const invoice = await invoiceStore.findByOrderId(req.params.orderId);
      if (!invoice || invoice.campaign_id !== req.params.campaignId || invoice.organisation_id !== res.locals.workspace.organisation.id || invoice.status !== 'paid') return next(Object.assign(new Error('Paid banner invoice not found.'), { status: 404 }));
      const number = invoice.invoice_number || `BAN-${invoice.order_id}`;
      const pdf = bannerInvoicePdf({ number, organisation: invoice.organisation_name || `Organisation ${invoice.organisation_id}`, campaign: invoice.name, order: invoice.order_id, payment: invoice.payment_id, paidAt: invoice.paid_at, total: invoice.total, mode: invoice.key_id?.startsWith('rzp_test_') ? 'TEST PAYMENT' : 'PAID', items: invoice.items });
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="${number.replace(/[^A-Za-z0-9-]/g, '')}.pdf"`);
      res.setHeader('Cache-Control', 'private, no-store');
      res.send(pdf);
    } catch (e) { next(e); }
  });

  // Recovers payments whose browser callback never arrived. Never charges again.
  router.post('/campaigns/:campaignId/reconcile', async (req, res, next) => {
    try {
      const organisationId = res.locals.workspace.organisation.id;
      const campaign = await findCampaign(organisationId, String(req.params.campaignId));
      const gateway = client();
      const pending = (await invoiceStore.findByCampaign(campaign.id, organisationId)).filter(i => i.status === 'pending' && i.key_id === bannerKeyId());
      let recovered = 0, refunded = 0;
      for (const candidate of pending) {
        await withLock(`pay:${candidate.order_id}`, async () => {
          const invoice = await invoiceStore.findByOrderId(candidate.order_id);
          if (!invoice || invoice.status !== 'pending') return;
          const payment = await razorpay.findCapturedForOrder(gateway, invoice.order_id, invoice.total * 100);
          if (!payment || payment.status !== 'captured') return;
          validateCapturedBannerPayment(invoice, payment, payment.id);
          const outcome = await finalize(invoice, payment, gateway);
          if (outcome.refunded) refunded++; else recovered++;
        });
      }
      res.json({ recovered, refunded, message: recovered ? 'Payment found and verified with Razorpay. Your booking is confirmed.' : refunded ? 'A payment was found but could not be applied, so it has been refunded.' : 'No completed payment found for this booking yet.' });
    } catch (e) { next(e); }
  });

  /**
   * Razorpay webhook (Dashboard → Webhooks → events payment.captured and order.paid).
   * Signed with BANNER_RAZORPAY_WEBHOOK_SECRET (or RAZORPAY_WEBHOOK_SECRET). Orders that are not
   * banner bookings are acknowledged and ignored. A non-2xx answer makes Razorpay retry later.
   */
  async function webhook(req, res) {
    try {
      const secret = webhookSecret();
      if (!secret) return res.status(503).json({ error: 'Webhook secret is not configured.' });
      const signature = req.get('x-razorpay-signature');
      const raw = req.rawBody;
      if (!Buffer.isBuffer(raw) || typeof signature !== 'string' || !/^[a-f0-9]{64}$/i.test(signature)) return res.status(400).json({ error: 'Invalid webhook signature.' });
      const expected = crypto.createHmac('sha256', secret).update(raw).digest('hex');
      if (!crypto.timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(signature, 'hex'))) return res.status(400).json({ error: 'Invalid webhook signature.' });
      const event = req.body?.event;
      const entity = req.body?.payload?.payment?.entity;
      const orderId = entity?.order_id || req.body?.payload?.order?.entity?.id;
      if (!['payment.captured', 'order.paid'].includes(event) || !orderId || !entity?.id) return res.json({ ok: true, ignored: true });
      const known = await invoiceStore.findByOrderId(orderId);
      if (!known) return res.json({ ok: true, ignored: true });
      if (known.key_id !== bannerKeyId()) { console.warn(`Banner webhook for order ${orderId} uses an old Razorpay key; ignored.`); return res.json({ ok: true, ignored: true }); }
      await withLock(`pay:${orderId}`, async () => {
        const invoice = await invoiceStore.findByOrderId(orderId);
        if (!invoice || invoice.status !== 'pending') return;
        const gateway = client();
        // Re-read the payment from Razorpay instead of trusting the webhook body.
        const payment = await razorpay.fetchCapturedPayment(gateway, entity.id, invoice.total * 100);
        validateCapturedBannerPayment(invoice, payment, entity.id);
        await finalize(invoice, payment, gateway);
      });
      res.json({ ok: true });
    } catch (error) {
      console.error('Banner Razorpay webhook failed:', error);
      res.status(500).json({ error: 'Webhook processing failed.' });
    }
  }

  return { router, webhook };
}

module.exports = { bannerGatewayConfig, validateCapturedBannerPayment, validateBannerSignature, createBannerBilling };
