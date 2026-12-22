/**
 * The grass type and lawn size a lawn visit's plan runs on: one reading for the schedule strip's label and for the job
 * card's grass and size box, so the two never say different things. Read-only; the box saves through
 * PUT /admin/customers/:id/turf-profile.
 */
const logger = require('./logger');
const { GRASS_SOURCE, grassTypeLabel, loadCustomerGrassContext } = require('./lawn-grass-context');

// How a one-time lawn is booked (the pair slot-reservation.js allows on a one_time_lawn row). A recurring lawn's grass
// is confirmed from the Compliance list (field-ai-wave1.js listUnconfirmedGrassLawns), which never lists these.
const ONE_TIME_LAWN_KEYS = new Set(['lawn_care_one_time', 'lawn_pest_knockdown']);

// The plan blocks each state already says in plain words; the card lists only the others.
const NO_TRACK_BLOCKS = ['missing_protocol_visit', 'lawn_protocol_unresolved'];
const NO_GRASS_BLOCKS = ['missing_turf_profile', ...NO_TRACK_BLOCKS];
const NO_SIZE_BLOCKS = ['missing_turf_profile', 'missing_lawn_area'];

/**
 * missing: the plan waits on the grass type, the lawn size, or both. no_program: Bahia, which the v13 program leaves
 * out. confirm: a one-time lawn whose grass came from the estimate, checked by nobody. saved: nothing to ask.
 * `title` is set for the first two only, the ones worth a look before the visit.
 */
function lawnGrassState({ grass, lawnSqft, serviceKey }) {
  if (grass.noProgram) return { state: 'no_program', title: 'No lawn program for Bahia', covers: ['lawn_v13_bahia_no_program', ...NO_TRACK_BLOCKS] };
  const noGrass = !grass.grassType && !grass.trackKey;
  if (noGrass || !lawnSqft) {
    const facts = [noGrass && 'grass type', !lawnSqft && 'lawn size'].filter(Boolean);
    return { state: 'missing', title: `No ${facts.join(' or ')} on file`, covers: [...(noGrass ? NO_GRASS_BLOCKS : []), ...(lawnSqft ? [] : NO_SIZE_BLOCKS)] };
  }
  const unchecked = grass.grassTypeSource === GRASS_SOURCE.ESTIMATE && ONE_TIME_LAWN_KEYS.has(serviceKey);
  return { state: unchecked ? 'confirm' : 'saved', title: null, covers: [] };
}

// lawnSqft is the turf profile's own size (the plan's propertyGate), never the older figure on the customer row: the plan
// doses from the profile alone. A failed read is null: no box and no reason, and the plan's own blocks still show.
async function loadLawnGrass({ customerId, serviceKey, lawnSqft }, dbh) {
  if (!customerId) return null;
  try {
    const grass = await loadCustomerGrassContext(customerId, dbh, { strict: true });
    const grassType = grass.grassType || grass.trackKey;
    return { ...lawnGrassState({ grass, lawnSqft, serviceKey }), grassType, grassLabel: grassTypeLabel(grassType), lawnSqft: lawnSqft || null };
  } catch (err) {
    logger.warn(`[job-card] grass and lawn size unavailable: ${err.message}`);
    return null;
  }
}

module.exports = { lawnGrassState, loadLawnGrass };
