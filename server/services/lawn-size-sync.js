/**
 * The customer's treatable lawn size, written from the ESTIMATE.
 *
 * Owner ruling 2026-10-04: the size the office confirms on the estimate
 * ("Treatable Lawn Area: Confirmed Sq Ft") is the ONE number that drives
 * price, product amounts and the report. This module is the single writer
 * that moves an accepted estimate's confirmed size into the three places the
 * rest of the portal reads:
 *
 *   customer_turf_profiles.lawn_sqft        (visit amounts, plan engine, report)
 *   customer_properties.property_sqft       (the PRIMARY property's mirror)
 *   customers.property_sqft                 (legacy mirror)
 *
 * The mirror rule is the turf-profile editor's, extracted here so the editor,
 * the acceptance hook and the backfill script share ONE implementation
 * (syncLawnSqftMirrors). Nothing in this module reprices anyone: it writes the
 * size and an audit row, nothing else (see docs/qa/property-service-areas.md, "Estimate is the lawn-size source").
 */
const { addressKey } = require('./customer-property-address-keys');

// Same ceiling the turf-profile editor (admin-customer-turf-profile.js) and
// the property-area review (property-service-areas.js areaNumber) already
// enforce. The floor is 1, not 0: the editor accepts an explicit 0 as "no
// lawn", but a zero is not a confirmed size for a customer who buys lawn
// care, so the estimate path never writes it.
const LAWN_SQFT_MIN = 1;
const LAWN_SQFT_MAX = 1000000;

// computeTurfArea() (pricing-engine/property-calculator.js) stamps these two
// bases only for a figure somebody entered: `measuredTurfSf` (the admin tool's
// Confirmed Sq Ft, the agent/draft on-file figure) and `lawnSqFt` (an explicit
// lawn area). Every other basis (estimatedTurfSf, countyPrior,
// plausibleMaxTurfCap, legacyHardscapeEstimate, lotFallback, ...) is an AI or
// lot-derived estimate that nobody confirmed.
const CONFIRMED_TURF_BASES = new Set(['measuredTurfSf', 'lawnSqFt']);

const isObject = (v) => v && typeof v === 'object' && !Array.isArray(v);

function parseData(raw) {
  if (isObject(raw)) return raw;
  if (typeof raw !== 'string') return {};
  try {
    const parsed = JSON.parse(raw);
    return isObject(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/** A sane lawn size: a whole number (or whole-number string) 1..1,000,000, else null. */
function saneLawnSqft(value) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return null;
  const n = typeof value === 'string' ? (/^\s*\d+\s*$/.test(value) ? Number(value) : NaN) : value;
  if (typeof n !== 'number' || !Number.isInteger(n)) return null;
  return n >= LAWN_SQFT_MIN && n <= LAWN_SQFT_MAX ? n : null;
}

/** Priced lines of one service, wherever the saved estimate keeps them. */
function linesOf(service, data) {
  const containers = [
    data.result?.lineItems, data.engineResult?.lineItems, data.lineItems,
    data.result?.engineResult?.lineItems, data.result?.oneTime?.items,
  ];
  const out = [];
  for (const list of containers) {
    if (!Array.isArray(list)) continue;
    for (const li of list) if (isObject(li) && li.service === service) out.push(li);
  }
  return out;
}

/** The v1-mapped selected-lawn provenance (lsf = priced area). */
function lawnMetas(data) {
  const out = [];
  for (const meta of [data.result?.results?.lawnMeta, data.result?.lawnMeta, data.results?.lawnMeta, data.lawnMeta]) {
    if (isObject(meta)) out.push(meta);
  }
  return out;
}

/**
 * Every lawn size this estimate was priced on, with the basis it was measured
 * on. A one-time lawn line carries neither: its size is on the saved property
 * the engine priced it from (owner 2026-12-21), read only when no recurring
 * lawn says its own.
 */
function pricedLawnSizes(data) {
  const own = [
    ...linesOf('lawn_care', data).map((li) => ({ field: 'lineItems[lawn_care].lawnSqFt', raw: li.lawnSqFt ?? li.turfSf, basis: li.turfBasis, estimated: li.turfEstimated })),
    ...lawnMetas(data).map((m) => ({ field: 'results.lawnMeta.lsf', raw: m.lsf, basis: m.turfBasis, estimated: m.turfEstimated })),
  ].filter((p) => p.basis);
  if (own.length || !linesOf('one_time_lawn', data).length) return own;
  return [data.engineResult?.property, data.result?.property].filter(isObject)
    .map((p) => ({ field: 'property.lawnSqFt', raw: p.lawnSqFt ?? p.turfSf, basis: p.turfBasis, estimated: p.turfEstimated }))
    .filter((p) => p.basis);
}

/**
 * The estimate's request-level figure, used only when no priced lawn line
 * carries a turf basis (older saves). Admin V2 keeps the operator's Confirmed
 * Sq Ft at engineRequest.profile.measuredTurfSf.
 */
function requestLevelCandidates(data) {
  const carriers = [
    ['engineRequest.profile', data.engineRequest?.profile],
    ['engineInputs', data.engineInputs],
    ['engineInput', data.engineInput],
    ['inputs', data.inputs],
  ];
  const out = [];
  for (const [where, carrier] of carriers) {
    if (!isObject(carrier)) continue;
    for (const key of ['measuredTurfSf', 'lawnSqFt']) {
      if (carrier[key] !== undefined && carrier[key] !== null && carrier[key] !== '') out.push({ field: `${where}.${key}`, value: carrier[key] });
    }
  }
  return out;
}

/**
 * Paths that echo the customer's OWN saved size back into the estimate (the
 * agent estimate tool and automated lead drafts bind measuredTurfSf to the
 * customer's saved size so the engine prices off it). That figure was never
 * confirmed on this estimate, so it can neither correct nor set the size.
 */
function echoesSavedSize(data) {
  if (isObject(data.propertyFacts?.treatable_lawn_sqft)) return true;
  // The estimate tool filled in the saved size and nobody edited it (client/src/lib/savedPropertyFacts.js).
  const filled = data.inputs?._savedFill;
  if (Array.isArray(filled) && filled.includes('measuredTurfSf') && !data.inputs._manualFields?.includes('measuredTurfSf')) return true;
  const draftInput = data.automation?.draftEstimateAutomation?.engineInput;
  return [data.engineInput, data.engineInputs, draftInput].some((c) => isObject(c) && Object.hasOwn(c, 'measuredTurfUnitVerified'));
}

/**
 * The size the office confirmed on an estimate, or why there is none.
 *
 * Returns { sqft, field, basis, source } when confirmed, else
 * { sqft: null, reason }. Reasons: no_lawn_size (no lawn line / figure at all),
 * unconfirmed_estimate (priced from AI or lot data), saved_size_echo,
 * no_positive_size (confirmed 0), implausible_size (out of 1..1,000,000 or not a
 * whole number), conflicting_sizes (two lawn lines disagree).
 */
function confirmedLawnSqftFromEstimate(estimateData) {
  const data = parseData(estimateData);
  const priced = pricedLawnSizes(data);

  if (priced.length) {
    const unconfirmed = priced.filter((p) => !CONFIRMED_TURF_BASES.has(String(p.basis)) || p.estimated === true);
    if (unconfirmed.length) return { sqft: null, reason: 'unconfirmed_estimate', basis: String(unconfirmed[0].basis) };
    if (echoesSavedSize(data)) return { sqft: null, reason: 'saved_size_echo' };
    const values = new Set(priced.map((p) => Number(p.raw)));
    if (values.size > 1) return { sqft: null, reason: 'conflicting_sizes' };
    const first = priced[0];
    const n = Number(first.raw);
    if (Number.isFinite(n) && n === 0) return { sqft: null, reason: 'no_positive_size', basis: String(first.basis) };
    const sqft = saneLawnSqft(first.raw);
    if (sqft === null) return { sqft: null, reason: 'implausible_size', basis: String(first.basis) };
    return { sqft, field: first.field, basis: String(first.basis), source: 'priced_line' };
  }

  // Legacy save: no priced line carries a basis, fall back to the operator's
  // typed request figure.
  const candidates = requestLevelCandidates(data);
  if (!candidates.length) return { sqft: null, reason: 'no_lawn_size' };
  if (echoesSavedSize(data)) return { sqft: null, reason: 'saved_size_echo' };
  const values = new Set(candidates.map((c) => Number(c.value)));
  if (values.size > 1) return { sqft: null, reason: 'conflicting_sizes' };
  if (Number(candidates[0].value) === 0) return { sqft: null, reason: 'no_positive_size' };
  const sqft = saneLawnSqft(candidates[0].value);
  if (sqft === null) return { sqft: null, reason: 'implausible_size' };
  return { sqft, field: candidates[0].field, basis: null, source: 'request_input' };
}

// A guess is only ever offered for a customer with no size at all. Below the
// floor an imagery/lot figure is almost always a failed read (tree canopy, a
// cut-off parcel), not a lawn: 500 sq ft is smaller than any real treatable
// yard Waves services. Above the ceiling the estimate tool itself marks the
// figure for custom-quote review (20,000 sq ft), so a person decides.
const GUESS_FLOOR_SQFT = 500;
const GUESS_CEILING_SQFT = 20000;

/**
 * The AI / satellite / lot-derived lawn size the estimate was PRICED on, when
 * nobody confirmed a size. Used when `allowUnconfirmedWhenEmpty` is passed
 * (estimate acceptance since owner 2026-12-03 and the backfill's
 * --use-unconfirmed-when-empty opt-in), strictly for a customer with no size
 * in any of the three stored places; never overwrites an existing size.
 *
 * Returns { sqft, basis, field, flag } where `flag` is 'under_500' or
 * 'over_20000' when a person must look (the figure is shown but not written),
 * else { sqft: null, reason }.
 */
function unconfirmedLawnGuessFromEstimate(estimateData) {
  const data = parseData(estimateData);
  const priced = pricedLawnSizes(data);
  if (!priced.length) return { sqft: null, reason: 'no_priced_basis' };
  if (priced.some((p) => CONFIRMED_TURF_BASES.has(String(p.basis)) && p.estimated !== true)) return { sqft: null, reason: 'has_confirmed_size' };
  if (echoesSavedSize(data)) return { sqft: null, reason: 'saved_size_echo' };
  const values = new Set(priced.map((p) => Math.round(Number(p.raw))));
  if (values.size > 1) return { sqft: null, reason: 'conflicting_sizes' };
  const sqft = [...values][0];
  if (!Number.isFinite(sqft) || sqft < 1 || sqft > LAWN_SQFT_MAX) return { sqft: null, reason: 'no_positive_size' };
  const flag = sqft < GUESS_FLOOR_SQFT ? 'under_500' : (sqft > GUESS_CEILING_SQFT ? 'over_20000' : null);
  return { sqft, basis: String(priced[0].basis), field: priced[0].field, flag };
}

/**
 * Does this estimate quote the customer's PRIMARY property? Reuses the
 * estimate-to-property rules the rest of the portal uses: a linked
 * estimates.property_id must BE the primary property; an unlinked estimate
 * (acceptance links property_id only AFTER commit, and a new customer may not
 * have a primary customer_properties row yet) must quote the customer's own
 * address (estimateQuotesCustomerAddress), which is the primary property by
 * definition (customers.address_* mirrors the primary). An estimate with
 * neither a property nor a parseable street is `unmatched` (no evidence,
 * nothing is written).
 *
 * Returns { match: true } or { match: false, reason: 'other_property' |
 * 'unmatched', targetPropertyId }.
 */
function estimateTargetsPrimary(estimate, customer, primary, { properties = [] } = {}) {
  const linkage = require('./estimate-property-linkage');
  if (!customer) return { match: false, reason: 'unmatched', targetPropertyId: null };
  if (estimate?.property_id) {
    if (!primary) return { match: false, reason: 'unmatched', targetPropertyId: String(estimate.property_id) };
    if (String(estimate.property_id) === String(primary.id)) return { match: true };
    const target = properties.find((p) => String(p.id) === String(estimate.property_id));
    return { match: false, reason: 'other_property', targetPropertyId: target ? target.id : String(estimate.property_id) };
  }
  const parts = linkage.parseEstimateAddress(estimate?.address);
  if (!parts || !String(parts.address_line1 || '').trim()) return { match: false, reason: 'unmatched', targetPropertyId: null };
  if (linkage.estimateQuotesCustomerAddress(estimate.address, customer)) return { match: true };
  return { match: false, reason: 'other_property', targetPropertyId: null };
}

/** estimateTargetsPrimary on the customer and primary property as they stand now. */
async function readEstimateTarget(trx, customerId, estimate) {
  const customer = await trx('customers').where({ id: customerId }).first();
  const primary = await trx('customer_properties').where({ customer_id: customerId, is_primary: true, active: true }).first();
  return estimateTargetsPrimary(estimate, customer, primary);
}

/**
 * Move the lawn mirrors (primary property_sqft + customers.property_sqft) to
 * `lawnSqft` and withdraw any tech lawn review stamp that sat on the old
 * number. EXTRACTED from the turf-profile editor
 * (admin-customer-turf-profile.js): only the primary property at the
 * customer's own address carries the mirrors, and nothing happens before the
 * service-areas migration. Call inside the customer fence (withTurfProfileFence).
 *
 * `customerOnlyWithoutPrimary` is for the estimate path alone: a customer with
 * NO primary property row yet (a new customer; the row is created lazily and
 * copies customers.property_sqft when it is) gets customers.property_sqft
 * moved so the lazily created primary does not inherit a stale size. The
 * editor does not pass it and keeps its original behavior.
 * Returns { synced, primaryPropertyId }.
 */
async function syncLawnSqftMirrors(trx, customerId, lawnSqft, { customer = null, primary = null, customerOnlyWithoutPrimary = false } = {}) {
  if (!(await require('./property-service-areas').hasAreaMeasurementsColumn(trx))) return { synced: false, primaryPropertyId: null };
  const cust = customer || await trx('customers').where({ id: customerId }).first();
  const prim = primary || await trx('customer_properties').where({ customer_id: customerId, is_primary: true, active: true }).first();
  if (!prim && cust && customerOnlyWithoutPrimary) {
    await trx('customers').where({ id: customerId }).update({ property_sqft: lawnSqft, updated_at: trx.fn.now() });
    return { synced: true, primaryPropertyId: null };
  }
  if (!(prim && cust && addressKey(cust) === addressKey(prim))) return { synced: false, primaryPropertyId: null };
  await trx('customer_properties').where({ id: prim.id }).update({
    service_area_measurements: trx.raw("service_area_measurements #- '{areas,lawn}'"),
    property_sqft: lawnSqft, updated_at: trx.fn.now(),
  });
  await trx('customers').where({ id: customerId }).update({ property_sqft: lawnSqft, updated_at: trx.fn.now() });
  return { synced: true, primaryPropertyId: prim.id };
}

/**
 * Write one lawn size to turf profile + mirrors. MUST run inside
 * withTurfProfileFence. Idempotent: writes nothing and returns changed:false
 * when all three places already hold the size. Returns the before/after values
 * for the audit row.
 */
async function writeLawnSqft(trx, customerId, sqft, { onlyIfEmpty = false } = {}) {
  const customer = await trx('customers').where({ id: customerId }).first();
  const turf = await trx('customer_turf_profiles').where({ customer_id: customerId }).first('lawn_sqft');
  const primary = await trx('customer_properties').where({ customer_id: customerId, is_primary: true, active: true }).first();
  const mirrorTarget = primary && customer && addressKey(customer) === addressKey(primary) ? primary : null;
  // No primary row at all: the customer row is the only mirror (see syncLawnSqftMirrors).
  const customerOnly = !primary && !!customer;
  const before = {
    turf_lawn_sqft: turf?.lawn_sqft ?? null,
    primary_property_id: primary?.id ?? null,
    primary_property_sqft: mirrorTarget ? (mirrorTarget.property_sqft ?? null) : null,
    customer_property_sqft: customer?.property_sqft ?? null,
  };
  // A guess never replaces a size: refused if ANY place already holds one
  // (checked here on the locked reads, whatever the caller classified).
  if (onlyIfEmpty && [turf?.lawn_sqft, primary?.property_sqft, customer?.property_sqft].some((v) => Number(v) > 0)) {
    return { changed: false, refused: 'has_size', before, after: before, mirrorsSynced: false };
  }
  // A confirmed size for the customer's current primary (estimateTargetsPrimary / the owner's set-size) is evidence
  // about the CURRENT lawn whatever the stored number, so it re-establishes the lawn AREA for the weekly plan after a
  // move even when it equals the former home's figure (codex #6498 r1 P2, r2 P2). Its own ledger entry; an idempotent
  // union, so the unchanged path may stamp too.
  if (Number(sqft) > 0) {
    const { confirmIrrigationFields, LAWN_SQFT_CONFIRMED_FIELD } = require('./irrigation-schedule-confirmation');
    await confirmIrrigationFields(trx, customerId, [LAWN_SQFT_CONFIRMED_FIELD]);
  }
  const turfChanged = before.turf_lawn_sqft !== sqft;
  const mirrorDiffers = (!!mirrorTarget && (before.primary_property_sqft !== sqft || before.customer_property_sqft !== sqft))
    || (customerOnly && before.customer_property_sqft !== sqft);
  if (!turfChanged && !mirrorDiffers) return { changed: false, before, after: before, mirrorsSynced: !!mirrorTarget };
  if (turfChanged) {
    await trx('customer_turf_profiles').insert({ customer_id: customerId, lawn_sqft: sqft })
      .onConflict('customer_id').merge({ lawn_sqft: sqft, updated_at: trx.fn.now() });
  }
  const mirrors = await syncLawnSqftMirrors(trx, customerId, sqft, { customer, primary: mirrorTarget || primary, customerOnlyWithoutPrimary: true });
  return {
    changed: true,
    before,
    after: {
      ...before,
      turf_lawn_sqft: sqft,
      primary_property_sqft: mirrors.synced ? sqft : before.primary_property_sqft,
      customer_property_sqft: mirrors.synced ? sqft : before.customer_property_sqft,
    },
    mirrorsSynced: mirrors.synced,
  };
}

/**
 * Apply an accepted estimate's confirmed lawn size to the customer. Used by
 * estimate acceptance and by the backfill script. The estimate WINS over an
 * existing value. Runs inside the same customer fence as the grass-type write
 * (a savepoint when `database` is already the acceptance transaction), and the
 * audit row is written inside it, so the size and its audit row commit or roll
 * back together. Throws on a database error: the acceptance caller catches and
 * logs (fail-soft); the backfill reports the error for that customer.
 *
 * Returns { status: 'written' | 'unchanged' | 'skipped', reason?, sqft?, before?, after?, ... }.
 */
async function applyEstimateLawnSqft(database, { customerId, estimate, estimateData, trigger = 'acceptance', actorId = null, revalidate = null, allowUnconfirmedWhenEmpty = false }) {
  let confirmed = confirmedLawnSqftFromEstimate(estimateData ?? estimate?.estimate_data);
  // Empty-only AI/lot fallback (estimate acceptance since owner 2026-12-03 and
  // backfill --use-unconfirmed-when-empty): fills a blank profile within
  // 500..20,000 sq ft and never overwrites an existing size.
  let guessed = false;
  if (confirmed.sqft === null && allowUnconfirmedWhenEmpty && confirmed.reason === 'unconfirmed_estimate') {
    const guess = unconfirmedLawnGuessFromEstimate(estimateData ?? estimate?.estimate_data);
    if (guess.sqft === null) return { status: 'skipped', reason: guess.reason, basis: confirmed.basis || null };
    if (guess.flag) return { status: 'skipped', reason: `guess_${guess.flag}`, sqft: guess.sqft, basis: guess.basis };
    confirmed = { sqft: guess.sqft, field: guess.field, basis: guess.basis, source: 'unconfirmed_estimate' };
    guessed = true;
  }
  if (confirmed.sqft === null) return { status: 'skipped', reason: confirmed.reason, basis: confirmed.basis || null };
  const { withTurfProfileFence } = require('./customer-pricing-ai');
  return withTurfProfileFence(database, customerId, async (trx) => {
    // A caller that chose this estimate from reads made BEFORE the fence
    // (the backfill) re-checks its choice here, with fresh reads on the locked
    // customer: a concurrent acceptance that committed first must not be
    // overwritten by an older selection. Returns a reason string to abort.
    if (revalidate) {
      const stale = await revalidate(trx);
      if (stale) return { status: 'skipped', reason: 'changed_since_read', detail: stale, sqft: confirmed.sqft };
    }
    const targets = await readEstimateTarget(trx, customerId, estimate);
    if (!targets.match) {
      // Say what the right target would be, but do not build multi-property
      // support: the other property's own property_sqft is where this size
      // belongs, and nothing writes it here.
      let targetPropertySqft = null;
      if (targets.targetPropertyId) {
        const target = await trx('customer_properties').where({ id: targets.targetPropertyId, customer_id: customerId }).first('property_sqft');
        targetPropertySqft = target?.property_sqft ?? null;
      }
      return { status: 'skipped', reason: targets.reason, sqft: confirmed.sqft, targetPropertyId: targets.targetPropertyId, targetPropertySqft };
    }
    const written = await writeLawnSqft(trx, customerId, confirmed.sqft, { onlyIfEmpty: guessed });
    if (written.refused) return { status: 'skipped', reason: written.refused, sqft: confirmed.sqft, before: written.before, after: written.after };
    if (!written.changed) return { status: 'unchanged', sqft: confirmed.sqft, ...written };
    await require('./audit-log').auditLawnSqftFromEstimate({
      customer_id: customerId, estimate_id: estimate?.id ?? null, sqft: confirmed.sqft,
      before: written.before, after: written.after, trigger,
      field: confirmed.field, basis: confirmed.basis, source: confirmed.source, actor_id: actorId, trx,
    });
    return { status: 'written', sqft: confirmed.sqft, ...written };
  });
}

/**
 * An owner-stated size (backfill --set-size): fills an EMPTY size only, never
 * overwrites one (that is the turf-profile editor's job). Same fence, same
 * writer and the same 500..20,000 bounds as the guess; the audit row has
 * trigger `owner_set`, the owner's reason text and no estimate id. `revalidate`
 * has the same contract as in applyEstimateLawnSqft.
 */
async function applyOwnerSetLawnSqft(database, { customerId, sqft, reason, revalidate = null }) {
  if (!Number.isInteger(sqft) || sqft < GUESS_FLOOR_SQFT || sqft > GUESS_CEILING_SQFT) return { status: 'skipped', reason: 'out_of_bounds', sqft };
  if (!String(reason || '').trim()) return { status: 'skipped', reason: 'reason_required', sqft };
  const { withTurfProfileFence } = require('./customer-pricing-ai');
  return withTurfProfileFence(database, customerId, async (trx) => {
    if (revalidate) {
      const stale = await revalidate(trx);
      if (stale) return { status: 'skipped', reason: 'changed_since_read', detail: stale, sqft };
    }
    const written = await writeLawnSqft(trx, customerId, sqft, { onlyIfEmpty: true });
    if (written.refused) return { status: 'skipped', reason: written.refused, sqft, before: written.before, after: written.after };
    if (!written.changed) return { status: 'unchanged', sqft, ...written };
    await require('./audit-log').auditLawnSqftFromEstimate({
      customer_id: customerId, estimate_id: null, sqft, before: written.before, after: written.after,
      trigger: 'owner_set', source: 'owner_set', reason: String(reason).trim().slice(0, 300), trx,
    });
    return { status: 'written', sqft, ...written };
  });
}

module.exports = {
  LAWN_SQFT_MIN, LAWN_SQFT_MAX, CONFIRMED_TURF_BASES, GUESS_FLOOR_SQFT, GUESS_CEILING_SQFT,
  parseEstimateData: parseData, saneLawnSqft, confirmedLawnSqftFromEstimate, unconfirmedLawnGuessFromEstimate, estimateTargetsPrimary, readEstimateTarget,
  syncLawnSqftMirrors, writeLawnSqft, applyEstimateLawnSqft, applyOwnerSetLawnSqft,
};
