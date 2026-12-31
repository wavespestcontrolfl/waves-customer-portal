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
const isBlanked = (name) => /\[redacted\]/i.test(name);
const NOT_FOUND = 'An area on this map has a gate code in its name that you cannot see here. Open the map again, or ask the office to mark it.';

// Before a save: each blanked area name is the saved one again, a station on the map keeps its name, and every answer, the
// refusals too, goes back with the codes blanked out.
async function savedMapNames(req, res, next) {
  if (!isTechnicianRequest(req)) return next();
  try {
    const { customerId } = req.params;
    const hide = await codeHider(req, customerId);
    const send = res.json.bind(res);
    res.json = (body) => send(hide(body));
    const zones = await db('property_zones').where({ customer_id: customerId, is_active: true }).select('label');
    const hiddenNames = (shown) => zones.map(({ label }) => label).filter((label) => label !== shown && hide(label) === shown);
    // Two saved names can read the same once blanked, or the name changed since the map opened: neither is guessed.
    if ([].concat(req.body?.zoneShapes ?? []).some((shape) => isBlanked(shape?.areaLabel) && hiddenNames(shape.areaLabel).length !== 1)) return res.status(400).json({ error: NOT_FOUND, code: 'zone_shapes_invalid' });
    const zoneShapes = each(req.body?.zoneShapes, (shape) => ({ ...shape, areaLabel: hiddenNames(shape.areaLabel)[0] ?? shape.areaLabel }));
    const stations = each(req.body?.stations, ({ label, ...station }) => (station.id ? station : { ...station, label }));
    req.body = { ...req.body, zoneShapes, stations };
    return next();
  } catch (err) { return next(err); }
}

module.exports = { mapForCaller, savedMapNames };
