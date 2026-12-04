// End-to-end test of prepaid banner bookings: the real booking module + billing, an isolated
// file store and an injected fake Razorpay gateway. No network calls, no real money.
import assert from 'node:assert/strict';
import express from 'express';
import crypto from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const directory = await mkdtemp(path.join(os.tmpdir(), 'banner-booking-'));
Object.assign(process.env, { ORG_STORE_FALLBACK: 'true', ORG_PORTAL_DATA_DIR: directory, BANNER_RAZORPAY_KEY_ID: 'rzp_test_BookingTests', BANNER_RAZORPAY_KEY_SECRET: 'booking-test-secret', BANNER_RAZORPAY_WEBHOOK_SECRET: 'booking-webhook-secret' });
for (const key of ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'S3_BUCKET_NAME']) delete process.env[key];
const require = createRequire(import.meta.url);
const { createStore } = require('../config/store.js');
const { createBannerAdvertising } = require('../routes/bannerAdvertising.js');

let orderCount = 0;
const payments = new Map(), refunds = [];
const gateway = {
  orders: { create: async o => ({ id: `order_${++orderCount}`, ...o }), fetchPayments: async id => ({ items: [...payments.values()].filter(p => p.order_id === id) }) },
  payments: { fetch: async id => payments.get(id), refund: async (id, { amount }) => { payments.get(id).amount_refunded = amount; const r = { id: `rfnd_${refunds.length + 1}`, amount }; refunds.push(r); return r; } },
};
const image = crypto.randomBytes(2048);
for (const org of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]) await writeFile(path.join(directory, `org-media_${org}_img${org}`), image);

const store = createStore();
const ads = createBannerAdvertising(directory, async () => {}, '/api/org', store, { gatewayFactory: () => gateway });
const app = express();
app.use(express.json({ verify: (req, _res, buf) => { req.rawBody = buf; } }));
app.use('/public', ads.publicRouter);
app.use('/org/:org', (req, res, next) => {
  const id = Number(req.params.org);
  req.user = { id: 100 + id, email: `owner${id}@example.com`, role: 'organisation_owner' };
  res.locals.workspace = { organisation: { id, organisation_name: `Academy ${id}` }, contacts: {}, media: [{ id: `img${id}`, mime_type: 'image/png', file_name: `banner${id}.png` }] };
  next();
}, ads.router);
const server = app.listen(0, '127.0.0.1'); await new Promise(r => server.once('listening', r));
const base = `http://127.0.0.1:${server.address().port}`;
let checks = 0;
async function call(url, { method = 'GET', body, status = 200, headers = {} } = {}) {
  const response = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  const type = response.headers.get('content-type') || '';
  const result = type.includes('json') ? await response.json() : Buffer.from(await response.arrayBuffer());
  assert.equal(response.status, status, `${method} ${url}: ${JSON.stringify(result)}`); checks++;
  return result;
}
const ok = (condition, message) => { assert.ok(condition, message); checks++; };
const sign = (order, pay) => crypto.createHmac('sha256', process.env.BANNER_RAZORPAY_KEY_SECRET).update(`${order}|${pay}`).digest('hex');
const date = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(Date.now() + 2 * 86400000));
const targeting = { state: 'Karnataka', city: 'Bengaluru', town: 'Whitefield', keywords: ['NEET'] };
const bookingFor = (org, extra = {}) => ({ name: `Academy ${org} banner`, placement_id: 'teacher_dashboard', platform: 'mobile', date, hour: 9, duration: 2, media_id: `img${org}`, target_url: 'https://example.com', audience: 'teacher', targeting, expected_total: 240, ...extra });
async function payFor(org, campaignId, paymentId) {
  const order = await call(`/org/${org}/campaigns/${campaignId}/order`, { method: 'POST', body: {} });
  payments.set(paymentId, { id: paymentId, order_id: order.order_id, amount: order.amount, currency: 'INR', status: 'captured' });
  return { order, body: { razorpay_order_id: order.order_id, razorpay_payment_id: paymentId, razorpay_signature: sign(order.order_id, paymentId) } };
}

try {
  // Book → order → verify → confirmed.
  const quote = await call(`/org/1/availability?placement_id=teacher_dashboard&platform=mobile&date=${date}&hour=9&duration=2`);
  ok(quote.available && quote.total === 240 && quote.rate === 120, 'Availability quotes the fixed rate × hours');
  const created = await call('/org/1/campaigns', { method: 'POST', body: bookingFor(1), status: 201 });
  const booking = created.campaigns.find(c => c.id === created.created_id);
  ok(booking.status === 'pending_payment' && booking.total === 240, 'Booking is held awaiting payment');
  await call('/org/2/campaigns', { method: 'POST', body: bookingFor(2), status: 409 });
  const { order, body } = await payFor(1, booking.id, 'pay_one');
  ok(order.amount === 24000, 'Razorpay order is for the full booking total in paise');
  const verified = await call(`/org/1/campaigns/${booking.id}/verify`, { method: 'POST', body });
  ok(verified.invoice.status === 'paid' && !verified.refunded, 'Verified payment confirms the booking');
  const after = await call('/org/1');
  ok(after.campaigns.find(c => c.id === booking.id).status === 'confirmed', 'Booking shows as confirmed');
  await call(`/org/1/campaigns/${booking.id}/cancel`, { method: 'POST', body: {}, status: 409 });
  await call(`/org/1/campaigns/${booking.id}/order`, { method: 'POST', body: {}, status: 409 });
  ok(!(await call(`/org/2/availability?placement_id=teacher_dashboard&platform=mobile&date=${date}&hour=10&duration=1`)).available, 'Paid hours can never be booked by anyone else');

  // Serving: only during the paid hours, only to the matching audience.
  ok((await call('/public/active?placement_id=teacher_dashboard&platform=mobile&audience=teacher&state=Karnataka&city=Bengaluru&town=Whitefield&keywords=neet')).banner === null, 'A paid booking is not served before it starts');
  await ads._mutate(inv => { const c = inv.campaigns.find(c => c.id === booking.id); c.starts_at = new Date(Date.now() - 60000).toISOString(); c.ends_at = new Date(Date.now() + 3600000).toISOString(); });
  const live = await call('/public/active?placement_id=teacher_dashboard&platform=mobile&audience=teacher&state=Karnataka&city=Bengaluru&town=Whitefield&keywords=neet');
  ok(live.banner?.id === booking.id && live.banner.image_url === `/api/org/public/advertising/creative/${booking.id}`, 'The paid banner is served during its hours');
  const served = await call(`/public/creative/${booking.id}`);
  ok(Buffer.compare(served, image) === 0, 'The served image is exactly the uploaded banner');
  ok((await call('/public/active?placement_id=teacher_dashboard&platform=mobile&audience=teacher&state=Karnataka&city=Mysuru&town=Whitefield&keywords=neet')).banner === null, 'Other towns do not see it');
  ok((await call('/public/active?placement_id=teacher_dashboard&platform=mobile&audience=teacher&state=Karnataka&city=Bengaluru&town=Whitefield&keywords=jee main')).banner === null, 'Viewers without a matching keyword do not see it');
  ok((await call('/public/active?placement_id=teacher_dashboard&platform=mobile&audience=student&state=Karnataka&city=Bengaluru&town=Whitefield&keywords=neet')).banner === null, 'The other side does not see it');
  ok((await call('/public/active?placement_id=teacher_dashboard&platform=web&audience=teacher&state=Karnataka&city=Bengaluru&town=Whitefield&keywords=neet')).banner === null, 'A Mobile app booking is not shown on the Web portal');
  ok((await call('/public/active?placement_id=teacher_dashboard&audience=teacher&state=Karnataka&city=Bengaluru&town=Whitefield&keywords=neet')).banner === null, 'A viewer that does not say its platform does not see it');

  // Platforms are booked separately: the same point and hour is still free on the Web portal.
  await call(`/org/2/availability?placement_id=teacher_dashboard&date=${date}&hour=9&duration=1`, { status: 400 });
  await call('/org/2/campaigns', { method: 'POST', body: bookingFor(2, { platform: undefined, hour: 12, duration: 1, expected_total: 120 }), status: 400 });
  await call('/org/2/campaigns', { method: 'POST', body: bookingFor(2, { targeting: undefined, hour: 12, duration: 1, expected_total: 120 }), status: 400 });
  ok((await call(`/org/2/availability?placement_id=teacher_dashboard&platform=web&date=${date}&hour=9&duration=2`)).available, 'Web portal hours are separate from Mobile app hours');
  const webBooking = await call('/org/2/campaigns', { method: 'POST', body: bookingFor(2, { platform: 'web' }), status: 201 });
  ok(webBooking.campaigns.find(c => c.id === webBooking.created_id).platform === 'web', 'The booking stores the chosen platform');
  const webPay = await payFor(2, webBooking.created_id, 'pay_web');
  await call(`/org/2/campaigns/${webBooking.created_id}/verify`, { method: 'POST', body: webPay.body });
  await ads._mutate(inv => { const c = inv.campaigns.find(c => c.id === webBooking.created_id); c.starts_at = new Date(Date.now() - 60000).toISOString(); c.ends_at = new Date(Date.now() + 3600000).toISOString(); });
  ok((await call('/public/active?placement_id=teacher_dashboard&platform=web&audience=teacher&state=Karnataka&city=Bengaluru&town=Whitefield&keywords=neet')).banner?.id === webBooking.created_id, 'The Web booking shows on the Web portal');
  ok((await call('/public/active?placement_id=teacher_dashboard&platform=mobile&audience=teacher&state=Karnataka&city=Bengaluru&town=Whitefield&keywords=neet')).banner?.id === booking.id, 'The Mobile booking still shows in the Mobile app');
  ok(Buffer.compare(await call(`/public/creative/${webBooking.created_id}`), image) === 0, 'Both live bookings serve their images');

  // Payment after the hold lapsed and another organisation took the hours → automatic full refund.
  const late = await call('/org/3/campaigns', { method: 'POST', body: bookingFor(3, { hour: 14, duration: 1, expected_total: 120 }), status: 201 });
  const lateId = late.created_id;
  const lateOrder = await payFor(3, lateId, 'pay_late');
  await ads._mutate(inv => { inv.campaigns.find(c => c.id === lateId).hold_expires_at = new Date(Date.now() - 1000).toISOString(); });
  const rival = await call('/org/4/campaigns', { method: 'POST', body: bookingFor(4, { hour: 14, duration: 1, expected_total: 120 }), status: 201 });
  const refunded = await call(`/org/3/campaigns/${lateId}/verify`, { method: 'POST', body: lateOrder.body });
  ok(refunded.refunded && refunded.invoice.status === 'refunded' && refunds.length === 1 && refunds[0].amount === 12000, 'A late payment for hours given away is refunded in full');
  ok((await call('/org/3')).campaigns.find(c => c.id === lateId).status === 'refunded', 'The late booking is marked refunded');
  ok((await call('/org/4')).campaigns.find(c => c.id === rival.created_id).status === 'pending_payment', 'The other organisation keeps its booking');

  // Lapsed hold but hours still free → paying renews the hold and confirms.
  const lapsed = await call('/org/5/campaigns', { method: 'POST', body: bookingFor(5, { hour: 16, duration: 1, expected_total: 120 }), status: 201 });
  await ads._mutate(inv => { inv.campaigns.find(c => c.id === lapsed.created_id).hold_expires_at = new Date(Date.now() - 1000).toISOString(); });
  ok((await call('/org/5')).campaigns.find(c => c.id === lapsed.created_id).status === 'expired', 'An unpaid hold lapses');
  ok((await call(`/org/6/availability?placement_id=teacher_dashboard&platform=mobile&date=${date}&hour=16&duration=1`)).available, 'Lapsed hours are free for others');
  const lapsedPay = await payFor(5, lapsed.created_id, 'pay_lapsed');
  ok((await call(`/org/5/campaigns/${lapsed.created_id}/verify`, { method: 'POST', body: lapsedPay.body })).invoice.status === 'paid', 'Paying a lapsed booking whose hours are still free confirms it');

  // Webhook confirms a payment whose browser never came back.
  const hooked = await call('/org/7/campaigns', { method: 'POST', body: bookingFor(7, { hour: 18, duration: 1, expected_total: 120 }), status: 201 });
  const hookedPay = await payFor(7, hooked.created_id, 'pay_hooked');
  const event = JSON.stringify({ event: 'payment.captured', payload: { payment: { entity: { id: 'pay_hooked', order_id: hookedPay.order.order_id } } } });
  const hookResponse = await fetch(base + '/public/razorpay-webhook', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-razorpay-signature': crypto.createHmac('sha256', process.env.BANNER_RAZORPAY_WEBHOOK_SECRET).update(event).digest('hex') }, body: event });
  ok(hookResponse.status === 200, 'Signed webhook is accepted');
  ok((await call('/org/7')).campaigns.find(c => c.id === hooked.created_id).status === 'confirmed', 'Webhook confirms the booking server-side');

  // Twelve organisations race for the same hour: exactly one booking wins.
  const racers = await Promise.all([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map(org => fetch(`${base}/org/${org}/campaigns`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(bookingFor(org, { hour: 20, duration: 1, expected_total: 120 })) }).then(r => r.status)));
  ok(racers.filter(s => s === 201).length === 1 && racers.filter(s => s === 409).length === 11, `Concurrent bookings for one hour: exactly one wins (${racers.join(',')})`);

  // Price changes and stale quotes.
  await call('/org/1/campaigns', { method: 'POST', body: bookingFor(1, { hour: 22, duration: 1, expected_total: 999 }), status: 409 });
  await call('/org/8/campaigns', { method: 'POST', body: bookingFor(8, { audience: 'student', hour: 22, duration: 1, expected_total: 120 }), status: 400 });

  console.log(`PASS: ${checks} prepaid banner booking checks (book → pay → serve, exclusivity, lapsed holds, automatic refunds, webhook, concurrency, audience targeting).`);
} finally { await new Promise(r => server.close(r)); await rm(directory, { recursive: true, force: true }); }
