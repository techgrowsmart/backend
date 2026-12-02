// Isolated test of prepaid banner billing with an injected fake Razorpay gateway.
// No network calls are made to Razorpay and no real transactions happen.
import assert from 'node:assert/strict';
import express from 'express';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
const { createBannerBilling } = createRequire(import.meta.url)('../routes/bannerBilling.js');
process.env.BANNER_RAZORPAY_KEY_ID = 'rzp_test_BannerTests';
process.env.BANNER_RAZORPAY_KEY_SECRET = 'unit-test-only-secret';
process.env.BANNER_RAZORPAY_WEBHOOK_SECRET = 'unit-test-webhook-secret';

let orderCount = 0;
const payments = new Map();
const refunds = [];
const fakeGateway = {
  orders: { create: async options => { orderCount++; return { id: 'order_' + orderCount, ...options }; }, fetchPayments: async orderId => ({ items: [...payments.values()].filter(p => p.order_id === orderId) }) },
  payments: {
    fetch: async id => payments.get(id),
    refund: async (id, { amount }) => { const p = payments.get(id); p.amount_refunded = (p.amount_refunded || 0) + amount; const refund = { id: 'rfnd_' + (refunds.length + 1), payment_id: id, amount }; refunds.push(refund); return refund; },
  },
};

// Bookings as the booking module would expose them (organisation 1 owns all of them).
const start = Date.now() + 2 * 3600000;
const booking = (id, extra = {}) => ({ id, organisation_id: 1, name: 'Banner ' + id, rate: 105, total: 210, hours: 2, status: 'pending_payment', starts_at: new Date(start).toISOString(), hold_expires_at: new Date(Date.now() + 900000).toISOString(), hour_list: [0, 1].map(i => ({ starts_at: new Date(start + i * 3600000).toISOString(), ends_at: new Date(start + (i + 1) * 3600000).toISOString() })), ...extra });
const campaigns = new Map(['campaign', 'campaign2', 'taken', 'hooked'].map(id => [id, booking(id)]));
const hooks = {
  async findCampaign(org, id) { const c = campaigns.get(id); if (!c || c.organisation_id !== org) throw Object.assign(Error('Booking not found.'), { status: 404 }); return { ...c }; },
  async holdForPayment(org, id) { const c = await hooks.findCampaign(org, id); if (c.status !== 'pending_payment') throw Object.assign(Error('This booking is already paid.'), { status: 409 }); return c; },
  async settle(id, payment) {
    const c = campaigns.get(id);
    if (c.status === 'confirmed') return c.payment_id === payment.id ? { result: 'already' } : { refund: 'This booking was already paid by another payment.' };
    if (id === 'taken') return { refund: 'Another organisation booked these hours after the payment window ended.' };
    Object.assign(c, { status: 'confirmed', payment_id: payment.id }); return { result: 'confirmed' };
  },
  async markRefunded(id) { const c = campaigns.get(id); if (c.status !== 'confirmed') c.status = 'refunded'; },
};
const savedInvoices = [];
const invoiceStore = {
  findAll: async () => savedInvoices.map(i => structuredClone(i)),
  findByOrderId: async id => structuredClone(savedInvoices.find(i => i.order_id === id) || null),
  findByCampaign: async (campaignId, org) => savedInvoices.filter(i => i.campaign_id === campaignId && i.organisation_id === org).map(i => structuredClone(i)),
  create: async invoice => { savedInvoices.push(structuredClone(invoice)); },
  update: async (orderId, invoice) => { const i = savedInvoices.findIndex(x => x.order_id === orderId); savedInvoices[i] = structuredClone(invoice); },
};
const billing = createBannerBilling({ invoiceStore, ...hooks, gatewayFactory: () => fakeGateway });

const app = express();
app.use(express.json({ verify: (req, _res, buffer) => { req.rawBody = buffer; } }));
app.post('/webhook', billing.webhook);
app.use((req, res, next) => { res.locals.workspace = { organisation: { id: Number(req.headers['x-org'] || 1), organisation_name: 'Invoice Demo Academy' }, contacts: {} }; next(); });
app.use(billing.router);
app.use((error, req, res, next) => res.status(error.status || 500).json({ error: error.message }));
const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
let assertions = 0;
async function api(campaign, suffix, body, status = 200, org = 1) {
  const response = await fetch(`${origin}/campaigns/${campaign}${suffix}`, { method: body === undefined ? 'GET' : 'POST', headers: { 'Content-Type': 'application/json', 'x-org': String(org) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const result = await response.json(); assert.equal(response.status, status, JSON.stringify(result)); assertions++; return result;
}
const sign = (orderId, paymentId) => crypto.createHmac('sha256', process.env.BANNER_RAZORPAY_KEY_SECRET).update(orderId + '|' + paymentId).digest('hex');
const captured = (id, orderId) => ({ id, order_id: orderId, amount: 21000, currency: 'INR', status: 'captured' });
async function webhook(payload, { signature, status = 200 } = {}) {
  const raw = JSON.stringify(payload);
  const sig = signature ?? crypto.createHmac('sha256', process.env.BANNER_RAZORPAY_WEBHOOK_SECRET).update(raw).digest('hex');
  const response = await fetch(origin + '/webhook', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-razorpay-signature': sig }, body: raw });
  assert.equal(response.status, status, await response.clone().text()); assertions++; return response.json();
}

try {
  // Order for the full booking total; repeated clicks reuse the pending order.
  const order = await api('campaign', '/order', { amount: 1 });
  assert.equal(order.amount, 21000); assert.equal(order.key_id, 'rzp_test_BannerTests'); assert.ok(order.hold_expires_at); assertions += 3;
  assert.equal((await api('campaign', '/order', {})).order_id, order.order_id); assertions++;
  assert.equal(orderCount, 1); assertions++;
  await api('campaign', '/order', {}, 404, 2);
  const tariff = await api('campaign', '/tariff');
  assert.equal(tariff.total, 210); assert.equal(tariff.items.length, 2); assert.ok(!JSON.stringify(tariff).includes('key_id')); assertions += 3;
  const unpaidInvoice = await fetch(`${origin}/campaigns/campaign/invoices/${order.order_id}/download`); assert.equal(unpaidInvoice.status, 404); assertions++;

  // Verification: signature, ownership, and captured amount/currency/order/status binding.
  const payment = captured('pay_test', order.order_id);
  payments.set(payment.id, payment);
  const body = { razorpay_order_id: order.order_id, razorpay_payment_id: payment.id, razorpay_signature: sign(order.order_id, payment.id) };
  await api('campaign', '/verify', { ...body, razorpay_signature: '0'.repeat(64) }, 400);
  await api('campaign', '/verify', body, 404, 2);
  await api('campaign2', '/verify', body, 404);
  for (const mutation of [{ amount: 1 }, { currency: 'USD' }, { status: 'failed' }, { order_id: 'wrong' }, { id: 'wrong' }]) {
    payments.set(payment.id, { ...payment, ...mutation }); await api('campaign', '/verify', body, 409);
  }
  payments.set(payment.id, payment);
  const verified = await api('campaign', '/verify', body);
  assert.equal(verified.invoice.status, 'paid'); assert.equal(verified.refunded, false); assert.equal(campaigns.get('campaign').status, 'confirmed'); assertions += 3;
  assert.equal((await api('campaign', '/verify', body)).invoice.status, 'paid'); assertions++; // replay is harmless
  await api('campaign', '/order', {}, 409); // already paid
  const pdfResponse = await fetch(`${origin}/campaigns/campaign/invoices/${order.order_id}/download`);
  assert.equal(pdfResponse.status, 200); assert.match(pdfResponse.headers.get('content-type'), /application\/pdf/); assertions += 2;
  const pdf = Buffer.from(await pdfResponse.arrayBuffer()).toString();
  assert.match(pdf, /^%PDF-1.4/); assert.match(pdf, /Invoice Demo Academy/); assert.match(pdf, /TEST PAYMENT/); assert.match(pdf, /TOTAL PAID: INR 210.00/); assert.match(pdf, /BAN-/); assertions += 5;
  const foreignPdf = await fetch(`${origin}/campaigns/campaign/invoices/${order.order_id}/download`, { headers: { 'x-org': '2' } }); assert.equal(foreignPdf.status, 404); assertions++;

  // Reconcile recovers a payment whose browser callback never arrived, without charging again.
  const recoverOrder = await api('campaign2', '/order', {});
  payments.set('pay_recovered', captured('pay_recovered', recoverOrder.order_id));
  const reconciled = await api('campaign2', '/reconcile', {});
  assert.equal(reconciled.recovered, 1); assert.equal(campaigns.get('campaign2').status, 'confirmed'); assertions += 2;
  assert.equal((await api('campaign2', '/reconcile', {})).recovered, 0); assertions++;

  // A payment that can no longer be honoured is refunded in full, never kept.
  const takenOrder = await api('taken', '/order', {});
  payments.set('pay_taken', captured('pay_taken', takenOrder.order_id));
  const refundedResult = await api('taken', '/verify', { razorpay_order_id: takenOrder.order_id, razorpay_payment_id: 'pay_taken', razorpay_signature: sign(takenOrder.order_id, 'pay_taken') });
  assert.equal(refundedResult.refunded, true); assert.equal(refundedResult.invoice.status, 'refunded'); assert.equal(refunds.length, 1); assert.equal(refunds[0].amount, 21000); assert.equal(campaigns.get('taken').status, 'refunded'); assertions += 5;
  await api('taken', '/verify', { razorpay_order_id: takenOrder.order_id, razorpay_payment_id: 'pay_taken', razorpay_signature: sign(takenOrder.order_id, 'pay_taken') });
  assert.equal(refunds.length, 1); assertions++; // never refunded twice

  // Webhook: signature checked, unrelated orders ignored, banner payments confirmed server-side.
  const hookedOrder = await api('hooked', '/order', {});
  payments.set('pay_hooked', captured('pay_hooked', hookedOrder.order_id));
  const event = { event: 'payment.captured', payload: { payment: { entity: { id: 'pay_hooked', order_id: hookedOrder.order_id } } } };
  await webhook(event, { signature: 'f'.repeat(64), status: 400 });
  await webhook(event, { signature: 'not-hex', status: 400 });
  assert.equal(campaigns.get('hooked').status, 'pending_payment'); assertions++;
  assert.equal((await webhook({ ...event, payload: { payment: { entity: { id: 'pay_other', order_id: 'order_subscription' } } } })).ignored, true); assertions++;
  assert.equal((await webhook({ event: 'payment.failed', payload: event.payload })).ignored, true); assertions++;
  await webhook(event);
  assert.equal(campaigns.get('hooked').status, 'confirmed'); assert.equal(savedInvoices.find(i => i.order_id === hookedOrder.order_id).status, 'paid'); assertions += 2;
  await webhook(event); // Razorpay retries are idempotent
  assert.equal(refunds.length, 1); assertions++;
  delete process.env.BANNER_RAZORPAY_WEBHOOK_SECRET;
  await webhook(event, { signature: 'a'.repeat(64), status: 503 }); // no secret configured → refuse, Razorpay retries later

  console.log(`PASS: ${assertions} banner billing assertions (full-total orders, order reuse, ownership, signature, captured amount/currency/order binding, replay, receipts, reconcile, automatic refunds and signed webhooks).`);
} finally { await new Promise(resolve => server.close(resolve)); }
