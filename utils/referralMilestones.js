// Teacher referral milestones: cumulative referral count -> months of free spotlight.
// Each milestone covers its own range: first 7, then the next 12 (total 19), then the next 25 (total 44).
// Shared by referral info (achieved / redeemed flags) and free spotlight redemption.
//
// `marker` is the invoice razorpay_payment_id that records a redemption. It is fixed per milestone
// (and keeps the values written before the thresholds changed), so rewards already redeemed
// stay redeemed. Never derive it from `count`.
const MILESTONES = [
    { count: 7,  months: 3,  marker: 'REFERRAL_MILESTONE_7' },   // 3 months free
    { count: 19, months: 6,  marker: 'REFERRAL_MILESTONE_12' },  // 6 months free
    { count: 44, months: 12, marker: 'REFERRAL_MILESTONE_20' },  // 1 year free
];

module.exports = { MILESTONES };
