/**
 * The hand-typed names on a property's map (treatment areas and bait stations), for a technician on the customer page: a code
 * on file for the customer is blanked out, and a mark saved under a blanked name keeps the name it had.
 */
const db = require('../../models/db');
const { isTechnicianRequest } = require('../technician-visit-scope');
const { codeHider } = require('./tech-customer-preferences');

async function mapForCaller(req, customerId, payload) {
  if (!isTechnicianRequest(req)) return payload;
  const hide = await codeHider(req, customerId);
  const named = (rows) => rows?.map((row) => ({ ...row, label: hide(row.label) }));
  return { ...payload, zones: named(payload.zones), stations: named(payload.stations) };
}

const each = (rows, change) => (Array.isArray(rows) ? rows.map((row) => (row && typeof row === 'object' ? change(row) : row)) : rows);

// Before a save: each blanked area name is the saved one again, and a blanked station name is left as it is.
async function savedMapNames(req, _res, next) {
  if (!isTechnicianRequest(req)) return next();
  try {
    const { customerId } = req.params;
    const hide = await codeHider(req, customerId);
    const zones = await db('property_zones').where({ customer_id: customerId, is_active: true }).select('label');
    const savedName = new Map(zones.map(({ label }) => [hide(label), label]));
    req.body = {
      ...req.body,
      zoneShapes: each(req.body?.zoneShapes, (shape) => ({ ...shape, areaLabel: savedName.get(shape.areaLabel) ?? shape.areaLabel })),
      stations: each(req.body?.stations, ({ label, ...station }) => (/\[redacted\]/i.test(label) ? station : { ...station, label })),
    };
    return next();
  } catch (err) { return next(err); }
}

module.exports = { mapForCaller, savedMapNames };
