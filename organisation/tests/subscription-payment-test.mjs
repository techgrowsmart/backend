// Organisation subscription payments through Razorpay (order → checkout → verify / reconcile → receipt).
// Runs in-process with an in-memory store and a fake Razorpay gateway: no network calls, no real charges.
//   node organisation/tests/subscription-payment-test.mjs   (from crowd-teach-backend/)
import assert from 'node:assert/strict';
import express from 'express';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
for (const k of ['ORG_RAZORPAY_KEY_ID', 'ORG_RAZORPAY_KEY_SECRET', 'BANNER_RAZORPAY_KEY_ID', 'BANNER_RAZORPAY_KEY_SECRET']) delete process.env[k];
process.env.RAZORPAY_KEY_ID = 'rzp_test_SubscriptionTests';
process.env.RAZORPAY_KEY_SECRET = 'unit-test-only-secret';
process.env.ORG_STORE_FALLBACK = 'true';

// The main GrowSmart DB module connects to Cassandra when required; stub it so this test stays offline.
const dbPath = require.resolve('../../config/db.js');
require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: { execute: async () => ({ rows: [] }) } };

const razorpay = require('../services/razorpay.js');
let orderCount = 0;
const payments = new Map();
const fakeGateway = {
  orders: { create: async options => ({ id: 'order_sub_' + (++orderCount), ...options }), fetchPayments: async orderId => ({ items: [...payments.values()].filter(p => p.order_id === orderId) }) },
  payments: { fetch: async id => payments.get(id), capture: async () => { throw Error('not used'); } },
};
const realClient = razorpay.gatewayClient;
razorpay.gatewayClient = scope => { realClient(scope); return fakeGateway; }; // keeps the "keys configured" check

const { createWorkspaceRoutes } = require('../routes/workspace.js');
const workspaces = [{
  id: 1,
  organisation: { id: 1, owner_user_id: 1, organisation_name: 'Receipt Test Academy', category: 'school', description: 'Test', address: '1 Road', city: 'Pune', state: 'MH', pin_code: '411001', publication_status: 'draft' },
  location: { city: 'Pune', formatted_address: '1 Road, Pune' },
  contacts: { contact_person_name: 'Owner', email: 'owner@example.com', phone: '9999999999' },
  social: [], media: [{ id: 'm1', file_name: 'a.png', mime_type: 'image/png', file_size: 1 }], subscription: null, payments: [], settings: {}, activity: [], comments: [],
}];
const store = {
  workspaces: {
    findAll: async () => workspaces,
    findByOwner: async id => workspaces.filter(w => w.organisation.owner_user_id === id),
    findById: async id => workspaces.find(w => w.organisation.id === Number(id)) || null,
    create: async () => { throw Error('not used'); },
    update: async (id, data) => { const i = workspaces.findIndex(w => w.id === Number(id)); workspaces[i] = data; return data; },
  },
  advertising: { load: async () => null, save: async () => {}, loadVersioned: async () => ({ inventory: null, version: null }), saveIfUnchanged: async () => true },
  bannerInvoices: { findAll: async () => [], create: async () => {}, update: async () => {} },
};
const authenticate = (req, _res, next) => { req.user = { id: Number(req.headers['x-user'] || 1), email: 'owner@example.com', role: 'organisation_owner' }; next(); };
const routes = createWorkspaceRoutes({ directory: '/nonexistent', basePath: '/api/org', authenticate, accounts: { displayName: () => 'Owner' }, demo: {}, store });
const app = express(); app.use(express.json()); app.use('/o', routes.router);
const server = app.listen(0, '127.0.0.1'); await new Promise(r => server.once('listening', r));
const base = `http://127.0.0.1:${server.address().port}/o/1`;

let checks = 0;
const ok = (condition, message) => { assert.ok(condition, message); checks++; };
async function api(path, body, status = 200, user = 1) {
  const response = await fetch(base + path, { method: body === undefined ? 'GET' : 'POST', headers: { 'Content-Type': 'application/json', 'x-user': String(user) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const type = response.headers.get('content-type') || '';
  const result = type.includes('json') ? await response.json() : Buffer.from(await response.arrayBuffer());
  assert.equal(response.status, status, `${path}: ${JSON.stringify(result).slice(0, 300)}`); checks++;
  return result;
}
const sign = (orderId, paymentId) => crypto.createHmac('sha256', process.env.RAZORPAY_KEY_SECRET).update(`${orderId}|${paymentId}`).digest('hex');

try {
  await api('/payment/demo', { confirm_demo: true }, 404);
  await api('/payment/order', {}, 400); // no plan selected yet
  await api('/subscription', { plan_id: 3 });
  let w = await api('/go-live', {});
  ok(w.organisation.publication_status === 'pending_payment' && w.gateway.enabled && w.gateway.mode === 'test', 'Go Live waits for payment; gateway reported');
  ok(!('payment_orders' in w), 'Internal order ledger is not exposed');

  const order = await api('/payment/order', {});
  ok(order.amount === 188682 && order.currency === 'INR' && order.key_id === 'rzp_test_SubscriptionTests' && order.prefill.email === 'owner@example.com', 'Order is ₹1599 + 18% GST in paise with prefill');
  ok((await api('/payment/order', {})).order_id === order.order_id && orderCount === 1, 'Pending order is reused, not duplicated');
  await api('/payment/order', {}, 403, 2);

  const payment = { id: 'pay_sub_1', order_id: order.order_id, amount: 188682, currency: 'INR', status: 'captured', method: 'upi' };
  payments.set(payment.id, payment);
  const body = { razorpay_order_id: order.order_id, razorpay_payment_id: payment.id, razorpay_signature: sign(order.order_id, payment.id) };
  await api('/payment/verify', { ...body, razorpay_signature: '0'.repeat(64) }, 400);
  await api('/payment/verify', { ...body, razorpay_order_id: 'order_other' }, 404);
  for (const mutation of [{ amount: 100 }, { currency: 'USD' }, { status: 'failed' }, { order_id: 'order_x' }]) {
    payments.set(payment.id, { ...payment, ...mutation }); await api('/payment/verify', body, 409);
  }
  payments.set(payment.id, payment);
  w = await api('/payment/verify', body);
  ok(w.subscription.status === 'active' && w.organisation.publication_status === 'live', 'Verified payment activates plan and publishes prepared listing');
  ok(w.payments.length === 1 && w.payments[0].gateway === 'razorpay' && w.payments[0].amount === 1886.82 && w.payments[0].razorpay_payment_id === 'pay_sub_1', 'Payment recorded with Razorpay reference');
  const expiry = w.subscription.end_date;
  w = await api('/payment/verify', body);
  ok(w.payments.length === 1 && w.subscription.end_date === expiry, 'Replayed verification does not double-credit');

  const pdf = (await api(`/payments/${w.payments[0].id}/receipt`)).toString();
  ok(/^%PDF-1.4/.test(pdf) && pdf.includes('TOTAL PAID: INR 1886.82') && pdf.includes('pay_sub_1') && pdf.includes('TEST PAYMENT'), 'PDF receipt has amount and Razorpay reference');
  await api(`/payments/${w.payments[0].id}/receipt`, undefined, 403, 2);

  // Renewal paid but browser closed before verify → recovered by reconcile.
  await api('/renewal', { plan_id: 1 });
  const renewal = await api('/payment/order', {});
  ok(renewal.amount === 58882 && renewal.order_id !== order.order_id, 'Renewal gets its own order');
  w = await api('/payment/reconcile', {});
  ok(w.reconcile.recovered === 0 && w.pending_subscription, 'Reconcile with no payment changes nothing');
  payments.set('pay_sub_2', { id: 'pay_sub_2', order_id: renewal.order_id, amount: 58882, currency: 'INR', status: 'captured' });
  w = await api('/payment/reconcile', {});
  ok(w.reconcile.recovered === 1 && !w.pending_subscription && new Date(w.subscription.end_date) > new Date(expiry) && w.payments.length === 2, 'Reconcile recovers payment and extends from previous expiry');
  w = await api('/payment/reconcile', {});
  ok(w.reconcile.recovered === 0 && w.payments.length === 2, 'Reconcile is idempotent');
  await api('/payment/order', {}, 400); // nothing pending any more

  delete process.env.RAZORPAY_KEY_SECRET;
  await api('/renewal', { plan_id: 2 });
  await api('/payment/order', {}, 503);
  ok((await api('/workspace')).gateway.enabled === false, 'Missing keys are reported, never simulated');

  console.log(`PASS: ${checks} subscription payment checks (order reuse, ownership, signature, captured amount/currency/order binding, replay, receipt, renewal reconcile, no demo route).`);
} finally { await new Promise(r => server.close(r)); }
