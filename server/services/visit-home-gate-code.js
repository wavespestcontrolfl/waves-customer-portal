/**
 * A gate code added from a visit to a home that is in no neighborhood (owner
 * 2026-12-20: "save the code to the home, but also let admin know that you
 * need to add the neighborhood").
 *
 * The code is the home's own standing gate code: live at once on that
 * customer's stops at the home, and the home shows under Homes not placed on
 * the Gate codes tab. The office gets one bell per home to place it; placing
 * the home (or deciding it has no neighborhood) closes the bell.
 *
 * Never log or echo a code: ids and error codes only.
 */
const logger = require('./logger');
const access = require('./access-code-capture');
const { raiseAdminAlert } = require('./admin-alert-compose');
const { fitAction } = require('./admin-alert-names');

const CATEGORY = 'access_codes';
const AREA = 'Customers';
// The customer's record: its neighborhood picker is where the home is placed.
const linkFor = (customerId) => `/admin/customers?customerId=${customerId}`;
const bellKey = (propertyId) => `home-gate-code-unplaced:${propertyId}`;

const HOME_UNKNOWN = {
  status: 409,
  body: { error: 'This stop has no home on file yet. Ask the office to set one.', code: 'no_home' },
};

// Inside the caller's transaction, which holds the visit: saves `code` as the
// standing gate code of the visit's home. The same code already on file is a
// success (it is on the stop either way). Returns { status, body }.
async function saveHomeGateCode(trx, { customerId, propertyId, code, staffId }) {
  const out = await access.addByStaff(trx, {
    customerId, propertyId, kind: 'neighborhood_gate', life: 'standing', code, adminUserId: staffId || null,
  });
  if (out.ok === false && out.code !== 'duplicate_active') {
    if (['invalid_property', 'property_required', 'customer_not_found'].includes(out.code)) return HOME_UNKNOWN;
    return { status: 400, body: { error: 'Could not save the gate code', code: out.code } };
  }
  // An office decision (a link, or "no neighborhood") is final; anything else still needs one.
  const home = await trx('customer_properties').where({ id: propertyId }).first('neighborhood_source');
  return {
    status: out.ok === false ? 200 : 201,
    body: { status: 'active', scope: 'home' },
    unplaced: home?.neighborhood_source === 'office' ? null : { customerId, propertyId },
  };
}

// After the save committed. Never throws: the code is saved either way, and
// the home is on the Homes not placed list.
async function ringUnplacedHome(conn, { customerId, propertyId }) {
  try {
    const c = await conn('customers').where({ id: customerId }).first('first_name', 'last_name');
    const name = [c?.first_name, c?.last_name].filter(Boolean).join(' ') || 'a customer';
    return await raiseAdminAlert(CATEGORY, {
      area: AREA,
      action: fitAction(AREA, name, [(who) => `add ${who}'s neighborhood`]),
      why: 'A gate code was saved at this home on a visit; other stops there get it once the home is placed.',
      severity: 'needs-you',
      link: linkFor(customerId),
      subject: { type: 'customer', id: customerId },
      doneWhen: 'home_placed',
      who: 'person',
    }, { dedupeKey: bellKey(propertyId) });
  } catch (err) {
    logger.warn(`[visit-home-gate-code] bell failed for ${propertyId} (${err.code || err.name || 'error'})`);
    return null;
  }
}

// The office placed the home or decided it has no neighborhood. Never throws.
async function closeUnplacedHomeBell(conn, propertyId) {
  try {
    return Number(await require('./admin-alert-episodes').closeAdminAlertKeys(conn, [bellKey(propertyId)], 'home_placed', {
      resolution: 'The office set the neighborhood',
    })) || 0;
  } catch (err) {
    logger.warn(`[visit-home-gate-code] bell close failed for ${propertyId} (${err.code || err.name || 'error'})`);
    return 0;
  }
}

module.exports = { saveHomeGateCode, ringUnplacedHome, closeUnplacedHomeBell, bellKey };
