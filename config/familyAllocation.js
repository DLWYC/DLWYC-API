module.exports = {
  MAX_FAMILY_SIZE: 60,

  // Rule 1. HARD cap = never exceeded unless every family with space is already at it (see relaxation).
  // SOFT target = the allocator actively steers away from a family once it holds this many from one archdeaconry.
  MAX_PER_ARCHDEACONRY: 10,
  SOFT_TARGET_PER_ARCHDEACONRY: 8,

  // If an archdeaconry sends more than MAX_PER_ARCHDEACONRY * 12 people, Rule 1 is impossible for them.
  // true  = place the extras where the breach is smallest and log it on the family (registration still succeeds)
  // false = leave them unallocated (registered, but family = pending) for an admin to resolve
  ALLOW_SOFT_ARCHDEACONRY_RELAXATION: true,

  // People with no archdeaconry (visitors) are exempt from Rule 1: there is no parish bloc to break up.
  EXEMPT_UNSPECIFIED_ARCHDEACONRY: true,

  AGE_BANDS: ['teens', 'university_age', 'young_professional', 'thirty_plus'],
  AGE_BAND_RANGES: {
    teens: { min: 0, max: 19 }, // anyone under 13 is placed with the teens rather than rejected after paying
    university_age: { min: 20, max: 24 },
    young_professional: { min: 25, max: 29 },
    thirty_plus: { min: 30, max: 120 },
  },

  FAMILY_NAMES: [
    'Restore', 'Renew', 'Rebuild',  'Revive', 'Refocus',
    'Reconcile', 'Recommit', 'Rekindle', 'Rejoice', 'Redeem'
  ],

  MAX_ALLOCATION_ATTEMPTS: 6,

  // Adaptive strategy: with few requests in flight, take the best-ranked family (precise).
  // When >= CONTENTION_THRESHOLD requests are in flight in this process they all read the same
  // snapshot and would stampede the same family, so pick randomly among the top-N instead.
  CONTENTION_THRESHOLD: 3,
  CONTENTION_MAX_POOL: 6,

  // reconcile() never touches a family that changed in the last N ms (a claim may be mid-flight).
  RECONCILE_QUIET_MS: 60 * 1000,
};
