// The re-entry a completion shows from the labels of the products picked on the screen: the lawn sheets' one line, and
// "Once dry" outside on every other service (owner 2026-12-30), which the completion keeps on the record. The minutes
// come from productReentryFloor, the floor the completion applies. The words come from the report's own re-entry rule (service-report/lawn-report-facts.js visitReentry).
const db = require('../models/db');
const logger = require('./logger');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_PRODUCTS = 50;
const ONCE_DRY = 'Once dry';
const CONDITION = { dry: ONCE_DRY, watered_in_and_dry: 'Once watered in and dry' };

/** The picks of a `products=<id>:<method>,<id>` query value, as the completion's own product rows: uuids only, each pair once, bounded. */
function parseReentryProducts(raw) {
  const pairs = [...new Set(String(raw || '').toLowerCase().split(',').map((pair) => pair.trim()))].map((pair) => pair.split(':'));
  return pairs.filter(([id]) => UUID_RE.test(id)).slice(0, MAX_PRODUCTS)
    .map(([productId, method]) => ({ productId, ...(method ? { applicationMethod: method } : {}) }));
}

const hoursOf = (row) => {
  const hours = Number(row.rei_hours);
  return Number.isFinite(hours) && hours > 0 ? hours : 0;
};

// A trap or glue board holds no pesticide; a bait gel, station or wall-void dust says so on its confirmed label.
const needsNoWait = (row, facts) => row.category === 'rodent_trap' || /^no re-entry wait(?: for living spaces)?;/i.test(facts?.reentrySummary || '');

// Labels that ask for more than dry inside, whatever their saved wording says, so a visit that treats inside keeps its times:
// Tekko Pro IGR (label of 2025-05-22), "Ventilate treated rooms thoroughly for two (2) hours after treatment", and
// Aprehend (label of 2018-06-20), "Keep unprotected persons and pets out of treated areas ... after treating for 4 hours".
const MORE_THAN_DRY_INSIDE = new Set(['53883-335', '73079-15']);

// The shared condition of the products whose label states no hours, or null when one is not confirmed.
function conditionOf(rows, picks, serviceLine) {
  const { inferServiceReportApplicationMethod } = require('./complete-scheduled-service');
  const { approvedReportProductFacts } = require('./service-report/report-data');
  const { visitReentry } = require('./service-report/lawn-report-facts');
  // Off lawn a gel, a station or a trap has nothing that dries, so it never holds the visit back. Only such products: nothing to wait for.
  const drying = serviceLine === 'lawn' ? rows : rows.filter((row) => !needsNoWait(row, approvedReportProductFacts(row)));
  if (!drying.length) return ONCE_DRY;
  // The method the completion will save for the pick: a granule with no watering rule is not confirmed.
  const visit = visitReentry(drying.flatMap((row) => picks.filter((pick) => pick.productId === String(row.id).toLowerCase()).map((pick) => ({
    id: row.id, application_method: inferServiceReportApplicationMethod(row, pick, serviceLine), approved_report_product_facts: approvedReportProductFacts(row),
  }))));
  return CONDITION[visit.rule] || null;
}

// "Once dry", "Once watered in and dry", "12 hours", or "12 hours and once dry". A product whose label is not
// confirmed, or not in the catalog, leaves the visit on the minutes its report counts down.
function labelTime(rows, picks, minutes, { serviceLine, inside }) {
  const hours = Math.max(...rows.map(hoursOf));
  const rest = rows.filter((row) => !hoursOf(row));
  const condition = rest.length ? conditionOf(rest, picks, serviceLine) : null;
  const missing = picks.some((pick) => !rows.some((row) => String(row.id).toLowerCase() === pick.productId));
  const moreInside = inside && rows.some((row) => MORE_THAN_DRY_INSIDE.has(row.epa_reg_number));
  if (missing || moreInside || (rest.length && !condition)) return minutes >= 60 ? `${minutes / 60} hours` : `${minutes} minutes`;
  if (!hours) return condition;
  return condition ? `${hours} hours and ${condition.toLowerCase()}` : `${hours} hours`;
}

/** { minutes, time } for the picked products (never under the line's own minutes), or null when none resolve. `inside`: the visit has an inside wait. */
async function reentryLabelSeed(picks, defaultMinutes, knex = db, { serviceLine = 'lawn', inside = false } = {}) {
  if (!picks.length) return null;
  const { productReentryFloor } = require('./complete-scheduled-service');
  const [floor, rows] = await Promise.all([
    productReentryFloor(knex, picks),
    knex('products_catalog').whereIn('id', picks.map((pick) => pick.productId)).orderBy('name'),
  ]);
  const minutes = Math.max(defaultMinutes, floor.minutes || 0);
  return rows.length ? { minutes, time: labelTime(rows, picks, minutes, { serviceLine, inside }) } : null;
}

const reentrySetByHand = (adjusted, side) => adjusted === true || adjusted?.[side] === true;

const hasWait = (advisory) => Number(advisory.exterior_reentry_min) > 0 || Number(advisory.interior_reentry_min) > 0;

/**
 * A completion's advisory, with `reentry_until_dry` added when no submitted product's label asks for more than dry, so the
 * report says "once dry" outside and inside and gives no time (reentry.js). Decided once, here: a record without the mark
 * keeps its times, and so does a side whose minutes a person set. Lawn has its own frozen rule (lawn-report-facts.js). A failed read marks nothing.
 */
async function withOnceDry(trx, { advisory, products, serviceLine }) {
  const submitted = Array.isArray(products) ? products : [];
  if (serviceLine === 'lawn' || !submitted.length || !hasWait(advisory)) return advisory;
  const picks = submitted.map((product) => ({ ...product, productId: String(product?.productId || '').toLowerCase() }));
  if (picks.some((pick) => !UUID_RE.test(pick.productId))) return advisory;
  try {
    // A savepoint, so a failed read never aborts the completion.
    const seed = await trx.transaction((sp) => reentryLabelSeed(picks, 0, sp, { serviceLine, inside: Number(advisory.interior_reentry_min) > 0 }));
    return seed?.time === ONCE_DRY ? { ...advisory, reentry_until_dry: true } : advisory;
  } catch (err) {
    logger.warn(`[reentry-label-seed] label read failed; the visit keeps its times: ${err.message}`);
    return advisory;
  }
}

module.exports = { parseReentryProducts, reentryLabelSeed, withOnceDry, reentrySetByHand };
