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

/**
 * missing: the plan waits on the lawn size. saved: nothing to ask. `title` is set for the first only, the one worth a look
 * before the visit; `covers` is the plan block it already says in plain words, so the card lists only the others.
 */
function lawnGrassState({ lawnSqft }) {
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

/** The grass recorded for a visit's own lawn, for the full form's Bahia line, or null. A failed read never holds back what it rides with. */
async function visitGrassType(serviceId, dbh) {
  try {
    return (await visitGrassProfile({ serviceId }, dbh)).grassType;
  } catch (err) {
    logger.warn(`[job-card] visit grass unavailable: ${err.message}`);
    return null;
  }
}

async function loadLawnGrass({ customerId, serviceId = null, lawnSqft }, dbh) {
  if (!customerId) return null;
  try {
    const grass = await loadCustomerGrassContext(customerId, dbh, { strict: true });
    // The patches of another grass, for the products that have to stay off them.
    const visitGrass = await visitGrassProfile({ serviceId, customerId }, dbh);
    const { otherGrasses, cultivar = null } = visitGrass;
    // The visit's own lawn first: a record that names Bahia only by its track must not be read from older customer text.
    // A visit whose own lawn has no grass on file may be at another property, so the customer's Bahia is not claimed for it.
    const customerGrass = grass.grassType || grass.trackKey;
    const grassType = visitGrass.grassType || (serviceId && customerGrass === 'bahia' ? null : customerGrass) || DEFAULT_GRASS;
    return { ...lawnGrassState({ lawnSqft }), otherGrasses, cultivar, speedzone: speedzoneOnStAugustine(cultivar), grassType, grassLabel: grassTypeLabel(grassType), lawnSqft: lawnSqft || null };
  } catch (err) {
    logger.warn(`[job-card] grass and lawn size unavailable: ${err.message}`);
    return null;
  }
}

module.exports = { lawnGrassState, loadLawnGrass, visitGrassProfile, visitGrassType };
