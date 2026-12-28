/**
 * The grass type and lawn size a lawn visit's plan runs on: one reading for the schedule strip's label and for the job
 * card's grass and size box, so the two never say different things. Read-only; the box saves through
 * PUT /admin/customers/:id/turf-profile.
 */
const logger = require('./logger');
const { speedzoneOnStAugustine } = require('../config/speedzone-varieties');
const { grassTypeLabel, loadCustomerGrassContext } = require('./lawn-grass-context');

// A lawn with no grass on file is planned as St. Augustine (owner 2026-12-24: "95% St. Augustine here"), as the plan engine does
// (selectProtocolVisit). Shown, never saved: the customer record keeps its blank until someone picks a grass.
const DEFAULT_GRASS = 'st_augustine';

// The plan blocks each state already says in plain words; the card lists only the others.
const NO_TRACK_BLOCKS = ['missing_protocol_visit', 'lawn_protocol_unresolved'];

/**
 * missing: the plan waits on the lawn size. no_program: Bahia, which the v13 program leaves out. saved: nothing to ask.
 * `title` is set for the first two only, the ones worth a look before the visit.
 */
function lawnGrassState({ grass, lawnSqft }) {
  if (grass.noProgram) return { state: 'no_program', title: 'No lawn program for Bahia', covers: ['lawn_v13_bahia_no_program', ...NO_TRACK_BLOCKS] };
  if (!lawnSqft) return { state: 'missing', title: 'No lawn size on file', covers: ['missing_lawn_area'] };
  return { state: 'saved', title: null, covers: [] };
}

// lawnSqft is the size the plan doses from (its propertyGate: the turf profile's, else the property's estimate), never the older
// figure on the customer row. A failed read is null: no box and no reason, and the plan's own blocks still show.
// The visit's own property decides which lawn this is, so the whole visit row is read, not the customer alone.
async function visitGrassProfile({ serviceId, customerId }, dbh) {
  const visit = serviceId ? await dbh('scheduled_services').where({ id: serviceId }).first() : null;
  return require('./lawn-product-grass-warnings').loadVisitGrassProfile(visit || { customer_id: customerId }, dbh);
}

async function loadLawnGrass({ customerId, serviceId = null, lawnSqft }, dbh) {
  if (!customerId) return null;
  try {
    const grass = await loadCustomerGrassContext(customerId, dbh, { strict: true });
    const grassType = grass.grassType || grass.trackKey || DEFAULT_GRASS;
    // The patches of another grass, for the products that have to stay off them.
    const { otherGrasses, cultivar = null } = await visitGrassProfile({ serviceId, customerId }, dbh);
    return { ...lawnGrassState({ grass, lawnSqft }), ...(grass.noProgram && { guide: require('../config/grass-notes').BAHIA_GUIDE }), otherGrasses, cultivar, speedzone: speedzoneOnStAugustine(cultivar), grassType, grassLabel: grassTypeLabel(grassType), lawnSqft: lawnSqft || null };
  } catch (err) {
    logger.warn(`[job-card] grass and lawn size unavailable: ${err.message}`);
    return null;
  }
}

module.exports = { lawnGrassState, loadLawnGrass, visitGrassProfile };
