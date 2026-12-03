/**
 * The effects of a manual "Mark accepted" (estimate-manual-acceptance.js).
 *
 * One list, produced by the same code that does the accept. The accept's
 * steps record what they write into an effect log; a dry run
 * (markEstimateManuallyAccepted({ dryRun: true })) runs every step inside the
 * accept's own transaction, returns the log and rolls the transaction back.
 * The Intelligence Bar card (intelligence-bar/estimate-accept-tools.js) is
 * rendered from that list, and the approved list is pinned: the real run
 * builds its own list under the same locks and refuses as preview_changed
 * when the two differ (effectsFingerprint).
 *
 * What commits is never decided twice. planPostCommit() is the ONE pure
 * function that decides the work after the commit (group follow-up transfer,
 * property link, lead won, membership email, welcome text, termite agreement,
 * Florida consumer notice, admin bells); the dry run lists its steps and the real run executes them
 * (runPostCommit).
 *
 * Effects carry no clocks and no generated ids, so two runs over the same
 * state give the same list.
 */
const crypto = require('crypto');
const logger = require('./logger');

// Thrown at the end of a dry run to roll the accept's transaction back. It
// carries the accept's result so the caller can return the effect list.
class DryRunRollback extends Error {
  constructor(result) {
    super('dry run: accept rolled back');
    this.name = 'DryRunRollback';
    this.result = result;
  }
}

function createEffectLog(enabled) {
  const list = [];
  return {
    enabled: enabled === true,
    add(effect) { if (enabled === true && effect) list.push(effect); },
    list: () => list.slice(),
  };
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value instanceof Date) return value.toISOString();
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) out[key] = canonical(value[key]);
    }
    return out;
  }
  return value;
}

function effectsFingerprint(effects) {
  return crypto.createHash('sha256').update(JSON.stringify(canonical(effects || []))).digest('hex');
}

const round2 = (n) => Math.round(Number(n || 0) * 100) / 100;
// Money compares in integer cents: a one-cent gap is a real mismatch.
const cents = (v) => Math.round(Number(v || 0) * 100);
const money = (n) => `$${round2(n).toFixed(2)}`;
const orNull = (v) => (v == null ? null : v);

// ── State snapshots: what the conversion changes, read inside the accept ──

const CUSTOMER_EFFECT_FIELDS = ['monthly_rate', 'billing_mode', 'waveguard_tier', 'pipeline_stage', 'property_type', 'per_application_fee'];

// The customer rows the conversion writes, read through the accept's
// transaction. The lawn size lives in THREE places (the turf profile, the
// primary property, the customer row; lawn-size-sync.writeLawnSqft compares
// all three), so all three are read.
async function snapshotAcceptState(trx, customerId) {
  const PlanRateLedger = require('./plan-rate-ledger');
  const customer = await trx('customers').where({ id: customerId }).first();
  const turf = await trx('customer_turf_profiles').where({ customer_id: customerId }).first('grass_type', 'lawn_sqft');
  const primary = await trx('customer_properties').where({ customer_id: customerId, is_primary: true, active: true }).first('id', 'property_sqft');
  const components = await PlanRateLedger.loadComponents(trx, customerId);
  // Copies: the "before" state must not move when the conversion writes.
  const copy = (row) => (row ? { ...row } : null);
  return { customer: copy(customer), turf: copy(turf), primary: copy(primary), components: (components || []).map((c) => ({ ...c })) };
}

function customerFields(customer) {
  const out = {};
  for (const key of CUSTOMER_EFFECT_FIELDS) out[key] = customer && customer[key] != null ? String(customer[key]) : null;
  return out;
}

function lawnFields(state) {
  return {
    grass_type: orNull(state.turf?.grass_type),
    turf_lawn_sqft: orNull(state.turf?.lawn_sqft),
    primary_property_sqft: orNull(state.primary?.property_sqft),
    customer_property_sqft: orNull(state.customer?.property_sqft),
  };
}

// The bill by service, as the ledger sees it. When the lines do not add up to
// the stored monthly rate (the ledger gate is off and the table is advisory),
// the stored rate is the bill and it shows as one line.
function billOf(state) {
  const PlanRateLedger = require('./plan-rate-ledger');
  const scalar = round2(state.customer?.monthly_rate);
  let lines = PlanRateLedger.billLines(state.components, scalar);
  const sum = [...lines.values()].reduce((s, v) => round2(s + v), 0);
  if (round2(sum) !== scalar) lines = new Map(scalar > 0 ? [[PlanRateLedger.UNATTRIBUTED, scalar]] : []);
  const out = {};
  for (const family of [...lines.keys()].sort()) out[family] = lines.get(family);
  return { scalar, lines: out };
}

// The conversion's writes as effects: the customer's billing fields, the bill
// by service, the lawn profile (all three places).
function stateDiffEffects(before, after) {
  const billBefore = billOf(before);
  const billAfter = billOf(after);
  return [
    { kind: 'customer', before: customerFields(before.customer), after: customerFields(after.customer) },
    { kind: 'plan_rate_ledger', before: billBefore.lines, after: billAfter.lines, total_before: billBefore.scalar, total_after: billAfter.scalar },
    { kind: 'lawn_profile', before: lawnFields(before), after: lawnFields(after) },
  ];
}

function conversionEffect(conversion) {
  return {
    kind: 'conversion',
    recurring: conversion?.serviceMode === 'recurring',
    service_count: orNull(conversion?.serviceCount),
    billing_lane: orNull(conversion?.membershipEmail?.billingLane),
    per_application_amount: conversion?.membershipEmail?.perApplicationAmount == null ? null : round2(conversion.membershipEmail.perApplicationAmount),
    manual_recurring_scheduling: conversion?.requiresManualRecurringScheduling === true,
  };
}

// ── The sold one-time lines ──

// What the customer pays for the line: the operator-approved net
// (manualFinalOneTime) when the line carries one, else the amount AFTER the
// estimate's discount (the field the engine totals from), else the list price.
// The first field that holds a number decides, so a line discounted to $0
// reads $0 and is not listed at its list price.
// An explicit $0 (manualFinalOneTime: 0, priceAfterDiscount: 0) is comped
// work the customer was promised: it is listed at $0 with its own
// consequence, so staff still schedule it. A NEGATIVE amount is one of the
// engine's adjustment rows (a bundle discount the mapper keeps among the
// items): it is listed as a discount to take off when invoicing, never as
// work to schedule. A line with no amount at all is not listed.
const ONE_TIME_AMOUNT_FIELDS = ['manualFinalOneTime', 'priceAfterDiscount', 'amountAfterDiscount', 'totalAfterDiscount', 'price', 'amount', 'total'];
function lineAmount(item) {
  for (const key of ONE_TIME_AMOUNT_FIELDS) {
    if (item?.[key] == null || item[key] === '') continue;
    const n = Number(item[key]);
    if (Number.isFinite(n)) return round2(n);
  }
  return null;
}
// A listed line is either priced work (the extractor keeps only positive
// amounts) or the pooled discount; a $0 row refuses before it is listed.
function lineConsequence(amount) {
  return amount < 0 ? 'subtract_when_invoicing' : 'schedule_and_invoice_by_hand';
}

function parseData(value) {
  if (!value) return {};
  if (typeof value === 'string') {
    try { return JSON.parse(value) || {}; } catch { return {}; }
  }
  return typeof value === 'object' ? value : {};
}

// Each priced one-time line the estimate sells. A manual accept books and
// invoices none of them (skipAutoSchedule + skipSetupInvoice), so each one
// says the work is scheduled and billed by hand.
//
// The lines come from deriveCorrectiveWork (estimate-proposal-generate), the
// ONE extractor the proposal draft uses for the same question: it walks every
// persisted container (oneTime.items, specItems, nested results, the separate
// engineResult container and its raw lineItems), collapses a row mirrored
// across containers while keeping a legitimate repeat inside one container,
// and merges a mapped item with its raw twin. Never a narrower parallel walk.
// It is called with no stored total, so it only extracts; the reconciliation
// against the aggregate (membership fee, pooled discount, the unitemized
// refusal) is done here, where those lines are listed.
//
// Whatever the extractor cannot represent (a review-gated row, an accepted
// $0 row, mirrored rows whose amounts disagree, more than 24 rows) refuses:
// the card would otherwise name less work than the customer bought. The page
// accept is not carded and stays open for those estimates.
//
// The WaveGuard membership fee is the one component the engine counts in
// oneTime.total but keeps OUT of oneTime.items (v1-legacy-mapper), so it is
// listed as its own line from the fee field; a line sum that still falls
// short of the aggregate is refused by unitemizedOneTimeRefusal below.
//
// The one-time containers the mapper and the engine persist, in the order
// the proposal generator reads them. Both the aggregate total and the
// membership fee are read from this ONE list, so a shape one resolver sees
// is never invisible to the other.
function oneTimeContainers(data) {
  const candidates = [
    data, data?.result, data?.results, data?.result?.results, data?.result?.result,
    data?.engineResult, data?.engineResult?.results, data?.engineResult?.result,
  ];
  const seen = new Set();
  return candidates.filter((c) => {
    if (!c || typeof c !== 'object' || seen.has(c)) return false;
    seen.add(c);
    return true;
  });
}
// The WaveGuard setup fee is owed only when the accept itself would invoice
// it: the converter's own eligibility (a solo pest or solo mosquito mix with
// no standalone supplement) and every waiver it honors (the frozen quote,
// an existing member, the operator waiver), on the standard term only. A
// legacy or edited estimate can keep a positive cached oneTime.membershipFee
// or an explicit setup row past a waiver or a bundle; every other estimate
// path discards those, and so does the card (codex #6113 r33).
function setupFeeApplies(data, billingTerm) {
  if (billingTerm === 'prepay_annual') return false;
  const Converter = require('./estimate-converter');
  return Converter.shouldIncludeWaveGuardSetupFeeForRecurring({ recurringServices: Converter.recurringServicesFromEstimateData(data), estimateData: data });
}
// An explicit setup row among the one-time lines (the converter's
// isIgnorableSetupOneTimeItem shape): never work, only the fee line.
function isSetupFeeRow(line = {}) {
  const service = String(line.service || '').toLowerCase();
  const text = String(line.name || line.label || '').toLowerCase();
  return service === 'waveguard_setup' || text.includes('waveguard setup') || text.includes('membership');
}
// Every positive cached fee the containers carry, distinct and ascending:
// two that disagree are two persisted accepted amounts, and the card refuses
// rather than invoice the first (codex #6113 r38).
function cachedMembershipFees(data) {
  const fees = oneTimeContainers(data).map((c) => Number(c.oneTime?.membershipFee)).filter((n) => Number.isFinite(n) && n > 0).map(round2);
  return [...new Set(fees.map(cents))].sort((a, b) => a - b).map((c) => c / 100);
}
const cachedMembershipFee = (data) => cachedMembershipFees(data)[0] ?? null;
// One fee line at most, only while the fee applies. An explicit setup row
// is the sold amount (its own net, as the estimate page's normalizer treats
// it); the cached aggregate fee is read only when no such row exists
// (codex #6113 r35).
function membershipFeeLine(data, { applies, explicitFee, explicitTaxable, taxabilityMap }) {
  if (!applies) return null;
  // Taxability rides on the fee line like any other (codex #6113 r53): the
  // explicit flag the setup rows agree on, else the canonical default.
  const { commercialTaxableDefault } = require('./estimate-proposal-generate');
  const tax = commercialTaxableDefault('waveguard_setup', explicitTaxable, { taxabilityMap, oneTime: true }) === true ? { taxable: true } : {};
  // An explicit row at $0 is a WAIVED fee: no fee line, and the cached
  // aggregate fee is not read past it (codex #6113 r45).
  const amount = explicitFee !== undefined ? (explicitFee > 0 ? explicitFee : null) : cachedMembershipFee(data);
  if (amount != null) return { kind: 'one_time_line', name: 'WaveGuard membership fee', amount: round2(amount), consequence: 'invoice_by_hand', ...tax };
  // The frozen quote fee is charged beside the one-time total, never
  // inside it, so the total's reconciliation (pooled discount, unitemized
  // refusal) leaves it out.
  const frozen = explicitFee === undefined ? frozenMembershipFeeQuote(data) : null;
  return frozen == null ? null : { kind: 'one_time_line', name: 'WaveGuard membership fee', amount: frozen, consequence: 'invoice_by_hand', outside_total: true, ...tax };
}
// The website quote freezes the disclosed membership fee as
// setupFeeQuote.amount with no row and no cached fee (the converter's
// frozenSetupFeeAmount charges exactly it), so the card lists it when the
// fee applies; a zero quote is the waiver setupFeeApplies already honors
// (codex #6113 r49). The rodent kind is a different setup, never this fee.
function frozenMembershipFeeQuote(data) {
  const quote = data?.setupFeeQuote;
  if (!quote || typeof quote !== 'object' || quote.kind === 'rodent_bait_setup') return null;
  const n = Number(quote.amount);
  return Number.isFinite(n) && n > 0 ? round2(n) : null;
}
// Every explicit setup row the containers carry (mapped items and raw line
// items alike), as its distinct sold amounts ascending; the row is never
// work, so it is read here and kept out of the extractor (codex #6113 r45).
function explicitSetupFees(data) {
  // The extractor's own container readers: every mapped shape it reads
  // (oneTime.items / specItems, nested results, result.specItems,
  // one_time.items, oneTimeItems) and every raw lineItems list, so a setup
  // row it skips as non-work is never one this misses (codex #6113 r46).
  const { mappedSubContainers, rawRowContainers } = require('./estimate-proposal-generate');
  const containers = rawRowContainers(data);
  const docs = [data, ...containers.filter((c) => c !== data).map((c) => ({ result: c }))];
  const rows = [...docs.flatMap(mappedSubContainers).flat(), ...containers.flatMap((c) => (Array.isArray(c.lineItems) ? c.lineItems : []))].filter(isSetupFeeRow);
  const flags = [...new Set(rows.map((r) => r.taxable).filter((v) => typeof v === 'boolean'))];
  return { amounts: reconciledSetupFees(rows), explicitTaxable: flags.length === 1 ? flags[0] : undefined, taxConflict: flags.length > 1 };
}
// Mirrored setup rows reconcile the way other one-time work does (codex
// #6113 r47): an operator-accepted net (manualFinalOneTime) outranks every
// other copy; else a copy carrying a sold-net alias outranks a gross-only
// mirror with the SAME gross (the mapped shape keeps the net, the raw shape
// the gross); a gross-only copy with a different gross is its own fee. The
// distinct amounts ascending; more than one is a conflict.
const SETUP_NET_ALIASES = ['oneTimePrice', 'onetime_price', 'oneTime', 'priceAfterDiscount', 'amountAfterDiscount', 'totalAfterDiscount'];
const finiteField = (row, keys) => keys.map((k) => (row[k] == null || row[k] === '' ? NaN : Number(row[k]))).find((n) => Number.isFinite(n));
function reconciledSetupFees(rows) {
  const shaped = rows.map((r) => ({ manual: finiteField(r, ['manualFinalOneTime']), net: finiteField(r, SETUP_NET_ALIASES), gross: finiteField(r, ['price', 'amount', 'total']) }));
  const distinct = (list) => [...new Set(list.filter((n) => n !== undefined).map(cents))].sort((a, b) => a - b).map((c) => c / 100);
  const manual = shaped.filter((r) => r.manual !== undefined);
  if (manual.length) return distinct(manual.map((r) => r.manual));
  const net = shaped.filter((r) => r.net !== undefined);
  if (!net.length) return distinct(shaped.map((r) => r.gross));
  const netGrosses = new Set(net.filter((r) => r.gross !== undefined).map((r) => cents(r.gross)));
  const strayGross = shaped.filter((r) => r.net === undefined && r.gross !== undefined && !netGrosses.has(cents(r.gross))).map((r) => r.gross);
  return distinct([...net.map((r) => r.net), ...strayGross]);
}

function unrepresentableRefusal(warning) {
  const why = String(warning || '').replace(/^One-time work was not generated: /, '').replace(/\s*Author the corrective work manually.*$/i, '').trim();
  return { message: `The bar cannot list this estimate's one-time work: ${why}. Accept it from the estimate page.`, statusCode: 409, code: 'one_time_unrepresentable', reason: why };
}

// The canonical rows, or the refusal when the extractor cannot represent
// them. A row below zero (a bundle discount persisted as its own item) is
// dropped by the extractor, so it is only representable through the pooled
// discount line, which needs an aggregate to pool against.
function canonicalOneTimeLines(estimate, data, taxabilityMap) {
  const { deriveCorrectiveWork } = require('./estimate-proposal-generate');
  const { correctiveWork, warning } = deriveCorrectiveWork(data, { ...estimate, onetime_total: null }, taxabilityMap, { skipRow: isSetupFeeRow });
  if (warning) return { lines: [], refusal: unrepresentableRefusal(warning) };
  // The package visit count and the sold scope travel with the line: the
  // accept books nothing, so the card is the office's instruction for the
  // whole package, not one visit of it.
  const lines = (correctiveWork || []).map((w) => ({
    kind: 'one_time_line',
    name: String(w.label || 'One-time service').trim(),
    amount: round2(w.amount),
    consequence: lineConsequence(w.amount),
    ...(w.visits > 1 ? { visits: w.visits } : {}),
    ...(Array.isArray(w.includes) && w.includes.length ? { includes: w.includes.slice() } : {}),
    // Taxability rides to the card: staff invoicing by hand must know which
    // lines carry sales tax on a commercial property (codex #6113 r39).
    ...(w.taxable === true ? { taxable: true } : {}),
  }));
  return { lines, refusal: null };
}
// The extractor drops a row whose amount resolves to zero or below without a
// word: an accepted $0 row is comped work the card must not lose, and a
// bundle discount persisted as its own row is only representable through
// the pooled discount line, which needs an aggregate to pool against. Both
// are found with the converter's own item reader over the same containers.
function unrepresentableRow(data, converter, { hasTotal }) {
  if (typeof converter?.estimateOneTimeItemsFromData !== 'function') return null;
  const docs = [data, ...oneTimeContainers(data).filter((c) => c !== data).map((c) => ({ result: c }))];
  const rowName = (item) => String(item.displayName || item.label || item.display?.name || item.name || item.service || 'a one-time row').trim();
  // Mapped items whose operator-accepted net is positive: their raw twin's
  // lower-priority zero is outranked by that net (the extractor's own twin
  // rule, codex #6113 r36), so it is not a comped row.
  const serviceKey = (row) => String(row.service || row.name || '').toLowerCase();
  const manualNetKeys = new Set();
  const rawLines = oneTimeContainers(data).flatMap((c) => (Array.isArray(c.lineItems) ? c.lineItems : []));
  for (const row of [...docs.flatMap((doc) => converter.estimateOneTimeItemsFromData(doc)), ...rawLines]) {
    if (Number(row.manualFinalOneTime) > 0) manualNetKeys.add(serviceKey(row));
  }
  for (const doc of docs) {
    for (const item of converter.estimateOneTimeItemsFromData(doc)) {
      if (isSetupFeeRow(item)) continue;
      const amount = lineAmount(item);
      if (amount === 0 && !manualNetKeys.has(serviceKey(item)) && item.memberFreeTier1WaspApplied !== true) return `${rowName(item)} is an accepted $0 (comped) row, and the card cannot say what to schedule for it`;
      if (amount != null && amount < 0 && !hasTotal) return `${rowName(item)} is a discount row with no one-time total to apply it to`;
    }
  }
  // The raw engine line items (the shape the extractor reads beside the
  // mapped items): an explicit $0 in any sold-net alias is comped scope, and
  // a negative row (a bundle discount) is dropped by the extractor, so with
  // no aggregate to pool against the gross line would over-invoice.
  for (const line of rawLines) {
    if (isSetupFeeRow(line)) continue;
    const why = rawLineRefusal(line, { hasTotal, manualNetKeys, serviceKey, rowName });
    if (why) return why;
  }
  return null;
}
// One raw engine line's refusal, or null. Same gate as the extractor: a
// program row or a recurring row is not one-time work, whatever its net
// aliases say (codex #6113 r28).
function rawLineRefusal(line, { hasTotal, manualNetKeys, serviceKey, rowName }) {
  const { explicitZeroNetRaw, rawRowHasRecurringEvidence } = require('./estimate-proposal-generate');
  if (line.onProg === true || line.includedOnProgram === true || line.memberFreeTier1WaspApplied === true || rawRowHasRecurringEvidence(line)) return null;
  if (explicitZeroNetRaw(line) && !manualNetKeys.has(serviceKey(line))) return `${rowName(line)} is an accepted $0 (comped) row, and the card cannot say what to schedule for it`;
  const amount = rawLineAmount(line);
  if (amount != null && amount < 0 && !hasTotal) return `${rowName(line)} is a discount row with no one-time total to apply it to`;
  return null;
}
// The raw row's amount, in the extractor's own alias order (rawResolvedAmount).
const RAW_ONE_TIME_AMOUNT_FIELDS = ['manualFinalOneTime', 'oneTimePrice', 'onetime_price', 'oneTime', 'priceAfterDiscount', 'amountAfterDiscount', 'totalAfterDiscount', 'price', 'total'];
function rawLineAmount(line) {
  for (const key of RAW_ONE_TIME_AMOUNT_FIELDS) {
    if (line?.[key] == null || line[key] === '') continue;
    const n = Number(line[key]);
    if (Number.isFinite(n)) return round2(n);
  }
  return null;
}

// taxabilityMap: the canonical service_taxability table (loadTaxabilityMap),
// the same one the proposal generator classifies with; without it a row
// with no explicit flag falls to the family default (codex #6113 r49).
function oneTimeLineEffects(estimate, converter, { billingTerm = 'standard', taxabilityMap = null } = {}) {
  const data = parseData(estimate.estimate_data);
  const canonical = canonicalOneTimeLines(estimate, data, taxabilityMap);
  if (canonical.refusal) return canonical;
  const applies = setupFeeApplies(data, billingTerm);
  const setup = explicitSetupFees(data);
  const explicitFees = setup.amounts;
  if (applies && setup.taxConflict) return { lines: [], refusal: unrepresentableRefusal('WaveGuard setup has mirrored rows with disagreeing taxability') };
  const cachedFees = applies && !explicitFees.length ? cachedMembershipFees(data) : (applies && explicitFees.length > 1 ? explicitFees : []);
  if (cachedFees.length > 1) {
    return { lines: [], refusal: { statusCode: 409, code: 'membership_fee_conflict', fees: cachedFees, message: `This estimate carries more than one accepted setup fee (${cachedFees.map(money).join(' and ')}), so the bar cannot say what to invoice. Accept it from the estimate page.` } };
  }
  const disagreeing = oneTimeAggregateConflict(estimate);
  if (disagreeing) {
    return { lines: [], refusal: { statusCode: 409, code: 'one_time_total_conflict', totals: disagreeing, message: `This estimate carries more than one accepted one-time total (${disagreeing.map(money).join(' and ')}), so the bar cannot say what to invoice. Accept it from the estimate page.` } };
  }
  const dropped = unrepresentableRow(data, converter, { hasTotal: oneTimeAggregateTotal(estimate) != null });
  if (dropped) return { lines: [], refusal: unrepresentableRefusal(dropped) };
  const fee = membershipFeeLine(data, { applies, explicitFee: explicitFees[0], explicitTaxable: setup.explicitTaxable, taxabilityMap });
  const listed = fee ? [...canonical.lines, fee] : canonical.lines;
  const discount = pooledDiscountLine(estimate, listed);
  return { lines: discount ? [...listed, discount] : listed, refusal: null };
}

// A legacy estimate can hold a manual discount only in the aggregate
// (oneTime.total) while its items stay gross (v1-legacy-mapper). The card
// must not tell staff to invoice the gross lines, so the pooled discount is
// listed as its own negative line and the lines then add up to the total.
function pooledDiscountLine(estimate, lines) {
  const total = oneTimeAggregateTotal(estimate);
  if (total == null || !lines.length) return null;
  const listed = round2(lines.filter((line) => !line.outside_total).reduce((sum, line) => sum + Number(line.amount || 0), 0));
  const pooled = round2(listed - total);
  if (cents(pooled) <= 0) return null;
  return { kind: 'one_time_line', name: 'Discount applied to the one-time total', amount: -pooled, consequence: 'subtract_when_invoicing' };
}

// The one-time total the estimate carries as a plain number: the row's
// onetime_total or the first aggregate the containers above carry. A legacy
// estimate can carry only this aggregate and no priced item, so the lines
// above are empty while the customer still owes the amount.
//
// An explicit zero is authoritative: the mapper lets a positive item be
// discounted to an aggregate of exactly $0, and the customer accepted $0.
// The first field that holds a number decides; null only when none does.
function oneTimeAggregateCandidates(estimate) {
  const data = parseData(estimate.estimate_data);
  const out = [];
  // Every container the item extractor reads has its aggregate read too:
  // the snake-case one_time.total beside one_time.items (codex #6113 r52).
  for (const value of [estimate.onetime_total, ...oneTimeContainers(data).flatMap((c) => [c.oneTime?.total, c.one_time?.total])]) {
    if (value == null || value === '') continue;
    const n = Number(value);
    if (Number.isFinite(n)) out.push(n > 0 ? round2(n) : 0);
  }
  return out;
}
function oneTimeAggregateTotal(estimate) {
  const candidates = oneTimeAggregateCandidates(estimate);
  return candidates.length ? candidates[0] : null;
}
// Two persisted accepted totals that disagree (the row, result.oneTime.total,
// engineResult.oneTime.total): the card must not pick the first and invoice
// it while another accepted total stands (codex #6113 r32). Returns the
// distinct totals, ascending, or null when every aggregate agrees.
function oneTimeAggregateConflict(estimate) {
  const distinct = [...new Set(oneTimeAggregateCandidates(estimate).map(cents))].sort((a, b) => a - b).map((c) => c / 100);
  return distinct.length > 1 ? distinct : null;
}

// A carded accept refuses when the estimate carries a positive one-time
// total that no line itemizes: the card could show only an amount, not the
// work staff must schedule and invoice by hand after the accept. Returns the
// refusal, or null when every one-time dollar is on a listed line.
//
// Partial itemization refuses too: when the listed lines (items, the
// membership fee and the pooled discount line) do not add up to the
// aggregate, the card header would say one amount and the lines another,
// and staff would invoice the lines. A sum above the total is reconciled by
// the pooled discount line, so after it the only mismatch left is a sum
// short of the total, and that refuses.
function unitemizedOneTimeRefusal(estimate, lines) {
  const total = oneTimeAggregateTotal(estimate);
  if (total == null) return null;
  const listed = round2(lines.filter((line) => line.kind === 'one_time_line' && !line.outside_total).reduce((sum, line) => sum + Number(line.amount || 0), 0));
  const missing = round2(total - listed);
  if (cents(missing) === 0) return null;
  if (missing < 0) {
    return { message: `This estimate's listed one-time services add up to ${money(listed)} but its one-time total is ${money(total)}, so the bar cannot say what to invoice. Accept it from the estimate page.`, statusCode: 409, code: 'one_time_unitemized', total, listed, missing };
  }
  const message = listed > 0
    ? `This estimate carries a ${money(total)} one-time charge, but its listed services add up to ${money(listed)}: ${money(missing)} is not itemized, so the bar cannot say what to schedule and invoice after the accept. Accept it from the estimate page.`
    : `This estimate carries a ${money(total)} one-time charge with no itemized service, so the bar cannot say what to schedule and invoice after the accept. Accept it from the estimate page.`;
  return { message, statusCode: 409, code: 'one_time_unitemized', total, listed, missing };
}

// ── The side-effect gate: one context for everything outside the transaction ──
//
// The converter and the accept steps do a few things a rollback cannot undo:
// a customer email or text, an admin bell, a tech notification, a reminder
// row written through another pool, an invoice send. A dry run must never do
// any of them. The accept hands the converter ONE optional context
// (opts.sideEffects); every such call in the converter goes through
// gate.run(). The page button passes no context, so run() just calls the
// function and nothing changes for it.
//
//   dry run          : record the effect, do NOT call the function
//   carded real run  : record the effect (the same list the card pinned), call it
//   no context       : call it
//
// A side effect added later WITHOUT the gate still runs for the page, and is
// not listed by the dry run. The paths below cannot be gated, because they
// reach deep helpers that take no context; the gate REFUSES a carded accept
// that would enter them (assertCardedPath), so the dry run cannot reach them
// either. Those helpers: the recurring-visit seeder and its shortfall bell,
// visit grouping and reminder rows, the inspection-credit hooks, the palm
// catalog bell, the invoice and deposit service (Stripe, delivery, deposit
// alerts), and the annual prepay term and renewal mint.

function maskPhone(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  return digits.length >= 4 ? `***${digits.slice(-2)}` : null;
}

class CardedPathRefusal extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'CardedPathRefusal';
    this.isOperational = true;
    this.statusCode = 422;
    this.status = 422;
    this.code = code;
  }
}

// descriptor: { type, target, recipient?, detail? }. Only stable facts: no
// clocks, no generated ids, no unmasked contact details.
function sideEffectEffect(descriptor) {
  return {
    kind: 'side_effect',
    type: descriptor.type,
    target: orNull(descriptor.target),
    recipient: orNull(descriptor.recipient),
    detail: orNull(descriptor.detail),
  };
}

function createSideEffectGate({ dryRun = false, log = null } = {}) {
  return {
    dryRun: dryRun === true,
    carded: true,
    run(descriptor, fn, dryValue) {
      if (log && typeof log.add === 'function') log.add(sideEffectEffect(descriptor));
      if (dryRun === true) return dryValue;
      return fn();
    },
  };
}

const PASS_THROUGH_GATE = Object.freeze({ dryRun: false, carded: false, run: (_descriptor, fn) => fn() });

function gateFrom(opts) {
  const gate = opts && opts.sideEffects;
  return gate && typeof gate.run === 'function' ? gate : PASS_THROUGH_GATE;
}

// The conversion paths that reach un-gateable helpers. A carded accept (dry or
// real) takes the manual Mark Won shape only: nothing auto-scheduled, no
// invoice minted, no annual prepay term. Anything else is refused with a
// reason BEFORE the conversion writes, on the dry run and the real run alike.
function assertCardedPath(gate, { skipAutoSchedule, skipSetupInvoice, billingTerm }) {
  if (!gate || gate.carded !== true) return;
  if (!skipAutoSchedule) {
    throw new CardedPathRefusal('This accept would book visits, and the bar cannot show or hold that yet. Accept it from the estimate page.', 'carded_path_schedules_visits');
  }
  if (!skipSetupInvoice) {
    throw new CardedPathRefusal('This accept would create an invoice, and the bar cannot show or hold that yet. Accept it from the estimate page.', 'carded_path_creates_invoice');
  }
  if (billingTerm === 'prepay_annual') {
    throw new CardedPathRefusal('Annual prepay is not offered from the bar. Accept it from the estimate page.', 'carded_path_annual_prepay');
  }
}

// ── The post-commit plan ──

const BELLS = [
  ['commercial_schedule', 'commercialScheduleNotification'],
  ['per_application_fee', 'perApplicationFeeNotification'],
  ['tier_upgrade', 'tierUpgradeNotification'],
  ['plan_rate_review', 'planRateReviewNotification'],
  ['misting_install_schedule', 'mistingInstallNotification'],
];

// A short, stable key of the approved recipient. The plan carries it (not the
// address), the sender compares it with the address on file at the moment of
// delivery, and a changed address means no email.
function recipientKey(address) {
  return crypto.createHash('sha256').update(String(address || '').trim().toLowerCase()).digest('hex').slice(0, 24);
}

function maskEmail(address) {
  const [local, domain] = String(address || '').trim().split('@');
  return domain ? `${local.slice(0, 1)}***@${domain}` : null;
}

// The recipient facts the membership email needs, read inside the accept
// (notification_prefs through a savepoint, so an unreadable table cannot
// poison the transaction).
async function readEmailInputs(trx, customerId) {
  const customer = await trx('customers').where({ id: customerId }).first();
  const email = String(require('./customer-contact').getPrimaryContact(customer || {}).email || '').trim();
  let prefs = null;
  let prefsReadable = true;
  try {
    // Inside the accept's transaction the read runs in a savepoint; on the pool it is a plain read.
    prefs = trx.isTransaction
      ? await trx.transaction((sp) => sp('notification_prefs').where({ customer_id: customerId }).first())
      : await trx('notification_prefs').where({ customer_id: customerId }).first();
  } catch {
    prefsReadable = false;
  }
  return { email, emailOn: !(prefs && prefs.email_enabled === false), prefsReadable };
}

// Will the membership email go out? The same predicates the sender applies
// (account-membership-email: the one_time lane gate, a usable address, the
// portal-wide email switch). `attempt` is the page's own condition for
// calling the sender; `will_send` is the delivery it expects, or null when
// the recipient facts were not read.
function membershipEmailStep({ conversion, billingTerm, emailInputs }) {
  const planned = conversion?.membershipEmail;
  const refused = (reason, attempt) => ({ step: 'membership_email', attempt, will_send: false, reason, to: null });
  if (!planned) return refused('not_converted', false);
  if (billingTerm === 'prepay_annual') return refused('prepay', false);
  const { BILLING_MODES, resolveBillingLane } = require('./billing-lane');
  const lane = BILLING_MODES.includes(planned.billingLane) ? planned.billingLane : resolveBillingLane({}).mode;
  if (lane === 'one_time') return refused('one_time_lane', true);
  if (!emailInputs) return { step: 'membership_email', attempt: true, will_send: null, reason: 'unknown', to: null };
  if (!emailInputs.prefsReadable) return refused('prefs_unreadable', true);
  if (!emailInputs.email) return refused('no_address', true);
  if (!require('./account-membership-email').isEmailLike(emailInputs.email)) return refused('invalid_address', true);
  if (!emailInputs.emailOn) return refused('email_off', true);
  return {
    step: 'membership_email', attempt: true, will_send: true, reason: null, to: maskEmail(emailInputs.email),
  };
}

// GATE_MANUAL_ACCEPT_CONSUMER_NOTICE_SEND: `sends` and the masked recipients are read on a carded accept (null on
// the page's own accept, where the step decides when it runs).
function consumerNoticeStep({ sends, recipients }) {
  return {
    step: 'consumer_notice',
    sends: sends ?? null,
    ...(recipients ? { to_email: maskEmail(recipients.email), to_phone: maskPhone(recipients.phone) } : {}),
  };
}

// The work after the commit, as an ordered list of steps (pure). Inputs are
// the committed-state facts: the accepted row, the conversion result and the
// recipient facts. A step is listed whenever the page attempts it.
function planPostCommit({
  billingTerm, acceptedEstimate, conversion, proposalCustomer = null, emailInputs = null, termiteProgram = null,
  consumerNoticeLive, consumerNoticeSends, consumerNoticeRecipients,
}) {
  const customerId = acceptedEstimate.customer_id || proposalCustomer?.id || null;
  const steps = [
    { step: 'group_followup_transfer', grouped: !!acceptedEstimate.estimate_group_id },
    ...(customerId ? [{ step: 'property_link' }, { step: 'multi_home' }] : []),
    { step: 'lead_won' },
  ];
  if (billingTerm !== 'prepay_annual' && conversion?.membershipEmail) steps.push(membershipEmailStep({ conversion, billingTerm, emailInputs }));
  if (conversion?.welcomeSms) steps.push({ step: 'welcome_sms' });
  if (customerId) steps.push({ step: 'termite_agreement', applies: termiteProgram });
  // Gate off: no step, the plan unchanged.
  if (customerId && consumerNoticeLive) steps.push(consumerNoticeStep({ sends: consumerNoticeSends, recipients: consumerNoticeRecipients }));
  for (const [bell, field] of BELLS) {
    if (conversion?.[field]) steps.push({ step: 'admin_bell', bell, title: String(conversion[field].title || '') });
  }
  return steps;
}

// ── Running the plan ──

// The card promised the bell, so the post is awaited through the converter's
// own emitter (the same one its non-deferred accepts use); a failure, or a
// post that wrote no row, is a result warning the office finishes by hand
// (the accept is terminal and the plan never re-runs). True when posted.
async function fireAdminBell(payload, estimateId, label) {
  try {
    const row = await require('./estimate-converter').sendAcceptBell(payload, `${label} notify for estimate ${estimateId}`);
    return !!row;
  } catch (err) {
    logger.warn(`[estimate-manual-acceptance] ${label} notify failed for estimate ${estimateId}: ${err.message}`);
    return false;
  }
}

const BELL_LABELS = {
  commercial_schedule: 'commercial-schedule admin',
  per_application_fee: 'per-application fee admin',
  tier_upgrade: 'tier-upgrade admin',
  plan_rate_review: 'plan-rate review',
  misting_install_schedule: 'misting install admin',
};

// ── The rule for every step: a pinned target ──
//
// Each step names the concrete thing it acts on, `resolveTarget(database,
// facts)`. The dry run resolves it inside the accept's transaction and the
// plan carries it (step.target) into the approved list. runPostCommit
// resolves it again at run time, and when the answer differs from the pinned
// target the step is SKIPPED with a logged `target_changed` reason; a step
// never picks a new target on its own. `run(step, ctx)` acts only on
// step.target. A plan with no targets (the page's own accept, which has no
// card) runs each step as it always did.

const customerIdOf = ({ acceptedEstimate, proposalCustomer }) => acceptedEstimate.customer_id || proposalCustomer?.id || null;
const idText = (v) => (v == null ? null : String(v));

// What the operator reads when a step the card promised did not run. The
// accept is committed and the idempotent path never re-runs the plan, so the
// result must say which effect still needs a hand.
const STEP_LABELS = {
  group_followup_transfer: 'The follow-up messages were not moved to the other estimate in the group',
  property_link: 'The property was not linked to the accepted services',
  multi_home: 'The other homes on this account were not marked',
  lead_won: 'The linked lead was not marked won',
  membership_email: 'The membership email was not sent',
  welcome_sms: 'The welcome text was not sent',
  termite_agreement: 'The termite agreement was not created',
  consumer_notice: 'The Florida consumer notice was not sent',
  admin_bell: 'The office notification was not posted',
};
const SKIPPED_STEP_SUFFIX = ': what it acts on changed after the accept. Complete it by hand.';

// The sender's own vetoes (an opt-out, an address that changed since the
// card, no address, no customer) are the card's promise NOT to send: the
// receipt says the email was suppressed and must not be sent by hand. Only a
// failure to deliver (provider refusal, transient prefs/database error) asks
// for a hand send.
const EMAIL_VETO_TEXT = {
  email_opted_out: 'the customer has email turned off',
  recipient_changed: 'the address on file changed after the card',
  missing_email: 'the customer has no email address',
  customer_not_found: 'the customer record was not found',
};
// A failed preferences read means the customer MAY have email turned off:
// a hand send would bypass that switch, so the card says retry, never send
// by hand (codex #6113 r45).
const EMAIL_HOLD_TEXT = {
  prefs_unavailable: "the customer's email preferences could not be read, so they may have email turned off",
};
function membershipEmailWarning(result, reason) {
  const veto = EMAIL_VETO_TEXT[reason] || (result?.skipped === true || result?.blocked === true ? reason : null);
  if (veto) return `The membership email was suppressed: ${veto}. Do not send it by hand.`;
  if (EMAIL_HOLD_TEXT[reason]) return `The membership email was not sent: ${EMAIL_HOLD_TEXT[reason]}. Do not send it by hand; resend it from the account page once their preferences read.`;
  return `${STEP_LABELS.membership_email} (${reason}). Send it by hand.`;
}

async function warnLeadsNotWon(step, ctx) {
  const ids = step.target.lead_ids;
  let rows;
  try {
    rows = await ctx.database('leads').whereIn('id', ids).select('id', 'status', 'deleted_at');
  } catch (err) {
    logger.warn(`[estimate-manual-acceptance] lead_won verify unreadable for estimate ${ctx.acceptedEstimate.id}: ${err.message}`);
    ctx.warnings?.push(`The linked lead could not be verified as won${SKIPPED_STEP_SUFFIX}`);
    return;
  }
  const won = new Set(rows.filter((r) => r.status === 'won' && !r.deleted_at).map((r) => String(r.id)));
  const notWon = ids.filter((id) => !won.has(String(id)));
  if (!notWon.length) return;
  logger.warn(`[estimate-manual-acceptance] lead_won skipped ${notWon.length} lead(s) for estimate ${ctx.acceptedEstimate.id}: not won after conversion`, { notWon });
  ctx.warnings?.push(`${STEP_LABELS.lead_won}${SKIPPED_STEP_SUFFIX}`);
}

const POST_COMMIT_STEPS = {
  group_followup_transfer: {
    // The sibling that takes over the group's follow-up messages.
    async resolveTarget(database, facts) {
      const owner = await require('../routes/estimate-public').groupFollowupOwnerId(database, facts.acceptedEstimate);
      return { estimate_id: idText(facts.acceptedEstimate.id), owner_id: idText(owner) };
    },
    async run(step, ctx) {
      try {
        await require('../routes/estimate-public').transferGroupFollowupOwnership(
          ctx.acceptedEstimate, step.target ? { ownerId: step.target.owner_id } : undefined,
        );
      } catch (e) {
        logger.warn(`[manual-acceptance] follow-up ownership transfer failed for estimate ${ctx.acceptedEstimate.id}: ${e.message}`);
      }
    },
  },
  property_link: {
    // The customer and the property the estimate is already linked to.
    async resolveTarget(database, facts) {
      const Linkage = require('./estimate-property-linkage');
      const customerId = customerIdOf(facts);
      const property = Linkage.customerPropertiesGateOn() ? await Linkage.linkedAcceptPropertyId(database, facts.acceptedEstimate, customerId) : null;
      return { customer_id: idText(customerId), property_id: idText(property) };
    },
    async run(step, ctx) {
      await require('./estimate-property-linkage').linkAcceptedEstimateProperty({
        estimateId: ctx.acceptedEstimate.id,
        customerId: step.target ? step.target.customer_id : customerIdOf(ctx),
        // A pinned plan runs the has_multi_home flip as its own pinned step.
        refreshMultiHome: !step.target,
        // The card path approved NO visit (the card pins "no linked visit"), so
        // the link touches none: a visit linked after the converter's last
        // check is logged target_changed and left alone.
        ...(step.target ? { approvedServiceIds: [] } : {}),
      });
    },
  },
  multi_home: {
    // Whether the customer is flipped to multi-home (two active properties).
    async resolveTarget(database, facts) {
      const customerId = customerIdOf(facts);
      return { customer_id: idText(customerId), flips: await require('./estimate-property-linkage').multiHomeFlipPending(database, customerId) };
    },
    async run(step, ctx) {
      if (!step.target || step.target.flips !== true) return;
      try {
        await require('./estimate-property-linkage').refreshHasMultiHome(step.target.customer_id, ctx.database);
      } catch (err) {
        logger.warn(`[estimate-manual-acceptance] multi-home refresh failed for estimate ${ctx.acceptedEstimate.id}: ${err.message}`);
        ctx.warnings?.push(`${STEP_LABELS.multi_home}: the flip failed after the accept. Complete it by hand.`);
      }
    },
  },
  lead_won: {
    // The lead(s) markLinkedLeadEstimateAccepted would mark won.
    async resolveTarget(database, facts) {
      const resolve = facts.leadLinkService?.resolveLinkedLeadWon;
      const ids = resolve ? await resolve({ estimateId: facts.acceptedEstimate.id, customerId: facts.acceptedEstimate.customer_id || null, database }) : [];
      return { estimate_id: idText(facts.acceptedEstimate.id), lead_ids: ids.map(String) };
    },
    async run(step, ctx) {
      const { acceptedEstimate } = ctx;
      try {
        await ctx.leadLinkService.markLinkedLeadEstimateAccepted({
          estimateId: acceptedEstimate.id,
          customerId: acceptedEstimate.customer_id || null,
          monthlyValue: ctx.asMoneyOrNull(acceptedEstimate.monthly_total),
          initialServiceValue: ctx.asMoneyOrNull(acceptedEstimate.onetime_total),
          waveguardTier: acceptedEstimate.waveguard_tier || null,
          ...(step.target ? { onlyLeadIds: step.target.lead_ids } : {}),
        });
      } catch (err) {
        logger.warn(`[estimate-manual-acceptance] linked lead conversion failed for estimate ${acceptedEstimate.id}: ${err.message}`);
        ctx.warnings.push('Linked lead was not marked won automatically.');
        return;
      }
      // The helper skips a lead that closed or was deleted between the
      // target check and its own read, without throwing. The card promised
      // these leads, so the rows are read back and any one not won is a
      // warning the operator finishes by hand.
      if (step.target?.lead_ids?.length) await warnLeadsNotWon(step, ctx);
    },
  },
  membership_email: {
    // The customer and a key of the address on file (never the address).
    async resolveTarget(database, facts) {
      const customerId = facts.conversion?.membershipEmail?.customerId || customerIdOf(facts);
      const inputs = await readEmailInputs(database, customerId);
      return { customer_id: idText(customerId), recipient_key: inputs.email ? recipientKey(inputs.email) : null };
    },
    async run(step, ctx) {
      // The card approved "no email" (opted out, no address): that decision
      // rides through delivery. A fresh opt-out still vetoes a planned send in
      // the sender itself.
      if (ctx.approvedEmail === 'skip') return;
      const AccountMembershipEmail = require('./account-membership-email');
      // The approved recipient rides through delivery: the sender compares it
      // with the address on file when it sends, and sends nothing if the
      // address changed since the card (a fresh opt-out still vetoes there too).
      const key = step.target?.recipient_key;
      const payload = key ? { ...ctx.conversion.membershipEmail, recipientKey: key } : ctx.conversion.membershipEmail;
      // The estimate page's own Mark accepted (no card pins) keeps its
      // detached, guarded send: the accept has committed, and a slow provider
      // must not hold the admin request open (codex #6113 r30).
      if (step.target === undefined) {
        void AccountMembershipEmail.sendMembershipStarted(payload).catch((err) => {
          logger.warn(`[estimate-manual-acceptance] membership.started email failed for estimate ${ctx.acceptedEstimate.id}: ${err.message}`);
        });
        return;
      }
      // The card promised the email, so the send is awaited and anything but
      // a sent result (provider refusal, transient prefs/database failure, a
      // fresh opt-out) is a result warning the operator finishes by hand.
      let result;
      try {
        result = await AccountMembershipEmail.sendMembershipStarted(payload);
      } catch (err) {
        logger.warn(`[estimate-manual-acceptance] membership.started email failed for estimate ${ctx.acceptedEstimate.id}: ${err.message}`);
        result = { ok: false, error: err.message };
      }
      if (result?.ok === true || result?.sent === true) return;
      const reason = result?.reason || result?.error || 'not_sent';
      logger.warn(`[estimate-manual-acceptance] membership.started email not sent for estimate ${ctx.acceptedEstimate.id}: ${reason}`);
      ctx.warnings?.push(membershipEmailWarning(result, reason));
    },
  },
  welcome_sms: {
    // The customer and a key of the phone on file (never the number).
    async resolveTarget(database, facts) {
      const customerId = facts.conversion?.welcomeSms?.customer?.id || customerIdOf(facts);
      const row = customerId ? await database('customers').where({ id: customerId }).first('phone') : null;
      return { customer_id: idText(customerId), phone_key: row?.phone ? recipientKey(row.phone) : null };
    },
    async run(_step, ctx) {
      // Conversion runs inside the accept transaction, so the converter defers
      // the new-recurring welcome SMS. Idempotent.
      const { sendNewRecurringWelcome } = require('./new-recurring-welcome-sms');
      void sendNewRecurringWelcome(ctx.conversion.welcomeSms)
        .catch((err) => logger.warn(`[estimate-manual-acceptance] welcome SMS failed for estimate ${ctx.acceptedEstimate.id}: ${err.message}`));
    },
  },
  termite_agreement: {
    // The estimate and customer the agreement is prepared for.
    async resolveTarget(_database, facts) {
      return { estimate_id: idText(facts.acceptedEstimate.id), customer_id: idText(customerIdOf(facts)) };
    },
    async run(step, ctx) {
      const { acceptedEstimate } = ctx;
      const agreementCustomerId = step.target ? step.target.customer_id : customerIdOf(ctx);
      try {
        const { maybeCreateTermiteProgramAgreement } = require('./termite-program-agreement');
        const { formatDisplayDate } = require('../utils/date-only');
        const agreementStartLabel = ctx.agreementStartDate ? (formatDisplayDate(ctx.agreementStartDate, { fallback: '' }) || null) : null;
        void maybeCreateTermiteProgramAgreement({
          estimate: acceptedEstimate, customerId: agreementCustomerId, billingTerm: ctx.billingTerm,
          startDateLabel: agreementStartLabel, startDateRaw: ctx.agreementStartDate,
        }).catch((err) => logger.warn(`[estimate-manual-acceptance] termite agreement prep failed for estimate ${acceptedEstimate.id}: ${err.message}`));
      } catch (err) {
        logger.warn(`[estimate-manual-acceptance] termite agreement prep setup failed for estimate ${acceptedEstimate.id}: ${err.message}`);
      }
    },
  },
  consumer_notice: {
    // The estimate and customer the FDACS-13692 is sent for, the open notice it would resend and the hashed email
    // and phone it would go to (the card shows them masked).
    async resolveTarget(database, facts) {
      return require('./estimate-consumer-notice').consumerNoticeTarget(database, facts.acceptedEstimate.id, customerIdOf(facts));
    },
    async run(step, ctx) {
      // Detached like the termite agreement: the send (and its bell on failure) never holds the accept's response.
      // A carded accept hands over its pinned target; the sender checks it again right before delivery.
      const { sendManualAcceptConsumerNotice } = require('./estimate-consumer-notice');
      void sendManualAcceptConsumerNotice({ estimateId: ctx.acceptedEstimate.id, customerId: customerIdOf(ctx), expected: step.target || null, ...(ctx.database ? { conn: ctx.database } : {}) })
        .catch((err) => logger.warn(`[estimate-manual-acceptance] consumer notice send failed for estimate ${ctx.acceptedEstimate.id}: ${err.message}`));
    },
  },
  admin_bell: {
    // The estimate and the bell.
    async resolveTarget(_database, facts) {
      return { estimate_id: idText(facts.acceptedEstimate.id), bell: facts.step.bell };
    },
    async run(step, ctx) {
      const field = BELLS.find(([bell]) => bell === step.bell)[1];
      // The estimate page's own Mark accepted (no card pins) keeps its
      // detached, guarded post: a slow notification write must not hold the
      // admin request open after the accept committed (codex #6113 r35).
      if (step.target === undefined) {
        void fireAdminBell(ctx.conversion[field], ctx.acceptedEstimate.id, BELL_LABELS[step.bell]);
        return;
      }
      const posted = await fireAdminBell(ctx.conversion[field], ctx.acceptedEstimate.id, BELL_LABELS[step.bell]);
      if (!posted) ctx.warnings?.push(`${STEP_LABELS.admin_bell} ("${String(ctx.conversion[field]?.title || step.bell)}"): the post failed after the accept. Tell the office by hand.`);
    },
  },
};

const sameTarget = (a, b) => JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));

// A membership-email target that drifted is the sender's own veto (the
// address on file changed after the card): the receipt says it was
// suppressed, never "complete it by hand" (codex #6113 r28).
function skippedStepWarning(ctx, step) {
  // A skipped consumer notice is a legal step left undone: the office bell says so (the response warning alone is
  // gone once the card closes). Detached, like the send itself.
  if (step.step === 'consumer_notice') {
    const { alertManualAcceptConsumerNoticeSkipped } = require('./estimate-consumer-notice');
    void alertManualAcceptConsumerNoticeSkipped({
      estimateId: ctx.acceptedEstimate.id, customerId: customerIdOf(ctx), ...(ctx.database ? { conn: ctx.database } : {}),
    });
  }
  if (!Array.isArray(ctx.warnings)) return;
  if (step.step === 'membership_email') {
    ctx.warnings.push(membershipEmailWarning(null, 'recipient_changed'));
    return;
  }
  ctx.warnings.push(`${STEP_LABELS[step.step] || `The ${step.step} step did not run`}${SKIPPED_STEP_SUFFIX}`);
}

// Resolve every step's target (the dry run, inside the accept's transaction)
// and return the plan with each target attached. `facts` carries the
// accepted row, the conversion, the proposal customer and leadLinkService.
async function pinPostCommitTargets(plan, database, facts) {
  const pinned = [];
  for (const step of plan) {
    pinned.push({ ...step, target: await POST_COMMIT_STEPS[step.step].resolveTarget(database, { ...facts, step }) });
  }
  return pinned;
}

// Execute the plan in order. `ctx` carries the committed accept (acceptedEstimate,
// conversion, proposalCustomer), the page's inputs, `database` and
// `approvedEmail` ('skip' when the approved card said no email). A step with a
// pinned target runs only when its target resolves to the pinned one now.
async function runPostCommit(plan, ctx) {
  for (const step of plan) {
    const def = POST_COMMIT_STEPS[step.step];
    if (step.target !== undefined) {
      let current;
      try {
        current = await def.resolveTarget(ctx.database, { ...ctx, step });
      } catch (err) {
        logger.warn(`[estimate-manual-acceptance] ${step.step} skipped for estimate ${ctx.acceptedEstimate.id}: target_changed (target unreadable: ${err.message})`);
        skippedStepWarning(ctx, step);
        continue;
      }
      if (!sameTarget(current, step.target)) {
        logger.warn(`[estimate-manual-acceptance] ${step.step} skipped for estimate ${ctx.acceptedEstimate.id}: target_changed`, { pinned: step.target, current });
        skippedStepWarning(ctx, step);
        continue;
      }
    }
    await def.run(step, ctx);
  }
}

module.exports = {
  DryRunRollback,
  createEffectLog,
  effectsFingerprint,
  snapshotAcceptState,
  stateDiffEffects,
  conversionEffect,
  oneTimeLineEffects,
  setupFeeApplies,
  oneTimeAggregateTotal,
  oneTimeAggregateConflict,
  unitemizedOneTimeRefusal,
  STEP_LABELS,
  readEmailInputs,
  membershipEmailStep,
  planPostCommit,
  pinPostCommitTargets,
  runPostCommit,
  POST_COMMIT_STEPS,
  maskEmail,
  recipientKey,
  maskPhone,
  CardedPathRefusal,
  createSideEffectGate,
  gateFrom,
  assertCardedPath,
};
