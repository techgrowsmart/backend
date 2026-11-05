const express = require('express');
const router = express.Router();
const { createOrder, verifyPayment, fetchOrder, fetchPayment } = require('../../services/razorpayService');
const client = require('../../config/db');
const axios = require('axios')
const cassandra= require('cassandra-driver')
const verifyToken = require('../../utils/verifyToken');
const { v4: uuidv4 } = require('uuid');
const { MILESTONES } = require('../../utils/referralMilestones');
const { getSpotlightPlan, quoteSpotlightPlan, findPlanTypeByAmount, addDuration } = require('../../utils/spotlightPlans');

// Helper to create class invoice after successful payment
// Create Razorpay order
router.post('/create-order', async (req, res) => {
    try {
        const { amount } = req.body;

        if (!amount || isNaN(amount) || amount < 1) {
            return res.status(400).json({ error: 'Invalid amount' });
        }

        const order = await createOrder(amount);
        console.log("ORDER",order)
        res.json(order);
    } catch (error) {
        console.error('Error creating order:', error);
        res.status(500).json({ error: 'Failed to create payment order' });
    }
});

// Create a Razorpay order for a spotlight purchase.
// The price comes from utils/spotlightPlans.js – the app only says which plan it wants.
router.post('/create-order-spotlight', verifyToken, async (req, res) => {
  try {
    const email = req.user?.email;
    if (!email) return res.status(401).json({ error: 'Unauthorized' });

    const { planType, state, city, spotlightType } = req.body;
    const plan = getSpotlightPlan(planType);
    if (!plan) return res.status(400).json({ error: 'Invalid spotlight plan' });

    const quote = quoteSpotlightPlan(plan);
    // Everything needed to activate the spotlight is stored on the order itself,
    // so verification never has to trust prices or durations sent by the app.
    const notes = {
      purpose: 'spotlight',
      email: String(email).slice(0, 250),
      plan_type: plan.type,
      plan_label: plan.label,
      price: String(quote.price),
      platform_fee: String(quote.platformFee),
      gst: String(quote.gst),
      total: String(quote.total),
      duration_months: String(plan.duration.months || 0),
      duration_days: String(plan.duration.days || 0),
      duration_text: plan.durationText,
      state: state ? String(state).slice(0, 250) : '',
      city: city ? String(city).slice(0, 250) : '',
      spotlight_type: spotlightType ? String(spotlightType).slice(0, 50) : '',
    };

    const order = await createOrder(quote.totalPaise, 'INR', notes);
    res.json({ ...order, plan: { type: plan.type, label: plan.label, durationText: plan.durationText, ...quote } });
  } catch (error) {
    console.error('Error creating spotlight order:', error);
    res.status(500).json({ error: 'Failed to create payment order' });
  }
});

// Works out what was bought from Razorpay's own order record.
// Returns null when the order doesn't match any spotlight plan.
function purchaseFromOrder(order) {
  const notes = order.notes || {};
  if (notes.purpose === 'spotlight') {
    return {
      planType: notes.plan_type,
      label: notes.plan_label,
      price: parseFloat(notes.price),
      platformFee: parseFloat(notes.platform_fee),
      gst: parseFloat(notes.gst),
      total: parseFloat(notes.total),
      duration: { months: parseInt(notes.duration_months, 10) || 0, days: parseInt(notes.duration_days, 10) || 0 },
      durationText: notes.duration_text,
      email: notes.email,
      state: notes.state || null,
      city: notes.city || null,
      spotlightType: notes.spotlight_type || null,
    };
  }
  // Order made by an older app build through /create-order: match the paid amount to a plan.
  // The old ₹1 promo amounts match nothing while the promo is off, so they are rejected.
  const planType = findPlanTypeByAmount(order.amount);
  if (!planType) return null;
  const plan = getSpotlightPlan(planType);
  const quote = quoteSpotlightPlan(plan);
  return {
    planType: plan.type,
    label: plan.label,
    price: quote.price,
    platformFee: quote.platformFee,
    gst: quote.gst,
    total: quote.total,
    duration: plan.duration,
    durationText: plan.durationText,
    email: null,
    state: null,
    city: null,
    spotlightType: null,
  };
}

router.post('/verify-payment-spotlight', verifyToken, async (req, res) => {
  try {
    const { orderId, paymentId, signature, name } = req.body;
    // The logged-in teacher, not whatever email the app sends
    const email = req.user?.email || req.body.email;

    if (!orderId || !paymentId || !signature || !email) {
      return res.status(400).json({ error: 'Missing required fields' });
    }

    // Verify Razorpay signature
    const isValid = verifyPayment(orderId, paymentId, signature);
    if (!isValid) {
      return res.status(400).json({ error: 'Invalid payment signature' });
    }

    // Check with Razorpay what was actually paid for this order
    let order, payment;
    try {
      [order, payment] = await Promise.all([fetchOrder(orderId), fetchPayment(paymentId)]);
    } catch (e) {
      console.error('❌ Could not fetch order/payment from Razorpay:', e?.error || e?.message || e);
      return res.status(502).json({ error: 'Could not confirm the payment with Razorpay. Please contact support with your payment ID.', paymentId });
    }

    const paidOk = payment.order_id === orderId
      && ['captured', 'authorized'].includes(payment.status)
      && Number(payment.amount) === Number(order.amount)
      && payment.currency === 'INR';
    if (!paidOk) {
      console.warn(`⚠️ Spotlight payment ${paymentId} not valid for order ${orderId}: status=${payment.status} amount=${payment.amount}/${order.amount}`);
      return res.status(400).json({ error: 'Payment was not completed for this order.', paymentId });
    }

    const purchase = purchaseFromOrder(order);
    if (!purchase) {
      console.warn(`⚠️ Spotlight payment ${paymentId} amount ${order.amount} paise matches no spotlight plan`);
      return res.status(400).json({ error: 'This payment does not match any spotlight plan. Please contact support with your payment ID.', paymentId });
    }
    if (purchase.email && String(purchase.email).toLowerCase() !== String(email).toLowerCase()) {
      return res.status(403).json({ error: 'This payment belongs to a different account.' });
    }

    // Same payment verified twice (e.g. retry after a network error) → return the existing invoice
    try {
      const paidBefore = await client.execute(
        `SELECT invoice_id, razorpay_payment_id FROM teacher_invoices WHERE teacher_email = ?`,
        [email], { prepare: true }
      );
      const existing = paidBefore.rows.find(r => r.razorpay_payment_id === paymentId);
      if (existing) {
        return res.json({ success: true, message: 'Spotlight already activated for this payment.', invoiceId: existing.invoice_id });
      }
    } catch (e) {
      console.warn('⚠️ Could not check for an earlier invoice:', e.message);
    }

    // State, city and type come from the order when it has them (new app builds)
    const state = purchase.state || req.body.state;
    const city = purchase.city || req.body.city;
    const spotlightType = purchase.spotlightType || req.body.spotlightType;

    // --- Step 1: Fetch the teacher's name from teachers1 table using email
    // Since teachers1 has primary key (email, name), we need name for update.
    const getNameQuery = `SELECT name, subscription_expiry FROM teachers1 WHERE email = ? ALLOW FILTERING`;
    const nameResult = await client.execute(getNameQuery, [email], { prepare: true });
    let teacherName = name;
    let currentGlobalExpiry = null;
    if (nameResult.rowLength === 0) {
      // Fallback: use the name from request body (passed from frontend)
      console.log(`⚠️ Teacher not found in teachers1, using request name: ${name}`);
    } else {
      teacherName = nameResult.rows[0].name;
      currentGlobalExpiry = nameResult.rows[0].subscription_expiry ? new Date(nameResult.rows[0].subscription_expiry) : null;
    }
    if (!teacherName) {
      return res.status(404).json({ error: 'Teacher profile not found', paymentId });
    }

    // Normalize the purchased spotlight type: skill, subject, or both
    const rawSpotlightType = spotlightType ? String(spotlightType).toLowerCase() : '';
    const normalizedSpotlightType =
      rawSpotlightType.includes('skill') ? 'skill' :
      rawSpotlightType.includes('subject') ? 'subject' : 'both';

    // Check active spotlight purchases per state; combine to 'both' only within the same state
    const statesToInsert = state ? (Array.isArray(state) ? state : [state]) : [];
    const stateToTypes = new Map();
    const stateToExpiry = new Map();
    const now = new Date();
    if (statesToInsert.length > 0) {
        try {
            const existingQuery = `SELECT state, spotlight_type, expiry FROM spotlight_states WHERE teacher_email = ?`;
            const existingResult = await client.execute(existingQuery, [email], { prepare: true });
            for (const row of existingResult.rows) {
                if (row.expiry && new Date(row.expiry) > now) {
                    if (!stateToTypes.has(row.state)) {
                        stateToTypes.set(row.state, new Set());
                    }
                    stateToTypes.get(row.state).add(String(row.spotlight_type).toLowerCase());
                    const exp = new Date(row.expiry);
                    if (!stateToExpiry.has(row.state) || exp > stateToExpiry.get(row.state)) stateToExpiry.set(row.state, exp);
                }
            }
        } catch (e) {
            console.warn('⚠️ Could not fetch existing spotlight states:', e.message);
        }
    }

    function combineForState(stateName) {
        const types = stateToTypes.get(stateName) || new Set();
        const hasExistingSkill = types.has('skill') || types.has('both');
        const hasExistingSubject = types.has('subject') || types.has('both');
        if (normalizedSpotlightType === 'both') return 'both';
        if (normalizedSpotlightType === 'skill' && hasExistingSubject) return 'both';
        if (normalizedSpotlightType === 'subject' && hasExistingSkill) return 'both';
        return normalizedSpotlightType;
    }

    const stateFinalTypes = new Map();
    for (const s of statesToInsert) {
        stateFinalTypes.set(s, combineForState(s));
    }

    // Use the first purchased state's combined type for the global teachers1 record
    let finalSpotlightType = statesToInsert.length > 0 ? stateFinalTypes.get(statesToInsert[0]) : normalizedSpotlightType;

    // Expiry follows the plan bought: Daily = 1 day, Weekly = 7 days, Monthly = 1 month
    const expiry = addDuration(now, purchase.duration);
    const durationDays = Math.round((expiry - now) / (24 * 60 * 60 * 1000));

    // teachers1: global spotlight flag (never shorten a longer existing subscription)
    const globalExpiry = currentGlobalExpiry && currentGlobalExpiry > expiry ? currentGlobalExpiry : expiry;
    const updateQuery = `
      UPDATE teachers1
      SET isspotlight = true, spotlight_type = ?, subscription_expiry = ?
      WHERE email = ? AND name = ?
    `;
    await client.execute(updateQuery, [finalSpotlightType, globalExpiry, email, teacherName], { prepare: true });

    // --- Create teacher invoice record (amounts come from the order, not the app) ---
    const invoiceId = require('uuid').v4();
    const currentDate = new Date();
    const dueDate = new Date(currentDate);
    dueDate.setDate(dueDate.getDate() + 30);

    const invoiceQuery = `
      INSERT INTO teacher_invoices (
        invoice_id, teacher_email, plan_title,
        subtotal, platform_fee, gst, total_amount, currency,
        status, date, due_date, description, razorpay_payment_id,
        created_at, location_state, location_city, duration_days
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `;

    const locationText = [city, Array.isArray(state) ? state.join(', ') : state].filter(Boolean).join(', ') || 'all regions';
    await client.execute(invoiceQuery, [
      invoiceId,
      email,
      purchase.label || 'Spotlight Subscription',
      purchase.price,
      purchase.platformFee,
      purchase.gst,
      purchase.total,
      'INR',
      'paid',
      currentDate.toISOString().split('T')[0],
      dueDate.toISOString().split('T')[0],
      `Spotlight promotion in ${locationText} – ${purchase.durationText || `${durationDays} days`} (${normalizedSpotlightType})`,
      paymentId,
      currentDate,
      (Array.isArray(state) ? state[0] : state) || null,
      city || null,
      durationDays
    ], { prepare: true });

    console.log(`✅ Spotlight invoice ${invoiceId} created for teacher ${email} (${purchase.planType}, ₹${purchase.total})`);

    // ── Write per-state spotlight row (supports multi-state purchases) ──
    // Each purchased state gets its own row; type can be 'skill', 'subject', or 'both'.
    if (statesToInsert.length > 0) {
      const spotlightStateQuery = `
        INSERT INTO spotlight_states (teacher_email, state, spotlight_type, expiry, invoice_id)
        VALUES (?, ?, ?, ?, ?)
      `;
      for (const s of statesToInsert) {
        const stateFinalType = stateFinalTypes.get(s) || normalizedSpotlightType;
        // When merged into 'both', keep the other type's remaining time instead of cutting it short
        const existingExpiry = stateToExpiry.get(s);
        const rowExpiry = stateFinalType === 'both' && existingExpiry && existingExpiry > expiry ? existingExpiry : expiry;
        await client.execute(spotlightStateQuery, [email, s, stateFinalType, rowExpiry, invoiceId], { prepare: true });
      }
      console.log(`✅ spotlight_states rows written for teacher ${email} → states: ${statesToInsert.join(', ')}`);
    }

    res.json({ success: true, message: "Spotlight activated successfully.", invoiceId, expiry, durationText: purchase.durationText });
  } catch (err) {
    console.error('Error verifying payment:', err);
    res.status(500).json({ error: 'Failed to verify payment' });
  }
});

// POST /api/payments/redeem-free-spotlight – activates a free per-state spotlight for a reached referral milestone.
// Writes the same rows as verify-payment-spotlight (teachers1, teacher_invoices, spotlight_states), with ₹0 amounts.
router.post('/redeem-free-spotlight', verifyToken, async (req, res) => {
  try {
    const email = req.user?.email;
    if (!email) return res.status(401).json({ success: false, message: 'Unauthorized' });

    const { state, city, durationMonths, spotlightType } = req.body;
    if (!state || typeof state !== 'string') {
      return res.status(400).json({ success: false, message: 'Please select a state' });
    }

    // Duration must correspond to a defined milestone
    const months = parseInt(durationMonths, 10);
    const milestone = MILESTONES.find(m => m.months === months);
    if (!milestone) {
      return res.status(400).json({ success: false, message: 'Invalid spotlight duration' });
    }

    // Referral milestone must actually be reached
    const userResult = await client.execute(
      `SELECT referral_count FROM users WHERE email = ? ALLOW FILTERING`,
      [email], { prepare: true }
    );
    const referralCount = userResult.rowLength > 0 ? (userResult.rows[0].referral_count || 0) : 0;
    if (referralCount < milestone.count) {
      return res.status(403).json({
        success: false,
        message: `You need ${milestone.count} successful referrals to redeem this reward`,
      });
    }

    // Each milestone can be redeemed only once (tracked via the invoice's payment id marker)
    const redemptionMarker = milestone.marker;
    const invoicesResult = await client.execute(
      `SELECT razorpay_payment_id FROM teacher_invoices WHERE teacher_email = ?`,
      [email], { prepare: true }
    );
    if (invoicesResult.rows.some(r => r.razorpay_payment_id === redemptionMarker)) {
      return res.status(409).json({ success: false, message: 'This reward has already been redeemed' });
    }

    // Teacher name is part of the teachers1 primary key
    const nameResult = await client.execute(
      `SELECT name, subscription_expiry FROM teachers1 WHERE email = ? ALLOW FILTERING`,
      [email], { prepare: true }
    );
    if (nameResult.rowLength === 0) {
      return res.status(404).json({ success: false, message: 'Teacher profile not found' });
    }
    const teacherName = nameResult.rows[0].name;
    const currentGlobalExpiry = nameResult.rows[0].subscription_expiry ? new Date(nameResult.rows[0].subscription_expiry) : null;

    // Normalize the spotlight type exactly like the paid flow: skill, subject, or both
    const rawSpotlightType = spotlightType ? String(spotlightType).toLowerCase() : '';
    const normalizedSpotlightType =
      rawSpotlightType.includes('skill') ? 'skill' :
      rawSpotlightType.includes('subject') ? 'subject' : 'both';

    // A spotlight type that's already active in this state can't be redeemed again
    const now = new Date();
    const existingResult = await client.execute(
      `SELECT state, spotlight_type, expiry FROM spotlight_states WHERE teacher_email = ?`,
      [email], { prepare: true }
    );
    const normalizedState = state.trim().toLowerCase();
    let hasExistingSkill = false;
    let hasExistingSubject = false;
    for (const row of existingResult.rows) {
      if (String(row.state || '').trim().toLowerCase() !== normalizedState) continue;
      if (!row.expiry || new Date(row.expiry) <= now) continue;
      const type = String(row.spotlight_type || '').toLowerCase();
      if (type === 'skill' || type === 'both') hasExistingSkill = true;
      if (type === 'subject' || type === 'both') hasExistingSubject = true;
    }
    const wantsSkill = normalizedSpotlightType === 'skill' || normalizedSpotlightType === 'both';
    const wantsSubject = normalizedSpotlightType === 'subject' || normalizedSpotlightType === 'both';
    if ((wantsSkill && hasExistingSkill) || (wantsSubject && hasExistingSubject)) {
      const taken = hasExistingSkill && hasExistingSubject ? 'Skill and Subject spotlights are'
        : hasExistingSkill ? 'Skill spotlight is' : 'Subject spotlight is';
      return res.status(409).json({ success: false, message: `${taken} already active in ${state}` });
    }
    // Combine with the other type already active in this state, like the paid flow does
    const finalSpotlightType = (wantsSkill || hasExistingSkill) && (wantsSubject || hasExistingSubject)
      ? 'both' : normalizedSpotlightType;

    const expiry = new Date(now);
    expiry.setMonth(expiry.getMonth() + months);
    const durationDays = Math.round((expiry - now) / (24 * 60 * 60 * 1000));

    // teachers1: global spotlight flag (never shorten a longer existing subscription)
    const globalExpiry = currentGlobalExpiry && currentGlobalExpiry > expiry ? currentGlobalExpiry : expiry;
    await client.execute(
      `UPDATE teachers1 SET isspotlight = true, spotlight_type = ?, subscription_expiry = ? WHERE email = ? AND name = ?`,
      [finalSpotlightType, globalExpiry, email, teacherName], { prepare: true }
    );

    // teacher_invoices: ₹0 record so it shows in Billing and the admin spotlight list
    const invoiceId = uuidv4();
    const today = now.toISOString().split('T')[0];
    await client.execute(`
      INSERT INTO teacher_invoices (
        invoice_id, teacher_email, plan_title,
        subtotal, platform_fee, gst, total_amount, currency,
        status, date, due_date, description, razorpay_payment_id,
        created_at, location_state, location_city, duration_days
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, [
      invoiceId,
      email,
      `Referral Reward - ${months} Months Spotlight`,
      0, 0, 0, 0,
      'INR',
      'free',
      today,
      today,
      `Spotlight promotion in ${city ? `${city}, ` : ''}${state} – ${months} months referral reward (${normalizedSpotlightType})`,
      redemptionMarker,
      now,
      state,
      city || null,
      durationDays,
    ], { prepare: true });

    // spotlight_states: the per-state row the Spotlight screen and student listings read
    await client.execute(
      `INSERT INTO spotlight_states (teacher_email, state, spotlight_type, expiry, invoice_id) VALUES (?, ?, ?, ?, ?)`,
      [email, state, finalSpotlightType, expiry, invoiceId], { prepare: true }
    );

    console.log(`✅ Free referral spotlight (${months}m) activated for ${email} in ${state} until ${expiry.toISOString()}`);
    res.json({ success: true, message: 'Spotlight activated successfully.', invoiceId, expiry });
  } catch (err) {
    console.error('Error redeeming free spotlight:', err);
    res.status(500).json({ success: false, message: 'Failed to redeem spotlight' });
  }
});

// GET /api/payments/spotlight-my-states  – returns all active spotlight purchases for the logged-in teacher
router.get('/spotlight-my-states', verifyToken, async (req, res) => {
  try {
    const email = req.user?.email;
    if (!email) return res.status(401).json({ error: 'Unauthorized' });

    const now = new Date();
    const result = await client.execute(
      `SELECT state, spotlight_type, expiry, invoice_id FROM spotlight_states WHERE teacher_email = ?`,
      [email], { prepare: true }
    );

    // Invoices tell us where each spotlight came from (referral reward vs paid purchase),
    // which type that invoice bought, and when it started
    const invoiceInfo = new Map();
    try {
      const invoicesResult = await client.execute(
        `SELECT invoice_id, plan_title, description, razorpay_payment_id, created_at, duration_days
         FROM teacher_invoices WHERE teacher_email = ?`,
        [email], { prepare: true }
      );
      for (const inv of invoicesResult.rows) {
        if (!inv.invoice_id) continue;
        const paymentId = inv.razorpay_payment_id || '';
        const planTitle = inv.plan_title || '';
        const isReferral = paymentId.startsWith('REFERRAL_MILESTONE_') || planTitle.startsWith('Referral Reward');
        // Description ends with "(skill|subject|both)"; spotlight_states may have been merged to 'both' later
        const descMatch = (inv.description || '').match(/\(([^)]+)\)\s*$/);
        const t = descMatch ? descMatch[1].toLowerCase() : '';
        const purchasedType = t.includes('both') ? 'both' : t.includes('skill') ? 'skill' : t.includes('subject') ? 'subject' : null;
        invoiceInfo.set(String(inv.invoice_id), {
          source: isReferral ? 'referral' : 'purchase',
          purchased_type: purchasedType,
          plan_title: planTitle || null,
          started_at: inv.created_at || null,
          duration_days: inv.duration_days || null,
        });
      }
    } catch (invErr) {
      console.warn('⚠️ Could not load invoices for spotlight-my-states:', invErr.message);
    }

    const states = [];
    for (const row of result.rows) {
      if (row.expiry && new Date(row.expiry) > now) {
        const info = row.invoice_id ? invoiceInfo.get(String(row.invoice_id)) : null;
        states.push({
          state: row.state,
          spotlight_type: row.spotlight_type,
          expiry: row.expiry,
          invoice_id: row.invoice_id,
          source: info?.source || 'purchase',
          purchased_type: info?.purchased_type || String(row.spotlight_type || '').toLowerCase() || null,
          plan_title: info?.plan_title || null,
          started_at: info?.started_at || null,
          duration_days: info?.duration_days || null,
        });
      }
    }

    res.json({ success: true, states });
  } catch (err) {
    console.error('Error fetching spotlight states:', err);
    res.status(500).json({ error: 'Failed to fetch spotlight states' });
  }
});

module.exports = router;
