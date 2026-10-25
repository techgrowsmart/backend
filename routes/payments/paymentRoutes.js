const express = require('express');
const router = express.Router();
const { createOrder, verifyPayment } = require('../../services/razorpayService');
const client = require('../../config/db');
const axios = require('axios')
const cassandra= require('cassandra-driver')
const verifyToken = require('../../utils/verifyToken');
const { v4: uuidv4 } = require('uuid');
const { MILESTONES } = require('../../utils/referralMilestones');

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

router.post('/verify-payment-spotlight', verifyToken, async (req, res) => {
  try {
    const {
      orderId, paymentId, signature, email, name, amount,
      planLabel, planType, state, city,
      baseAmount, platformFee, gst, totalAmount,
      spotlightType
    } = req.body;

    if (!orderId || !paymentId || !signature || !email || !amount || !name) {
      return res.status(400).json({ error: 'Missing required fields' });
    }

    // Verify Razorpay signature
    const isValid = verifyPayment(orderId, paymentId, signature);
    if (!isValid) {
      return res.status(400).json({ error: 'Invalid payment signature' });
    }

    // --- Step 1: Fetch the teacher's name from teachers1 table using email
    // Since teachers1 has primary key (email, name), we need name for update.
    const getNameQuery = `SELECT name FROM teachers1 WHERE email = ? ALLOW FILTERING`;
    const nameResult = await client.execute(getNameQuery, [email], { prepare: true });
    let teacherName = name;
    if (nameResult.rowLength === 0) {
      // Fallback: use the name from request body (passed from frontend)
      console.log(`⚠️ Teacher not found in teachers1, using request name: ${name}`);
    } else {
      teacherName = nameResult.rows[0].name;
    }

    // Normalize the purchased spotlight type: skill, subject, or both
    const rawSpotlightType = spotlightType ? String(spotlightType).toLowerCase() : '';
    const normalizedSpotlightType =
      rawSpotlightType.includes('skill') ? 'skill' :
      rawSpotlightType.includes('subject') ? 'subject' : 'both';

    // Check active spotlight purchases per state; combine to 'both' only within the same state
    const statesToInsert = state ? (Array.isArray(state) ? state : [state]) : [];
    const stateToTypes = new Map();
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

    // Update teacher spotlight status (3 months expiry)
    const expiry = new Date();
    expiry.setMonth(expiry.getMonth() + 3);
    const updateQuery = `
      UPDATE teachers1
      SET isspotlight = true, spotlight_type = ?, subscription_expiry = ?
      WHERE email = ? AND name = ?
    `;
    await client.execute(updateQuery, [finalSpotlightType, expiry, email, teacherName], { prepare: true });

    // --- Create teacher invoice record (no change here) ---
    const invoiceId = require('uuid').v4();
    const currentDate = new Date();
    const dueDate = new Date(currentDate);
    dueDate.setDate(dueDate.getDate() + 30);

    const finalBase = parseFloat(baseAmount) || parseFloat(amount) || 0;
    const finalPlatform = parseFloat(platformFee) || 4;
    const finalGst = parseFloat(gst) || ((finalBase + finalPlatform) * 0.18);
    const finalTotal = parseFloat(totalAmount) || (finalBase + finalPlatform + finalGst);

    const invoiceQuery = `
      INSERT INTO teacher_invoices (
        invoice_id, teacher_email, plan_title,
        subtotal, platform_fee, gst, total_amount, currency,
        status, date, due_date, description, razorpay_payment_id,
        created_at, location_state, location_city, duration_days
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `;

    await client.execute(invoiceQuery, [
      invoiceId,
      email,
      planLabel || 'Spotlight Subscription - 3 Months',
      finalBase,
      finalPlatform,
      finalGst,
      finalTotal,
      'INR',
      'paid',
      currentDate.toISOString().split('T')[0],
      dueDate.toISOString().split('T')[0],
      `Spotlight promotion in ${city}, ${state} – 3 months (${normalizedSpotlightType})`,
      paymentId,
      currentDate,
      state || null,
      city || null,
      90
    ], { prepare: true });

    console.log(`✅ Spotlight invoice ${invoiceId} created for teacher ${email}`);

    // ── Write per-state spotlight row (supports multi-state purchases) ──
    // Each purchased state gets its own row; type can be 'skill', 'subject', or 'both'.
    if (statesToInsert.length > 0) {
      const spotlightStateQuery = `
        INSERT INTO spotlight_states (teacher_email, state, spotlight_type, expiry, invoice_id)
        VALUES (?, ?, ?, ?, ?)
      `;
      for (const s of statesToInsert) {
        const stateFinalType = stateFinalTypes.get(s) || normalizedSpotlightType;
        await client.execute(spotlightStateQuery, [email, s, stateFinalType, expiry, invoiceId], { prepare: true });
      }
      console.log(`✅ spotlight_states rows written for teacher ${email} → states: ${statesToInsert.join(', ')}`);
    }

    res.json({ success: true, message: "Spotlight activated successfully.", invoiceId });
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

    const states = [];
    for (const row of result.rows) {
      if (row.expiry && new Date(row.expiry) > now) {
        states.push({
          state: row.state,
          spotlight_type: row.spotlight_type,
          expiry: row.expiry,
          invoice_id: row.invoice_id,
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
