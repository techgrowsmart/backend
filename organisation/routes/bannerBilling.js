const express = require('express');
const Razorpay = require('razorpay');
const crypto = require('crypto');
const path = require('path');
const { existsSync, readFileSync, writeFileSync, renameSync } = require('fs');
const { bannerInvoicePdf } = require('./bannerInvoice');

// Banner advertising uses its own Razorpay keys, never the subscription keys.
function bannerGatewayConfig() {
  const key = process.env.BANNER_RAZORPAY_KEY_ID || '';
  const secret = process.env.BANNER_RAZORPAY_KEY_SECRET || '';
  const enabled = /^rzp_(test|live)_[a-zA-Z0-9]+$/.test(key) && Boolean(secret) && !/your-|placeholder/i.test(secret);
  return { enabled, mode: enabled ? key.startsWith('rzp_test_') ? 'test' : 'live' : 'unconfigured' };
}
const problem = (message, status = 400) => { throw Object.assign(new Error(message), { status }); };

function validateCapturedBannerPayment(invoice, payment, paymentId) {
  if (payment.id !== paymentId || payment.order_id !== invoice.order_id || Number(payment.amount) !== invoice.total * 100 || payment.currency !== 'INR' || payment.status !== 'captured') problem('Payment is not captured for this banner order and amount. Please retry verification.', 409);
}
function validateBannerSignature(orderId, paymentId, signature, secret) {
  const expected = crypto.createHmac('sha256', secret).update(`${orderId}|${paymentId}`).digest('hex');
  if (!/^[a-fA-F0-9]{64}$/.test(signature) || !crypto.timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(signature, 'hex'))) problem('Invalid payment signature.');
}

function createBannerBilling(directory, tariff, gatewayFactory = () => new Razorpay({ key_id: process.env.BANNER_RAZORPAY_KEY_ID, key_secret: process.env.BANNER_RAZORPAY_KEY_SECRET })) {
  const filename = path.join(directory, 'banner-payments.json');
  const invoices = existsSync(filename) ? JSON.parse(readFileSync(filename, 'utf8')) : [];
  const save = () => { writeFileSync(filename + '.tmp', JSON.stringify(invoices, null, 2)); renameSync(filename + '.tmp', filename); };
  const paid = (campaignId, slotId) => invoices.some(i => i.campaign_id === campaignId && i.status === 'paid' && i.items.some(item => item.slot_id === slotId));
  const publicInvoice = i => ({ ...i, key_id: undefined });
  const router = express.Router({ mergeParams: true });
  const locks = new Set();
  const client = () => {
    if (!bannerGatewayConfig().enabled) problem('Razorpay is not configured. Add BANNER_RAZORPAY_KEY_ID and BANNER_RAZORPAY_KEY_SECRET in the backend environment.', 503);
    return gatewayFactory();
  };

  router.get('/campaigns/:campaignId/tariff', (req, res) => {
    const quote = tariff(res.locals.workspace.organisation.id, String(req.params.campaignId));
    res.json({ ...quote, currency: 'INR', gateway: bannerGatewayConfig(), invoices: invoices.filter(i => i.organisation_id === res.locals.workspace.organisation.id && i.campaign_id === quote.campaign_id).map(publicInvoice) });
  });

  router.post('/campaigns/:campaignId/order', async (req, res, next) => {
    const organisationId = res.locals.workspace.organisation.id;
    const lock = `${organisationId}:${req.params.campaignId}`;
    if (locks.has(lock)) return next(Object.assign(new Error('Checkout is already opening. Please wait.'), { status: 409 }));
    locks.add(lock);
    try {
      const gateway = client();
      const quote = tariff(organisationId, String(req.params.campaignId));
      if (!quote.items.length || !quote.total) problem('No unpaid winning hours are locked yet. Bidding closes at the start of each hour.', 409);
      const key = process.env.BANNER_RAZORPAY_KEY_ID;
      let invoice = invoices.find(i => i.campaign_id === quote.campaign_id && i.organisation_id === organisationId && i.status === 'pending' && i.key_id === key && i.total === quote.total && JSON.stringify(i.items) === JSON.stringify(quote.items));
      if (!invoice) {
        const order = await gateway.orders.create({ amount: quote.total * 100, currency: 'INR', receipt: `banner_${crypto.randomUUID().slice(0, 28)}`, notes: { organisation_id: String(organisationId), campaign_id: quote.campaign_id } });
        invoice = { ...quote, invoice_number: `BAN-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${crypto.randomUUID().slice(0, 8).toUpperCase()}`, organisation_name: res.locals.workspace.organisation.organisation_name || `Organisation ${organisationId}`, organisation_id: organisationId, order_id: order.id, key_id: key, status: 'pending', created_at: new Date().toISOString() };
        invoices.push(invoice); save();
      }
      res.json({ order_id: invoice.order_id, amount: invoice.total * 100, currency: 'INR', key_id: key, mode: bannerGatewayConfig().mode, name: invoice.name });
    } catch (e) { next(e); } finally { locks.delete(lock); }
  });

  router.post('/campaigns/:campaignId/verify', async (req, res, next) => {
    try {
      const invoice = invoices.find(i => i.order_id === req.body.razorpay_order_id && i.campaign_id === req.params.campaignId && i.organisation_id === res.locals.workspace.organisation.id);
      if (!invoice) problem('Banner payment order not found.', 404);
      if (invoice.status === 'paid') return res.json({ invoice: publicInvoice(invoice) });
      const gateway = client();
      if (invoice.key_id !== process.env.BANNER_RAZORPAY_KEY_ID) problem('This order uses a previous Razorpay key. Contact the portal administrator.', 409);
      const paymentId = req.body.razorpay_payment_id;
      if (typeof paymentId !== 'string' || typeof req.body.razorpay_signature !== 'string') problem('Payment verification details are missing.');
      validateBannerSignature(invoice.order_id, paymentId, req.body.razorpay_signature, process.env.BANNER_RAZORPAY_KEY_SECRET);
      const payment = await gateway.payments.fetch(paymentId);
      validateCapturedBannerPayment(invoice, payment, paymentId);
      invoice.status = 'paid'; invoice.payment_id = paymentId; invoice.paid_at = new Date().toISOString(); save();
      res.json({ invoice: publicInvoice(invoice) });
    } catch (e) { next(e); }
  });

  router.get('/campaigns/:campaignId/invoices/:orderId/download', (req, res, next) => {
    const invoice = invoices.find(i => i.order_id === req.params.orderId && i.campaign_id === req.params.campaignId && i.organisation_id === res.locals.workspace.organisation.id);
    if (!invoice || invoice.status !== 'paid') return next(Object.assign(new Error('Paid banner invoice not found.'), { status: 404 }));
    const number = invoice.invoice_number || `BAN-${invoice.order_id}`;
    const pdf = bannerInvoicePdf({ number, organisation: invoice.organisation_name || `Organisation ${invoice.organisation_id}`, campaign: invoice.name, order: invoice.order_id, payment: invoice.payment_id, paidAt: invoice.paid_at, total: invoice.total, mode: invoice.key_id.startsWith('rzp_test_') ? 'TEST PAYMENT' : 'PAID', items: invoice.items });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${number.replace(/[^A-Za-z0-9-]/g, '')}.pdf"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.send(pdf);
  });

  router.post('/campaigns/:campaignId/reconcile', async (req, res, next) => {
    try {
      const organisationId = res.locals.workspace.organisation.id;
      tariff(organisationId, String(req.params.campaignId));
      const gateway = client();
      const pending = invoices.filter(i => i.organisation_id === organisationId && i.campaign_id === req.params.campaignId && i.status === 'pending' && i.key_id === process.env.BANNER_RAZORPAY_KEY_ID);
      for (const invoice of pending) {
        const result = await gateway.orders.fetchPayments(invoice.order_id);
        const payment = result.items.find(p => p.status === 'captured');
        if (!payment) continue;
        validateCapturedBannerPayment(invoice, payment, payment.id);
        invoice.status = 'paid'; invoice.payment_id = payment.id; invoice.paid_at = new Date().toISOString(); save();
      }
      res.json({ message: 'Payment status refreshed from Razorpay.' });
    } catch (e) { next(e); }
  });

  return { router, paid };
}

module.exports = { bannerGatewayConfig, validateCapturedBannerPayment, validateBannerSignature, createBannerBilling };
