const { AGE_BAND_RANGES } = require('../config/familyAllocation');

/**
 * User.age is stored as a String (users.js). Parse it defensively:
 * "19" -> 19, " 19 " -> 19, "19.5" -> 19, "abc" / "" / null -> null.
 */
function parseAge(age) {
  if (age === null || age === undefined) return null;
  const n = Math.floor(Number.parseFloat(String(age).trim()));
  return Number.isFinite(n) && n >= 0 && n <= 120 ? n : null;
}

/** Numeric age -> band name, or null when it cannot be placed. Never throws. */
function ageToBand(age) {
  const n = typeof age === 'number' ? age : parseAge(age);
  if (n === null) return null;
  for (const [band, range] of Object.entries(AGE_BAND_RANGES)) {
    if (n >= range.min && n <= range.max) return band;
  }
  return null;
}

/** What the allocator uses: the stored string age -> band (or null = "unknown"). */
function computeAgeBand(age) {
  return ageToBand(parseAge(age));
}

module.exports = { parseAge, ageToBand, computeAgeBand };
