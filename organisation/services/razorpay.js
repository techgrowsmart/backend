/**
 * Razorpay helpers shared by organisation subscriptions and banner advertising.
 *
 * Keys come from the backend .env:
 *   RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET                 main GrowSmart Razorpay account (used by default)
 *   BANNER_RAZORPAY_KEY_ID / BANNER_RAZORPAY_KEY_SECRET   optional separate account for banner payments
 *   ORG_RAZORPAY_KEY_ID / ORG_RAZORPAY_KEY_SECRET         optional separate account for organisation subscriptions
 *
 * The key secret never leaves the server; only the key id is sent to the browser for Checkout.
 */
const Razorpay = require('razorpay');
const crypto = require('crypto');

const problem = (message, status = 400) => { throw Object.assign(new Error(message), { status }); };

function credentials(scope) {
  const prefix = scope === 'banner' ? 'BANNER_' : scope === 'subscription' ? 'ORG_' : '';
  const scopedKey = prefix && (process.env[`${prefix}RAZORPAY_KEY_ID`] || '').trim();
  const scopedSecret = prefix && (process.env[`${prefix}RAZORPAY_KEY_SECRET`] || '').trim();
  if (scopedKey && scopedSecret) return { key: scopedKey, secret: scopedSecret };
  return { key: (process.env.RAZORPAY_KEY_ID || '').trim(), secret: (process.env.RAZORPAY_KEY_SECRET || '').trim() };
}

function gatewayConfig(scope) {
  const { key, secret } = credentials(scope);
  const enabled = /^rzp_(test|live)_[a-zA-Z0-9]+$/.test(key) && Boolean(secret) && !/your-|placeholder/i.test(secret);
  return { enabled, mode: enabled ? (key.startsWith('rzp_test_') ? 'test' : 'live') : 'unconfigured' };
}

const clients = new Map();
function gatewayClient(scope) {
  if (!gatewayConfig(scope).enabled) problem('Online payments are not available right now. Razorpay keys are not configured on the server.', 503);
  const { key, secret } = credentials(scope);
  const cacheKey = `${key}:${secret}`;
  if (!clients.has(cacheKey)) clients.set(cacheKey, new Razorpay({ key_id: key, key_secret: secret }));
  return clients.get(cacheKey);
}

function verifySignature(orderId, paymentId, signature, secret) {
  if (typeof signature !== 'string' || !/^[a-fA-F0-9]{64}$/.test(signature)) problem('Invalid payment signature.');
  const expected = crypto.createHmac('sha256', secret).update(`${orderId}|${paymentId}`).digest('hex');
  if (!crypto.timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(signature, 'hex'))) problem('Invalid payment signature.');
}

/** Throws unless `payment` is a captured INR payment of exactly `amountPaise` for `orderId`. */
function validateCaptured(payment, { paymentId, orderId, amountPaise }) {
  if (!payment || payment.id !== paymentId || payment.order_id !== orderId || Number(payment.amount) !== amountPaise || payment.currency !== 'INR' || payment.status !== 'captured') {
    problem('Payment is not captured for this order and amount yet. Please use "Check payment status" in a moment.', 409);
  }
}

/**
 * Razorpay normally auto-captures. If the account is set to manual capture, an
 * "authorized" payment is captured here so the customer is never left charged
 * without the service being activated.
 */
async function fetchCapturedPayment(client, paymentId, amountPaise) {
  let payment = await client.payments.fetch(paymentId);
  if (payment?.status === 'authorized' && Number(payment.amount) === amountPaise && payment.currency === 'INR') {
    try { payment = await client.payments.capture(paymentId, amountPaise, 'INR'); } catch { payment = await client.payments.fetch(paymentId); }
  }
  return payment;
}

/** Finds a captured payment for an order (used to recover when the browser closed before verification). */
async function findCapturedForOrder(client, orderId, amountPaise) {
  const result = await client.orders.fetchPayments(orderId);
  const items = result?.items || [];
  const captured = items.find(p => p.status === 'captured');
  if (captured) return captured;
  const authorized = items.find(p => p.status === 'authorized' && Number(p.amount) === amountPaise);
  if (authorized) return fetchCapturedPayment(client, authorized.id, amountPaise);
  return null;
}

module.exports = { credentials, gatewayConfig, gatewayClient, verifySignature, validateCaptured, fetchCapturedPayment, findCapturedForOrder, problem };
