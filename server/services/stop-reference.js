'use strict';

// The reference part of a stop's "Good to know": what to look for this month (species-staff-entry.js), and the products put
// down the last time this service was done at this address. A visit that recorded none
// (an inspection) is passed over; a callback counts, since its product is on the property too.
const { detectServiceLine } = require('./service-report/service-line-configs');
const { PROPERTY_SCOPE_COLUMNS } = require('./service-report/same-line-visit');
const { resolveVisitPropertyScope, sameResolvedProperty } = require('./service-report/visit-property-scope');
const { flaggedDeductionsOf, isFlaggedLine } = require('./flagged-product-lines');
const { problemsForStop } = require('./species-staff-entry');
const { etCalendarDayOf } = require('../utils/datetime-et');
const logger = require('./logger');

const MAX_VISITS = 50;

// A rate unit ("lb/1000sf") is not an amount applied, and a line flagged over its ceiling is a recorded typo: neither shows one.
function amountOf(row, flagged) {
  const amount = Number(row.total_amount);
  const unit = String(row.amount_unit || '').trim();
  return amount > 0 && unit && !unit.includes('/') && !isFlaggedLine(row, flagged) ? `${amount} ${unit}` : null;
}

// The newest visit at the same property. A newer one that cannot be tied to an address could be it, so the answer is then unknown.
async function newestHere(visits, here, dbh, caches) {
  for (const visit of visits) {
    const { key } = await resolveVisitPropertyScope(visit, dbh, caches);
    if (!key) return { unknown: true };
    if (sameResolvedProperty(here, key)) return { visit };
  }
  return {};
}

async function readLastProducts({ serviceId, customerId, serviceLine, scheduledDate }, dbh) {
  const rows = await dbh('service_records as sr')
    .leftJoin('scheduled_services as ss', 'ss.id', 'sr.scheduled_service_id')
    .where('sr.customer_id', customerId)
    // An unfinished visit's recorded products were still put down.
    .whereIn('sr.status', ['completed', 'incomplete'])
    .where('sr.service_date', '<', scheduledDate)
    .where((q) => q.where('sr.service_line', serviceLine).orWhereNull('sr.service_line'))
    .whereExists(dbh('service_products as sp').whereRaw('sp.service_record_id = sr.id').select(dbh.raw('1')))
    .orderBy([{ column: 'sr.service_date', order: 'desc' }, { column: 'sr.started_at', order: 'desc', nulls: 'last' }, { column: 'sr.id', order: 'desc' }])
    .limit(MAX_VISITS)
    .select('sr.id', 'sr.service_date', 'sr.service_line', 'sr.service_type', 'sr.is_callback', 'sr.structured_notes', ...PROPERTY_SCOPE_COLUMNS.map((column) => `ss.${column}`));
  const visits = rows.filter((row) => (row.service_line || detectServiceLine(row.service_type)) === serviceLine);
  // A full read may have left older visits out, so finding none in it is not the same as there being none.
  const none = rows.length === MAX_VISITS ? { unknown: true } : null;
  if (!visits.length) return none;
  const caches = { propertyById: new Map(), estimateById: new Map(), onLookupFailure: () => { throw new Error('property not read'); } };
  const own = await dbh('scheduled_services').where({ id: serviceId }).first(...PROPERTY_SCOPE_COLUMNS);
  const here = own ? (await resolveVisitPropertyScope(own, dbh, caches)).key : null;
  const { visit, unknown } = here ? await newestHere(visits, here, dbh, caches) : { unknown: true };
  if (!visit) return unknown ? { unknown: true } : none;
  // Products saved together share one time, so the name keeps their order the same on every read.
  const lines = await dbh('service_products').where({ service_record_id: visit.id }).orderBy(['created_at', 'product_name', 'id'])
    .select('id', 'product_id', 'product_name', 'total_amount', 'amount_unit');
  const flagged = flaggedDeductionsOf(visit.structured_notes);
  return {
    date: etCalendarDayOf(visit.service_date),
    callback: Boolean(visit.is_callback),
    products: lines.map((row) => ({ name: row.product_name, amount: amountOf(row, flagged) })),
  };
}

/** { date, callback, products: [{ name, amount }] }, null when there is none, or { unknown: true } when nobody can say. Never throws. */
async function lastProductsUsed(stop, dbh) {
  try {
    return await readLastProducts(stop, dbh);
  } catch (err) {
    // No driver message: it can echo SQL and bound values.
    logger.warn(`[stop-reference] last products not read for ${stop.serviceId}: ${err?.code || err?.name || 'Error'}`);
    return { unknown: true };
  }
}

/** `facts`: the job card's. `procedure`: the visit's own protocol, whose program decides the list. */
const stopReference = async (facts, procedure, dbh) => ({
  lookFor: problemsForStop({ serviceLine: facts.serviceLine, programKey: procedure?.programKey, scheduledDate: facts.scheduledDate, group: procedure?.forPest, words: JSON.stringify(facts.notes || '') }),
  lastProducts: await lastProductsUsed(facts, dbh),
});

module.exports = { lastProductsUsed, stopReference };
