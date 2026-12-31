/**
 * Whether each finished lawn visit followed its protocol, worked out from what the closeout saved (lawn_protocol_product_actuals):
 * the rate the visit's plan called for against the amount used over the area it went on. Read-only, office only. It judges what the
 * technician wrote down, never a label limit, and feeds no score or pay.
 *
 * A visit did not follow the protocol when a product was off its rate by more than TOLERANCE, was not in the protocol, or was
 * planned and left out. An approved swap is fine. A visit with no protocol, or with a product that cannot be compared and no problem
 * found, is not checked: it counts neither way.
 */
const db = require('../models/db');
const { chartWindow, inBucket } = require('./chart-window');
const { eligibleVisits } = require('./tech-protocol-audit');
const { baseQuantityUnit, convertInventoryQuantity } = require('./inventory-units');

const TOLERANCE = 0.15; // owner 2026-12-28; the same as the SiteOne check
const unitOf = (unit) => baseQuantityUnit(String(unit || '').replace(/\/1000sf$/i, ''));
const positive = (value) => (Number(value) > 0 ? Number(value) : null);

// The square feet a product went on: its own, or the whole lawn for a broadcast one with none written down.
function areaOf({ metadata: { areaValue, areaUnit, applicationMethod, areaUnknown }, treated_sqft: lawn }) {
  if (positive(areaValue)) return areaUnit === 'sqft' ? Number(areaValue) : null;
  return !areaUnknown && /broadcast/.test(applicationMethod || '') ? positive(lawn) : null;
}

// The rate used, in `unit` for each 1,000 sq ft: the amount over its area, or the rate written down when either is missing.
function usedRate(row, unit) {
  const area = areaOf(row);
  if (positive(row.actual_amount) && area) return convertInventoryQuantity(row.actual_amount / (area / 1000), unitOf(row.actual_amount_unit), unit);
  return convertInventoryQuantity(row.actual_rate_per_1000, unitOf(row.actual_rate_unit), unit);
}

const isOff = (used, planned) => Math.abs(used - planned) > planned * TOLERANCE + 1e-6;

// The plan can lower a rate for the day. Visits from before its rate was saved have only the protocol's, so on those less than the
// protocol says is a problem only when the rate written down was not lower too.
function plannedRate(row) {
  const { rate, unit } = row.metadata.planRate || {};
  if (positive(rate)) return { rate: Number(rate), unit: unitOf(unit) };
  if (!positive(row.planned_rate_per_1000)) return null;
  const protocol = { rate: Number(row.planned_rate_per_1000), unit: unitOf(row.planned_rate_unit) };
  const written = convertInventoryQuantity(row.actual_rate_per_1000, unitOf(row.actual_rate_unit), protocol.unit);
  return written && written < protocol.rate ? { ...protocol, rate: written } : protocol;
}

/** One product of a visit: `{ problem }`, `{ fine: true }`, or `{}` when it cannot be compared. Pure. */
function checkProduct(row) {
  const name = row.product_name;
  if (row.status === 'skipped') return { problem: { kind: 'left_out', name, reason: row.metadata.reasonSupplied ? row.skip_reason : null } };
  if (row.status === 'substituted_applied') return { fine: true };
  // Surfactant goes in the tank by its share of the water, so it has no rate for the area, and most protocols do not list it.
  const surfactant = /surfactant/i.test(name);
  if (row.status === 'off_protocol_applied') return surfactant ? { fine: true } : { problem: { kind: 'not_in_protocol', name } };
  const planned = plannedRate(row);
  const used = planned && usedRate(row, planned.unit);
  if (!used) return surfactant ? { fine: true } : {};
  if (isOff(used, planned.rate)) return { problem: { kind: 'rate', name, used, planned: planned.rate, unit: planned.unit } };
  // Worked-out square feet always come to the planned rate, and with none known there is only the rate copied from it: no proof.
  return row.metadata.areaEstimated || row.metadata.areaUnknown ? {} : { fine: true };
}

async function readVisits({ start: from }, { end: to }) {
  const visits = (await eligibleVisits({ from, to })).filter(({ line }) => line === 'lawn');
  const records = visits.map(({ record_id: id }) => id);
  const [products, technicians, customers] = await Promise.all([
    db('lawn_protocol_product_actuals as a').join('lawn_protocol_service_completions as c', 'c.id', 'a.lawn_protocol_service_completion_id')
      .whereIn('c.service_record_id', records).whereNotNull('c.protocol_key').orderBy('a.product_name').select('a.*', 'c.service_record_id', 'c.treated_sqft'),
    db('technicians').whereIn('id', visits.map((visit) => visit.technician_id)).select('id', 'name'),
    db('customers').whereIn('id', visits.map((visit) => visit.customer_id)).select('id', 'first_name', 'last_name'),
  ]);
  const names = new Map([...technicians.map(({ id, name }) => [id, name]), ...customers.map((c) => [c.id, [c.first_name, c.last_name].filter(Boolean).join(' ')])]);
  return visits.map((visit) => {
    const found = products.filter((row) => row.service_record_id === visit.record_id).map(checkProduct);
    const problems = found.map(({ problem }) => problem).filter(Boolean);
    return {
      id: visit.scheduled_service_id, day: visit.service_date, customer: names.get(visit.customer_id) || null,
      techId: visit.technician_id, tech: names.get(visit.technician_id) || 'Technician',
      checked: problems.length > 0 || (found.length > 0 && found.every(({ fine }) => fine)), problems,
    };
  });
}

const counts = (visits) => ({ checked: visits.length, followed: visits.filter(({ problems }) => !problems.length).length });

async function lawnProtocolCheck(period, now = new Date()) {
  const { unit, unfinished, buckets } = chartWindow(period, now);
  const visits = await readVisits(buckets[0], buckets.at(-1));
  const techs = [...new Map(visits.map(({ techId, tech }) => [techId, tech]))].sort(([, a], [, b]) => a.localeCompare(b));
  return {
    period, unit, unfinished, buckets,
    techs: techs.map(([id, name]) => {
      const own = visits.filter(({ techId }) => techId === id);
      const checked = own.filter((visit) => visit.checked);
      return { id, name, notChecked: own.length - checked.length, buckets: buckets.map((bucket) => ({ ...bucket, ...counts(inBucket(checked, bucket)) })) };
    }),
    visits: visits.filter(({ problems }) => problems.length).sort((a, b) => b.day.localeCompare(a.day))
      .map(({ checked, techId, ...visit }) => visit),
  };
}

module.exports = { checkProduct, lawnProtocolCheck };
