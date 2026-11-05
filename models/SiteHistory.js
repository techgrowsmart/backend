/**
 * gogrowsmart.com visits from before live tracking started, rebuilt from the
 * web server's access logs by scripts/import-site-history.js.
 *
 * There is one document (_id: 'access-logs'). Re-running the import replaces it,
 * so the totals are never double counted.
 */
const mongoose = require('mongoose');

const SiteHistoryDaySchema = new mongoose.Schema(
  {
    day: { type: String, required: true }, // YYYY-MM-DD, India time
    visitors: { type: Number, default: 0 },
    visits: { type: Number, default: 0 },
    pageViews: { type: Number, default: 0 },
  },
  { _id: false }
);

const SiteHistorySchema = new mongoose.Schema(
  {
    _id: { type: String, default: 'access-logs' },
    uniqueVisitors: { type: Number, default: 0 },
    visits: { type: Number, default: 0 },
    pageViews: { type: Number, default: 0 },
    from: { type: Date, default: null },
    to: { type: Date, default: null },
    days: { type: [SiteHistoryDaySchema], default: [] },
    files: { type: [String], default: [] },
    importedAt: { type: Date, default: Date.now },
  },
  { versionKey: false, collection: 'sitehistories' }
);

module.exports = mongoose.models.SiteHistory || mongoose.model('SiteHistory', SiteHistorySchema);
