// ─── Spotlight plans ───
// The backend decides what a teacher pays for a spotlight and how long it lasts.
// The app shows the same numbers from Growsmart/constants/spotlightPlans.ts,
// so keep both files in sync when prices change.

const PLATFORM_FEE = 4; // ₹, added to every plan
const GST_PERCENT = 18; // charged on plan price + platform fee

// Real (paid) plans
const PLANS = {
  Daily: { price: 149, label: '1 Day Spotlight', duration: { days: 1 }, durationText: '1 day' },
  Weekly: { price: 999, label: '1 Week Spotlight', duration: { days: 7 }, durationText: '1 week' },
  Monthly: { price: 2999, label: '1 Month Spotlight', duration: { months: 1 }, durationText: '1 month' },
};

// ═══════════════════════════════════════════════════════════════════════
// PROMO OFFER: "3 Months FREE Spotlight" limited-time offer (SWITCHED OFF)
// While it ran, every plan (Daily / Weekly / Monthly) cost ₹1 and gave
// 3 months of spotlight. Kept here so it can be brought back later.
// To turn it back on, set this to true AND set SPOTLIGHT_PROMO_ENABLED
// to true in Growsmart/constants/spotlightPlans.ts.
const SPOTLIGHT_PROMO_ENABLED = false;
const PROMO_PLAN = {
  price: 1,
  label: '3 Months Spotlight (Promo ₹1)',
  duration: { months: 3 },
  durationText: '3 months',
};
// ═══ END PROMO OFFER ═══════════════════════════════════════════════════

// Returns the plan a teacher is charged for right now, or null for an unknown plan type.
function getSpotlightPlan(planType) {
  const key = Object.keys(PLANS).find(k => k.toLowerCase() === String(planType || '').toLowerCase());
  if (!key) return null;
  // PROMO OFFER: while the promo is on, every plan is replaced by the ₹1 / 3-month promo plan
  const plan = SPOTLIGHT_PROMO_ENABLED ? { ...PLANS[key], ...PROMO_PLAN } : PLANS[key];
  return { type: key, ...plan };
}

// Price breakdown, worked out in paise so the total is exact.
function quoteSpotlightPlan(plan) {
  const subtotalPaise = (plan.price + PLATFORM_FEE) * 100;
  const gstPaise = Math.round((subtotalPaise * GST_PERCENT) / 100);
  const totalPaise = subtotalPaise + gstPaise;
  return {
    price: plan.price,
    platformFee: PLATFORM_FEE,
    gst: gstPaise / 100,
    total: totalPaise / 100,
    totalPaise,
  };
}

// Older app builds create a plain order with only an amount. Match that amount to a plan.
function findPlanTypeByAmount(amountPaise) {
  const amount = Number(amountPaise);
  return Object.keys(PLANS).find(k => quoteSpotlightPlan(getSpotlightPlan(k)).totalPaise === amount) || null;
}

function addDuration(start, duration) {
  const end = new Date(start);
  if (duration.months) {
    const day = end.getDate();
    end.setDate(1);
    end.setMonth(end.getMonth() + Number(duration.months));
    // Jan 31 + 1 month → Feb 28/29, not Mar 3
    const lastDay = new Date(end.getFullYear(), end.getMonth() + 1, 0).getDate();
    end.setDate(Math.min(day, lastDay));
  }
  if (duration.days) end.setDate(end.getDate() + Number(duration.days));
  return end;
}

module.exports = {
  PLATFORM_FEE,
  GST_PERCENT,
  PLANS,
  SPOTLIGHT_PROMO_ENABLED,
  PROMO_PLAN,
  getSpotlightPlan,
  quoteSpotlightPlan,
  findPlanTypeByAmount,
  addDuration,
};
