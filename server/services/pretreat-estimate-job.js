'use strict';

// The slab job behind a termite pre-treat visit, as it was sold on the estimate: its size, the soil product and the warranty. READ ONLY.
// Read by the certificate's prefill (admin-projects.js) and the technician's card (pretreat-card.js). The termite foam card finds its own
// estimate the same way (termite-foam-card.js), and so does the trenching card (trenching-card.js).

function preSlabInputConfig(data) {
  const inp = data.engineInputs || data.inputs || data.engineInput || {};
  const svcCfg = inp.services?.preSlabTermiticide || inp.services?.pre_slab_termiticide || inp.services?.preSlab || {};
  return { inp, svcCfg };
}

// The certificate's warranty choice for the plan sold on the estimate. "No warranty" is a person's answer, never filled in.
const PRETREAT_WARRANTY_BY_TIER = {
  basic: 'Builder 1-year, renewable yearly to year 5',
  extended: 'Renewable 5-year retreatment bond',
};

function parsedEstimateData(raw) {
  if (typeof raw !== 'string') return raw && typeof raw === 'object' ? raw : null;
  try { return JSON.parse(raw); } catch { return null; }
}

// The slab line of the estimate's current price, never one an edit left behind. An authored proposal is what the customer
// agreed to, so the priced line behind it gives only the size.
function preSlabLineOf(data, pricingAuthority) {
  const { storedPreSlabTermiticideRows, proposalIsAuthoritative } = require('./estimate-result-container');
  const rows = storedPreSlabTermiticideRows(data, { pricingAuthority });
  const line = rows.find((row) => row.productKey) || rows[0] || {};
  return proposalIsAuthoritative(data) ? { slabSqFt: line.slabSqFt, footers: line.footers } : line;
}

// The slab job as it was sold: its size, the product and the warranty. Null when the estimate has neither a slab size nor footers.
function preSlabJobFromEstimate(estimate) {
  const data = parsedEstimateData(estimate?.estimate_data);
  if (!data) return null;
  const line = preSlabLineOf(data, estimate.pricing_authority);
  const { inp, svcCfg } = preSlabInputConfig(data);
  const candidates = [line.slabSqFt, svcCfg.slabSqFt, svcCfg.foundationSqFt, inp.slabSqFt, inp.property?.slabSqFt];
  const val = candidates.map(Number).find((n) => Number.isFinite(n) && n > 0);
  // Footers only: the product and warranty as sold, and no slab size.
  const footers = line.footers || svcCfg.footers;
  if (!val && !footers) return null;
  const { SPECIALTY } = require('./pricing-engine/constants');
  return {
    squareFootage: footers ? null : Math.round(val),
    productName: SPECIALTY.preSlabTermiticide.products[line.productKey]?.catalogProductName || null,
    warrantyType: PRETREAT_WARRANTY_BY_TIER[String(line.warrantyTier || '').toLowerCase()] || null,
  };
}

async function resolveProvenVisitPropertyKey(database, scopeRow) {
  const { resolveVisitPropertyScope, customerHasOnlyPrimaryPremises } = require('./service-report/visit-property-scope');
  const { normalizedStampedStreet } = require('./estimate-property-linkage');
  const scope = await resolveVisitPropertyScope(scopeRow, database).catch(() => ({ key: null, hasEvidence: false }));
  if (scope.key) return scope.key;
  if (scope.hasEvidence) return null;
  const cust = await database('customers').where({ id: scopeRow.customer_id }).first().catch(() => null);
  const primary = cust?.address_line1
    ? normalizedStampedStreet(cust.address_line1, cust.address_line2, cust.city, cust.zip)
    : null;
  if (!primary) return null;
  const provenPrimary = await customerHasOnlyPrimaryPremises(
    database,
    scopeRow.customer_id,
    cust,
    primary,
    { unresolvedFails: true },
  ).catch(() => false);
  return provenPrimary ? primary : null;
}

/** What `jobOf` reads from the estimate behind a visit: the linked one, else the newest accepted one at the same property. Null: none. */
async function resolveEstimateJob(database, scheduled, jobOf) {
  try {
    if (!scheduled?.customer_id) return null;
    const scopeRow = await database('scheduled_services')
      .where({ id: scheduled.id })
      .first(
        'id', 'customer_id', 'property_id', 'source_estimate_id',
        'service_address_line1', 'service_address_line2', 'service_address_city', 'service_address_zip',
      )
      .catch(() => null) || scheduled;
    if (scopeRow.source_estimate_id) {
      const est = await database('estimates').where({ id: scopeRow.source_estimate_id, customer_id: scopeRow.customer_id })
        .whereNull('archived_at').first('estimate_data', 'pricing_authority').catch(() => null);
      const fromLinked = jobOf(est);
      if (fromLinked) return fromLinked;
    }
    const { sameResolvedProperty } = require('./service-report/visit-property-scope');
    const { normalizedEstimateStreet } = require('./estimate-property-linkage');
    const effectiveScope = await resolveProvenVisitPropertyKey(database, scopeRow);
    if (!effectiveScope) return null;
    const rows = await database('estimates').where({ customer_id: scopeRow.customer_id, status: 'accepted' })
      .whereNull('archived_at').orderBy('created_at', 'desc').limit(10).select('address', 'estimate_data', 'pricing_authority').catch(() => []);
    for (const row of rows || []) {
      const rowStreet = row.address ? normalizedEstimateStreet(row.address) : null;
      if (!rowStreet || !sameResolvedProperty(effectiveScope, rowStreet)) continue;
      const val = jobOf(row);
      if (val) return val;
    }
    return null;
  } catch { return null; }
}

const resolvePretreatEstimateJob = (database, scheduled) => resolveEstimateJob(database, scheduled, preSlabJobFromEstimate);

module.exports = { parsedEstimateData, resolveEstimateJob, resolvePretreatEstimateJob };
