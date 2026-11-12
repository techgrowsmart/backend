import assert from 'node:assert/strict';
import express from 'express';
import crypto from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const { createBannerBilling } = createRequire(import.meta.url)('../routes/bannerBilling.js');
process.env.BANNER_RAZORPAY_KEY_ID = 'rzp_test_BannerTests';
process.env.BANNER_RAZORPAY_KEY_SECRET = 'unit-test-only-secret';
const directory = await mkdtemp(path.join(os.tmpdir(), 'banner-billing-'));
let orderCount = 0;
const payments = new Map();
const fakeGateway = {
  orders: { create: async options => { orderCount++; return { id: 'order_' + orderCount, ...options }; }, fetchPayments: async orderId => ({ items: [...payments.values()].filter(p => p.order_id === orderId) }) },
  payments: { fetch: async id => payments.get(id) },
};
const quote = (org, id) => {
  if (org !== 1 || !['campaign', 'campaign2'].includes(id)) throw Object.assign(Error('Not found'), { status: 404 });
  const items = billing.paid(id, 'slot') ? [] : [{ slot_id: 'slot', starts_at: '2026-10-29T00:00:00Z', ends_at: '2026-10-29T01:00:00Z', rate: 210 }];
  return { campaign_id: id, name: 'Banner', items, total: items.length ? 210 : 0 };
};
const billing = createBannerBilling(directory, quote, () => fakeGateway);
const app = express(); app.use(express.json());
app.use((req, res, next) => { res.locals.workspace = { organisation: { id: Number(req.headers['x-org'] || 1), organisation_name: 'Invoice Demo Academy' } }; next(); });
app.use(billing.router);
app.use((error, req, res, next) => res.status(error.status || 500).json({ error: error.message }));
const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve));
const base = `http://127.0.0.1:${server.address().port}/campaigns/campaign`;
let assertions = 0;
async function api(suffix, body, status = 200, org = 1, campaign = 'campaign') {
  const response = await fetch(base.replace(/campaign$/, campaign) + suffix, { method: body === undefined ? 'GET' : 'POST', headers: { 'Content-Type': 'application/json', 'x-org': String(org) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const result = await response.json(); assert.equal(response.status, status, JSON.stringify(result)); assertions++; return result;
}
try {
  const order = await api('/order', { amount: 1 });
  assert.equal(order.amount, 21000); assertions++;
  assert.equal((await api('/order', {})).order_id, order.order_id); assertions++;
  assert.equal(orderCount, 1); assertions++;
  const unpaidInvoice = await fetch(base + `/invoices/${order.order_id}/download`); assert.equal(unpaidInvoice.status, 404); assertions++;
  const payment = { id: 'pay_test', order_id: order.order_id, amount: 21000, currency: 'INR', status: 'captured' };
  payments.set(payment.id, payment);
  const signature = crypto.createHmac('sha256', process.env.BANNER_RAZORPAY_KEY_SECRET).update(order.order_id + '|' + payment.id).digest('hex');
  const body = { razorpay_order_id: order.order_id, razorpay_payment_id: payment.id, razorpay_signature: signature };
  await api('/verify', { ...body, razorpay_signature: '0'.repeat(64) }, 400);
  await api('/verify', body, 404, 2);
  for (const mutation of [{ amount: 1 }, { currency: 'USD' }, { status: 'authorized' }, { order_id: 'wrong' }, { id: 'wrong' }]) {
    payments.set(payment.id, { ...payment, ...mutation }); await api('/verify', body, 409);
  }
  payments.set(payment.id, payment);
  const verified = await api('/verify', body);
  assert.equal(verified.invoice.status, 'paid'); assertions++;
  assert.equal(billing.paid('campaign', 'slot'), true); assertions++;
  await api('/verify', body);
  assert.equal((await api('/tariff')).total, 0); assertions++;
  await api('/order', {}, 409);
  const pdfResponse = await fetch(base + `/invoices/${order.order_id}/download`);
  assert.equal(pdfResponse.status, 200); assertions++;
  assert.match(pdfResponse.headers.get('content-type'), /application\/pdf/); assertions++;
  const pdf = Buffer.from(await pdfResponse.arrayBuffer()).toString();
  assert.match(pdf, /^%PDF-1.4/); assert.match(pdf, /Invoice Demo Academy/); assert.match(pdf, /TEST PAYMENT/); assert.match(pdf, /TOTAL PAID: INR 210.00/); assert.match(pdf, /BAN-/); assertions += 5;
  const foreignPdf = await fetch(base + `/invoices/${order.order_id}/download`, { headers: { 'x-org': '2' } }); assert.equal(foreignPdf.status, 404); assertions++;
  const recoverOrder = await api('/order', {}, 200, 1, 'campaign2');
  payments.set('pay_recovered', { ...payment, id: 'pay_recovered', order_id: recoverOrder.order_id });
  await api('/reconcile', {}, 200, 1, 'campaign2');
  assert.equal(billing.paid('campaign2', 'slot'), true); assertions++;
  const restored = createBannerBilling(directory, quote, () => fakeGateway);
  assert.equal(restored.paid('campaign', 'slot'), true); assertions++;
  console.log(`PASS: ${assertions} banner billing assertions (server tariff, pending-order reuse, ownership, signature, captured amount/currency/order binding, replay and persistence).`);
} finally { await new Promise(resolve => server.close(resolve)); await rm(directory, { recursive: true, force: true }); }
