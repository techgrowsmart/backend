// India State / union territory -> City / district -> Town / locality data for the
// teacher and student profile screens. Serves EXACTLY the same data as the
// organisation advertising portal ("Banner advertising" location fields):
//   Growsmart_organisation_registration_with_adv_portal/frontend/lib/indiaStates.ts  (state list + order)
//   Growsmart_organisation_registration_with_adv_portal/frontend/public/india-locations/<index>.json
//
// The JSON folder is looked up in this order:
//   1. INDIA_LOCATIONS_DIR environment variable
//   2. crowd-teach-backend/data/india-locations   (copy the portal folder here for Docker / separate deploys)
//   3. the portal folder next to this backend in the monorepo
//
//   GET /api/india-locations/states   -> { states: [...] }
//   GET /api/india-locations/:index   -> { "<city / district>": ["<town / locality>", ...], ... }

const express = require("express");
const fs = require("fs");
const path = require("path");

// Same order as the portal's indiaStates.ts: the JSON file name is the index in this list.
const INDIA_STATES = [
  "Andaman and Nicobar Islands", "Andhra Pradesh", "Arunachal Pradesh", "Assam", "Bihar", "Chandigarh",
  "Chhattisgarh", "Dadra and Nagar Haveli and Daman and Diu", "Delhi", "Goa", "Gujarat", "Haryana",
  "Himachal Pradesh", "Jammu and Kashmir", "Jharkhand", "Karnataka", "Kerala", "Ladakh", "Lakshadweep",
  "Madhya Pradesh", "Maharashtra", "Manipur", "Meghalaya", "Mizoram", "Nagaland", "Odisha", "Puducherry",
  "Punjab", "Rajasthan", "Sikkim", "Tamil Nadu", "Telangana", "Tripura", "Uttar Pradesh", "Uttarakhand",
  "West Bengal",
];

const CANDIDATE_DIRS = [
  process.env.INDIA_LOCATIONS_DIR,
  path.join(__dirname, "..", "data", "india-locations"),
  path.join(__dirname, "..", "..", "Growsmart_organisation_registration_with_adv_portal", "frontend", "public", "india-locations"),
].filter(Boolean);

const DATA_DIR = CANDIDATE_DIRS.find(dir => fs.existsSync(path.join(dir, "0.json"))) || null;
if (DATA_DIR) console.log(`✅ India location data: ${DATA_DIR}`);
else console.error("❌ India location data not found. Copy the portal's public/india-locations folder to crowd-teach-backend/data/india-locations or set INDIA_LOCATIONS_DIR.");

const cache = new Map();
function citiesForIndex(index) {
  if (!DATA_DIR || !Number.isInteger(index) || index < 0 || index >= INDIA_STATES.length) return null;
  if (!cache.has(index)) cache.set(index, JSON.parse(fs.readFileSync(path.join(DATA_DIR, `${index}.json`), "utf8")));
  return cache.get(index);
}

/**
 * Checks a State / City / Town choice against the portal data.
 * Empty values are allowed (the caller decides what is required).
 * Returns an error message, or null when valid. If the data folder is missing, nothing is rejected.
 */
function validateIndiaLocation({ stateName = "", city = "", town = "" }) {
  if (!stateName && !city && !town) return null;
  if (!stateName) return "Select a state / union territory first.";
  const index = INDIA_STATES.indexOf(stateName);
  if (index === -1) return "Select a valid state / union territory.";
  const cities = citiesForIndex(index);
  if (!cities) return null;
  if (!city) return town ? "Select a city / district first." : null;
  if (!cities[city]) return `Select a valid city / district in ${stateName}.`;
  if (town && !cities[city].includes(town)) return `Select a valid town / locality in ${city}.`;
  return null;
}

const router = express.Router();

router.get("/india-locations/states", (_req, res) => {
  res.setHeader("Cache-Control", "public, max-age=86400");
  res.json({ states: INDIA_STATES });
});

router.get("/india-locations/:index", (req, res) => {
  const index = Number(req.params.index);
  if (!Number.isInteger(index) || index < 0 || index >= INDIA_STATES.length) return res.status(404).json({ error: "Unknown state / union territory." });
  try {
    const cities = citiesForIndex(index);
    if (!cities) return res.status(503).json({ error: "Location list is not available on the server." });
    res.setHeader("Cache-Control", "public, max-age=86400");
    res.json(cities);
  } catch (err) {
    console.error("❌ India location data read failed:", err.message);
    res.status(500).json({ error: "Location list could not load." });
  }
});

module.exports = router;
module.exports.INDIA_STATES = INDIA_STATES;
module.exports.validateIndiaLocation = validateIndiaLocation;
