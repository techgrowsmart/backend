// Per-subject/skill discount helpers.
// A tuition may carry an optional discount:
//   discountType:  'percent' | 'flat'
//   discountValue: number as string (percent: 1-100, flat: rupees, must not exceed charge)
// The discounted price is stored as discountedCharge so readers don't need to recompute.
//
// A tuition also carries chargeType, the billing unit that charge (and discountedCharge) is quoted in:
//   'month' (per month) | 'class' (per class/session) | 'hour' (per hour)
// Tuitions saved before this field existed were always monthly, so a missing/unknown value means 'month'.

const DISCOUNT_TYPES = ['percent', 'flat'];
const CHARGE_TYPES = ['month', 'class', 'hour'];

const normalizeChargeType = (v) => {
    const type = String(v || '').trim().toLowerCase();
    return CHARGE_TYPES.includes(type) ? type : 'month';
};

const parseAmount = (v) => {
    if (v === undefined || v === null) return NaN;
    const n = parseFloat(String(v).replace(/[^0-9.]/g, ''));
    return Number.isFinite(n) ? n : NaN;
};

// Returns { fields } with the sanitized discount fields to spread into a tuition,
// or { error } when the teacher supplied an invalid discount.
const normalizeDiscount = (t, label = 'tuition') => {
    const rawValue = t.discountValue;
    const hasValue = rawValue !== undefined && rawValue !== null && String(rawValue).trim() !== '';
    if (!hasValue) {
        return { fields: { discountType: '', discountValue: '', discountedCharge: '' } };
    }

    const type = DISCOUNT_TYPES.includes(t.discountType) ? t.discountType : 'percent';
    const value = parseAmount(rawValue);
    if (!Number.isFinite(value) || value <= 0) {
        return { error: `Discount for ${label} must be a number greater than 0` };
    }

    const charge = parseAmount(t.charge);
    if (!Number.isFinite(charge) || charge <= 0) {
        return { error: `Set a charge for ${label} before adding a discount` };
    }

    if (type === 'percent' && value > 100) {
        return { error: `Percentage discount for ${label} cannot exceed 100%` };
    }
    if (type === 'flat' && value > charge) {
        return { error: `Flat discount for ${label} cannot exceed its charge (₹${charge})` };
    }

    const discounted = type === 'percent' ? charge * (1 - value / 100) : charge - value;
    return {
        fields: {
            discountType: type,
            discountValue: String(value),
            discountedCharge: String(Math.max(0, Math.round(discounted))),
        },
    };
};

const tuitionLabel = (t) => t.skill || [t.subject, t.class || t.university].filter(Boolean).join(' - ') || 'tuition';

module.exports = { normalizeDiscount, normalizeChargeType, tuitionLabel, DISCOUNT_TYPES, CHARGE_TYPES };
