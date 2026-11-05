// Normalises the optional teacher "expertised" / student "intrested" profile
// tags. Accepts an array, a JSON array string (multipart forms) or a
// comma-separated string and returns a clean, de-duplicated array.
const MAX_TAGS = 20;
const MAX_TAG_LENGTH = 60;

const parseProfileTags = (raw) => {
  let list = [];
  if (Array.isArray(raw)) {
    list = raw;
  } else if (typeof raw === "string" && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      list = Array.isArray(parsed) ? parsed : [raw];
    } catch {
      list = raw.split(",");
    }
  }
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (typeof item !== "string") continue;
    const tag = item.trim().replace(/\s+/g, " ").slice(0, MAX_TAG_LENGTH);
    if (!tag || seen.has(tag.toLowerCase())) continue;
    seen.add(tag.toLowerCase());
    out.push(tag);
    if (out.length >= MAX_TAGS) break;
  }
  return out;
};

module.exports = { parseProfileTags };
