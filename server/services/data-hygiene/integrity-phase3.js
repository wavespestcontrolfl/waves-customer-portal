'use strict';

// Account Integrity Phase 3 — portal-native proposal scanner and guarded applier
// (GATE_INTEGRITY_PROPOSAL_BUTTONS, $0/mo, zero immediate customer messages).
//   RULE_PRICE_FIX: explicit-dollar base-price fix on unbilled upcoming visits
//     from saved accepted estimates or prior paid invoice subtotals (stripping $99
//     setup fees and 2.9% card surcharges; never net/(1-rate) division).
//   (Recurring slot booking is split to a follow-up PR built on extendSeriesOnceLocked.)

const db = require('../../models/db');
const logger = require('../logger');
const { etDateString } = require('../../utils/datetime-et');
const { dateOnlyString, validDateOnly } = require('../../utils/date-only');
const { auditHygieneProposalApply } = require('../audit-log');
const { hasAuthoritativeZeroPrice, resolveBillingLane } = require('../billing-lane');
const {
  visitPriceDecisionRecorded,
  acceptedPricing,
  matchServiceLine,
  estimateDiscountContext,
  propertyMatches,
} = require('../completion-pricing');
const {
  safeLoadTierDiscounts,
  resolveTierUpgradedEstimateAmount,
  buildLockedVisitForProof,
  retireStalePendingPriceFix,
  persistOrCheckPriceFixProposal,
} = require('./tier-upgrade-price-proof');
const { normalizedStampedStreet, samePropertyKey } = require('../estimate-property-linkage');

const RULE_PRICE_FIX = 'integrity.visit_base_price_fix';
const RULE_VERSION = 'v1';
const PHASE3_SOURCE = 'cross-record-backfill';
const INTEGRITY_PHASE3_RULES = new Set([RULE_PRICE_FIX]);
// Owner 2026-12-04: suppress <= $0.05 rounding noise on visit base-price comparisons.
const PENNY_ROUNDING_TOLERANCE_CENTS = 5;

const TERMINAL_VISIT_STATUSES = ['cancelled', 'canceled', 'skipped', 'no_show', 'rescheduled', 'completed'];
const MULTI_PRODUCT_FAMILIES = new Set(['rodent', 'termite_bond']);
const SETUP_FEE_RE = /setup\s*fee|waveguard\s*setup|initial\s*fee|bait\s*station\s*setup/i;
const CARD_FEE_RE = /card.*fee|credit.*fee|processing\s*fee|surcharge|2\.9%/i;
const DISCOUNT_LINE_RE = /discount|credit|promo|waiver/i;

function live() {
  return require('../../config/feature-gates').integrityProposalButtonsLive() === true;
}

function money(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.round(n * 100) / 100;
}

function firstPositiveNumber(...values) {
  for (const val of values) {
    const n = Number(val);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return null;
}

function dateYmd(value) {
  const ymd = dateOnlyString(value);
  return validDateOnly(ymd) ? ymd : null;
}

function parseJson(value, fallback = null) {
  if (value === null || value === undefined) return fallback;
  if (typeof value === 'object') return value;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function firstPresent(obj, keys) {
  for (const k of keys) {
    if (obj && obj[k] != null && obj[k] !== '') return obj[k];
  }
  return null;
}

function canApplyIntegrityPhase3(proposal) {
  return Boolean(
    proposal
    && proposal.source === PHASE3_SOURCE
    && proposal.is_sensitive !== true
    && INTEGRITY_PHASE3_RULES.has(proposal.rule_id),
  );
}

function serviceFamilyOf(serviceKey, serviceType) {
  const s = `${serviceKey || ''} ${serviceType || ''}`.toLowerCase();
  if (!s.trim() || /re_service|re-service|callback|follow.?up/.test(s)) return null;
  if (/lawn|turf/.test(s)) return 'lawn_care';
  if (/tree|shrub|ornamental/.test(s) && !/\bpalms?\b/.test(s)) return 'tree_shrub';
  if (/mosquito/.test(s) && !/misting/.test(s)) return 'mosquito';
  if (/termite/.test(s) && /bait/.test(s)) return 'termite_bait';
  if (/termite/.test(s)) return 'termite_bond';
  if (/rodent/.test(s)) return 'rodent';
  if (/pest|\bant\b/.test(s)) return 'pest_control';
  return String(serviceKey || serviceType).trim().toLowerCase();
}

function isFeeOrAdjustmentLine(item = {}) {
  const type = String(item.type || item.service || item.kind || '').toLowerCase();
  const label = [item.description, item.name, item.displayName, item.label, item.service, item.service_type]
    .filter(Boolean)
    .join(' ');
  const isSetup = type === 'waveguard_setup' || type === 'setup_fee' || SETUP_FEE_RE.test(label);
  const isCardFee = type === 'card_fee' || type === 'surcharge' || CARD_FEE_RE.test(label);
  const isDiscount = !isCardFee && (type === 'discount' || type === 'one_time_adjustment' || DISCOUNT_LINE_RE.test(label));
  return { isSetup, isCardFee, isDiscount, skip: isSetup || isCardFee || isDiscount };
}

const CADENCE_RULES = [
  [/\bbi[-\s_]?monthly\b|every\s*other\s*month|every\s*(?:2|two)\s*months|\b6x\b/i, 'bimonthly'],
  [/\bsemi[-\s_]?annual\b|\bbi[-\s_]?annual\b|every\s*6\s*months|twice\s*yearly|\b2x\b/i, 'semiannual'],
  [/\btri[-\s_]?annual\b|\b3x\b/i, 'triannual'],
  [/\bbi[-\s_]?weekly\b|every\s*(?:2|two)\s*weeks/i, 'biweekly'],
  [/every[_\s]*6[_\s]*weeks|lawn[_\s]*rounds|\b9x\b/i, 'every_6_weeks'],
  [/seasonal[_\s]*feb[_\s]*oct|feb.*oct/i, 'seasonal_feb_oct'],
  [/one[\s_-]?time|\bsingle\b/i, 'one_time'],
  [/monthly_nth_weekday|monthlynthweekday|\bmonthly\b|every\s*month|\b12x\b/i, 'monthly'],
  [/\bquarterly\b|every\s*quarter|every\s*(?:3|three)\s*months|\b4x\b/i, 'quarterly'],
  [/\bannual\b|\byearly\b|\b1x\b/i, 'annual'],
  [/\bweekly\b|every\s*week/i, 'weekly'],
  [/\bcustom\b/i, 'custom'],
];
const CADENCE_CONFLICT = 'conflict';

function matchCadenceText(value) {
  const norm = String(value || '').replace(/_/g, ' ').trim();
  if (!norm) return null;
  for (const [re, canonical] of CADENCE_RULES) {
    if (re.test(norm)) return canonical;
  }
  return null;
}

function cadenceOf(text, pattern, isRecurring) {
  const fromPattern = matchCadenceText(pattern);
  const fromText = matchCadenceText(text);
  if (fromPattern === 'custom' || fromText === 'custom') return 'custom';
  if (fromPattern && fromText && fromPattern !== fromText) return CADENCE_CONFLICT;
  const explicit = fromPattern || fromText;
  if (isRecurring === false) return explicit && explicit !== 'one_time' ? CADENCE_CONFLICT : 'one_time';
  if (isRecurring === true && explicit === 'one_time') return CADENCE_CONFLICT;
  return explicit || null;
}

function fallbackCadence(fallbackSource, family) {
  if (!fallbackSource) return null;
  const srcFam = serviceFamilyOf(fallbackSource.serviceKey, fallbackSource.serviceType);
  if (srcFam && srcFam !== family) return null;
  return cadenceOf(
    `${fallbackSource.serviceKey || ''} ${fallbackSource.serviceType || ''}`,
    fallbackSource.recurringPattern,
    fallbackSource.isRecurring,
  );
}

function lineIdentity(item = {}, fallbackSource = null) {
  const rawKey = firstPresent(item, ['service_key', 'serviceKey', 'service']);
  const label = firstPresent(item, ['service_type', 'serviceType', 'name', 'displayName', 'label', 'description']) || '';
  const family = serviceFamilyOf(rawKey, label);
  const pat = firstPresent(item, ['recurring_pattern', 'recurringPattern', 'frequency', 'frequencyKey', 'frequency_key', 'interval']);
  const cadence = cadenceOf(`${rawKey || ''} ${label}`, pat, item.is_recurring) || fallbackCadence(fallbackSource, family);
  const srcFam = fallbackSource ? serviceFamilyOf(fallbackSource.serviceKey, fallbackSource.serviceType) : null;
  const fallbackKey = fallbackSource?.serviceKey && (!srcFam || !family || srcFam === family) ? fallbackSource.serviceKey : null;
  const sKey = rawKey || fallbackKey;
  return { family, cadence, serviceKey: sKey ? String(sKey).trim().toLowerCase() : null };
}

function identityMatchesTarget(candidate, target) {
  if (!target?.family || !target?.cadence) return false;
  if (candidate.family !== target.family) return false;
  if (!candidate.cadence || candidate.cadence !== target.cadence) return false;
  if (target.requireExactServiceKey && (!target.serviceKey || candidate.serviceKey !== target.serviceKey)) {
    return false;
  }
  if (target.serviceKey && candidate.serviceKey && target.serviceKey !== candidate.serviceKey) {
    return false;
  }
  return true;
}

function catalogFamilyHasMultipleProducts(catalogRows, family, cadence) {
  if (!Array.isArray(catalogRows) || !family || !cadence) return false;
  const keys = new Set();
  for (const svc of catalogRows) {
    const svcKey = svc?.service_key ? String(svc.service_key).trim().toLowerCase() : null;
    if (!svcKey) continue;
    const svcFamily = serviceFamilyOf(svcKey, svc.name || svc.short_name);
    const svcCadence = cadenceOf(`${svcKey} ${svc.name || ''}`, svc.frequency, svc.billing_type !== 'one_time');
    if (svcFamily === family && svcCadence === cadence) keys.add(svcKey);
  }
  return keys.size > 1;
}

function acceptedEstimateLineAmount(item, isOneTime) {
  if (!item || item.parentRecurringDiscounted === true) return null;
  if (money(item.manualFinalAnnual) === 0 || money(item.priceAfterDiscount) === 0) return null;
  if (isOneTime) {
    return firstPositiveNumber(item.acceptedOneTimePrice, item.manualFinalOneTime, item.priceAfterDiscount);
  }
  return firstPositiveNumber(item.perApplicationPrice, item.per_application_price, item.priceAfterDiscount);
}

function extractBasePriceFromEstimate(estimateItems = [], target) {
  if (!Array.isArray(estimateItems) || !estimateItems.length || !target?.family || !target?.cadence) return null;
  const isOneTime = target.cadence === 'one_time';
  let strippedSetupFee = false;
  let strippedCardFee = false;
  const matches = [];
  for (const item of estimateItems) {
    if (!item || typeof item !== 'object') continue;
    const flags = isFeeOrAdjustmentLine(item);
    if (flags.isSetup) strippedSetupFee = true;
    if (flags.isCardFee) strippedCardFee = true;
    if (flags.skip) continue;
    if (!identityMatchesTarget(lineIdentity(item), target)) continue;
    const price = acceptedEstimateLineAmount(item, isOneTime);
    if (price == null) return null;
    matches.push(money(price));
  }
  const unique = [...new Set(matches.filter((v) => v > 0))];
  if (unique.length !== 1) return null;
  return {
    amount: unique[0],
    proof_source: 'accepted_estimate',
    stripped_setup_fee: strippedSetupFee,
    stripped_card_fee: strippedCardFee,
  };
}

function parseNullableCents(...values) {
  for (const val of values) {
    if (val === null || val === undefined || val === '') continue;
    const n = Number(val);
    return Number.isFinite(n) ? Math.round(n * 100) : NaN;
  }
  return null;
}

function lineItemCents(item = {}, { allowZero = false } = {}) {
  if (item.quantity != null && item.quantity !== '') {
    const qty = Number(item.quantity);
    if (!Number.isFinite(qty) || qty !== 1) return null;
  }
  const unitCents = parseNullableCents(item.unitPrice, item.unit_price);
  const lineCents = parseNullableCents(item.amount, item.price);
  if (Number.isNaN(unitCents) || Number.isNaN(lineCents)) return null;
  if (unitCents !== null && lineCents !== null && unitCents !== lineCents) return null;
  const cents = lineCents !== null ? lineCents : unitCents;
  if (cents === null) return null;
  if (allowZero) return cents >= 0 ? cents : null;
  return cents > 0 ? cents : null;
}

function invoiceLineAmount(item = {}) {
  const cents = lineItemCents(item, { allowZero: false });
  return cents !== null ? cents / 100 : null;
}

function lineHasDiscountOrCredit(item, flags) {
  if (flags.isDiscount) return true;
  if (Number(item.discount) > 0 || Number(item.discount_dollars) > 0 || Number(item.discountAmount) > 0 || Number(item.discount_amount) > 0) {
    return true;
  }
  return [item.amount, item.price, item.unitPrice, item.unit_price].some((v) => v != null && Number(v) < 0);
}

function hasInvoiceLevelDiscount(invoiceMeta) {
  if (!invoiceMeta || typeof invoiceMeta !== 'object') return false;
  const discAmt = Number(invoiceMeta.discountAmount ?? invoiceMeta.discount_amount ?? 0);
  if (Number.isFinite(discAmt) && discAmt > 0) return true;
  const sub = money(invoiceMeta.subtotal);
  const tot = money(invoiceMeta.total);
  return sub != null && sub > 0 && tot != null && tot < sub;
}

function isAddonInvoiceLine(item = {}) {
  const kind = String(item.type || item.kind || '').trim().toLowerCase();
  const clientId = String(item.client_id || item.clientId || '').trim().toLowerCase();
  return kind === 'addon'
    || item.is_addon === true
    || item.isAddon === true
    || item.addon_id != null
    || /^scheduled_.+_addon_/i.test(clientId);
}

function collectCleanInvoiceEntries(invoiceLineItems) {
  let strippedSetupFee = false;
  let strippedCardFee = false;
  let setupFeeCents = 0;
  let cardFeeCents = 0;
  const remaining = [];
  for (const item of invoiceLineItems) {
    if (!item || typeof item !== 'object') continue;
    const flags = isFeeOrAdjustmentLine(item);
    if (lineHasDiscountOrCredit(item, flags) || isAddonInvoiceLine(item)) return null;
    strippedSetupFee = strippedSetupFee || flags.isSetup;
    strippedCardFee = strippedCardFee || flags.isCardFee;
    if (flags.skip) {
      const feeCents = lineItemCents(item, { allowZero: true });
      if (feeCents === null) return null;
      if (flags.isSetup) setupFeeCents += feeCents;
      if (flags.isCardFee) cardFeeCents += feeCents;
      continue;
    }
    remaining.push({ item, amount: invoiceLineAmount(item) });
  }
  return { remaining, strippedSetupFee, strippedCardFee, setupFeeCents, cardFeeCents };
}

function invoiceLinesReconcileMeta({ matchedCents, setupFeeCents, cardFeeCents }, invoiceMeta) {
  if (!invoiceMeta || typeof invoiceMeta !== 'object') return true;
  const subCents = parseNullableCents(invoiceMeta.subtotal);
  const totCents = parseNullableCents(invoiceMeta.total);
  if (Number.isNaN(subCents) || Number.isNaN(totCents)) return false;
  if (subCents === null && totCents === null) return true;
  const allLinesCents = matchedCents + setupFeeCents + cardFeeCents;
  const preCardCents = matchedCents + setupFeeCents;
  if (subCents !== null) {
    const subMatches = subCents === allLinesCents || (cardFeeCents > 0 && subCents === preCardCents);
    if (!subMatches) return false;
    return totCents === null || totCents >= allLinesCents;
  }
  return totCents === allLinesCents;
}

function invoiceSourceMatchesTarget(invoiceSourceContext, target) {
  if (!invoiceSourceContext || (!invoiceSourceContext.serviceKey && !invoiceSourceContext.serviceType)) {
    return true;
  }
  const srcIdentity = lineIdentity({
    serviceKey: invoiceSourceContext.serviceKey,
    serviceType: invoiceSourceContext.serviceType,
    recurringPattern: invoiceSourceContext.recurringPattern,
    is_recurring: invoiceSourceContext.isRecurring,
  });
  if (srcIdentity.family && srcIdentity.family !== target.family) return false;
  if (srcIdentity.cadence && srcIdentity.cadence !== target.cadence) return false;
  if (target.requireExactServiceKey && target.serviceKey && srcIdentity.serviceKey && srcIdentity.serviceKey !== target.serviceKey) {
    return false;
  }
  return true;
}

function extractBasePriceFromInvoice(invoiceLineItems = [], target, invoiceSourceContext = null, invoiceMeta = null) {
  if (!Array.isArray(invoiceLineItems) || !invoiceLineItems.length || !target?.family || !target?.cadence) return null;
  if (hasInvoiceLevelDiscount(invoiceMeta)) return null;
  if (!invoiceSourceMatchesTarget(invoiceSourceContext, target)) return null;
  const parsed = collectCleanInvoiceEntries(invoiceLineItems);
  if (!parsed || parsed.remaining.length !== 1) return null;
  const matched = parsed.remaining.filter((entry) => identityMatchesTarget(lineIdentity(entry.item, invoiceSourceContext), target));
  if (matched.length !== 1) return null;
  const matchedAmt = money(matched[0].amount);
  if (matched[0].amount == null || !(matchedAmt > 0)) return null;
  if (!invoiceLinesReconcileMeta({
    matchedCents: Math.round(matchedAmt * 100),
    setupFeeCents: parsed.setupFeeCents,
    cardFeeCents: parsed.cardFeeCents,
  }, invoiceMeta)) return null;
  return {
    amount: matchedAmt,
    proof_source: 'prior_paid_invoice',
    stripped_setup_fee: parsed.strippedSetupFee,
    stripped_card_fee: parsed.strippedCardFee,
  };
}

function isCustomCadenceVisit(visit) {
  return String(visit?.recurring_pattern || '').trim().toLowerCase() === 'custom';
}

function extractProvenBasePrice({
  estimateItems = null,
  invoiceLineItems = null,
  serviceKey = null,
  serviceType = null,
  recurringPattern = null,
  isRecurring = null,
  invoiceSourceContext = null,
  invoiceMeta = null,
  requireExactServiceKey = false,
} = {}) {
  const family = serviceFamilyOf(serviceKey, serviceType);
  const cadence = cadenceOf(`${serviceKey || ''} ${serviceType || ''}`, recurringPattern, isRecurring);
  if (!family || !cadence || cadence === 'custom' || cadence === CADENCE_CONFLICT) return null;
  const target = {
    family,
    cadence,
    serviceKey: serviceKey ? String(serviceKey).trim().toLowerCase() : null,
    requireExactServiceKey: Boolean(requireExactServiceKey || MULTI_PRODUCT_FAMILIES.has(family)),
  };
  const fromEstimate = extractBasePriceFromEstimate(estimateItems, target);
  if (fromEstimate) return fromEstimate;
  return extractBasePriceFromInvoice(invoiceLineItems, target, invoiceSourceContext, invoiceMeta);
}

function detectFeeFlagsInItems(items = []) {
  let strippedSetupFee = false;
  let strippedCardFee = false;
  for (const item of Array.isArray(items) ? items : []) {
    if (!item || typeof item !== 'object') continue;
    const flags = isFeeOrAdjustmentLine(item);
    if (flags.isSetup) strippedSetupFee = true;
    if (flags.isCardFee) strippedCardFee = true;
  }
  return { strippedSetupFee, strippedCardFee };
}

function estimateFeeFlags(est) {
  const parsed = parseJson(est?.estimate_data, {}) || {};
  const lists = [parsed.oneTime, parsed.result?.oneTime, parsed.result?.lineItems];
  return detectFeeFlagsInItems(lists.flatMap((arr) => (Array.isArray(arr) ? arr : [])));
}

function isQuoteUnitAllowed(quote, line, isRecurring) {
  if (!(quote?.amount > 0)) return false;
  if (isRecurring === true) return quote.unit === 'application';
  if (quote.unit !== 'one_time') return false;
  const raw = line.sourceLine || {};
  return Boolean(
    quote.provenUndiscounted
    || firstPositiveNumber(line.acceptedOneTimePrice, raw.manualFinalOneTime, raw.priceAfterDiscount),
  );
}

function acceptedEstimateProof(est, visit, serviceIndex, tierDiscounts) {
  if (!est || !serviceIndex) return null;
  const { scheduleLinesFromEstimate } = require('../../routes/admin-customers')._private;
  const lines = scheduleLinesFromEstimate(est, serviceIndex, { includeSourceLines: true });
  const match = matchServiceLine(
    { ...visit, service_key_snapshot: visit.service_key_snapshot || visit.service_key || null },
    lines,
  );
  if (match.status === 'ambiguous') return { blocked: true };
  if (match.status !== 'matched' || !match.line) return null;
  const discountCtx = estimateDiscountContext(est);
  const quote = acceptedPricing(match.line, discountCtx);
  const { unit, amount } = quote || {};
  const unitMatches = visit.is_recurring === true ? unit === 'application' : unit === 'one_time';
  if (unitMatches && money(amount) === 0) return { blocked: true, explicitZero: true };
  if (!isQuoteUnitAllowed(quote, match.line, visit.is_recurring)) return { blocked: true };
  const adjusted = resolveTierUpgradedEstimateAmount(est, visit, match.line, quote, discountCtx, tierDiscounts);
  if (adjusted.blocked) return adjusted.tierValid ? { blocked: true, tierValid: true } : { blocked: true };
  const feeFlags = estimateFeeFlags(est);
  return {
    amount: adjusted.amount,
    proof_source: 'accepted_estimate',
    stripped_setup_fee: feeFlags.strippedSetupFee,
    stripped_card_fee: feeFlags.strippedCardFee,
  };
}

function buildVisitIndexByCustomer(rows = []) {
  const byCust = new Map();
  for (const row of rows) {
    const key = String(row.customer_id);
    if (!byCust.has(key)) byCust.set(key, []);
    byCust.get(key).push(row);
  }
  return byCust;
}

function scheduledPropertyKey(row) {
  return {
    street: normalizedStampedStreet(row?.service_address_line1, row?.service_address_line2),
    city: String(row?.service_address_city || '').toLowerCase().replace(/[^a-z0-9]+/g, ''),
    zip: String(row?.service_address_zip || '').slice(0, 5),
  };
}

function customerAddressForVisit(visit, customer = null) {
  const src = customer || visit;
  if (!src || (!src.address_line1 && !src.city && !src.zip)) return null;
  return {
    address_line1: src.address_line1 || null,
    address_line2: src.address_line2 || null,
    city: src.city || null,
    zip: src.zip || null,
  };
}

function effectiveAddressKey(row, customerAddr) {
  const key = scheduledPropertyKey(row);
  if (key.street || key.city || key.zip) return key;
  if (row?.property_id != null || !customerAddr) return key;
  return {
    street: normalizedStampedStreet(customerAddr.address_line1, customerAddr.address_line2),
    city: String(customerAddr.city || '').toLowerCase().replace(/[^a-z0-9]+/g, ''),
    zip: String(customerAddr.zip || '').slice(0, 5),
  };
}

function parentMatchesService(parent, visit) {
  if (parent.service_id && visit.service_id) return String(parent.service_id) === String(visit.service_id);
  const visitKey = visit.service_key_snapshot || visit.service_key;
  return Boolean(parent.service_key_snapshot && visitKey && parent.service_key_snapshot === visitKey);
}

function parentMatchesProperty(parent, visit) {
  if (parent.property_id && visit.property_id) return String(parent.property_id) === String(visit.property_id);
  return samePropertyKey(scheduledPropertyKey(parent), scheduledPropertyKey(visit));
}

function resolveLinkedEstimateId(visit, parentById) {
  if (visit.source_estimate_id) return String(visit.source_estimate_id);
  if (!visit.recurring_parent_id) return null;
  const parent = parentById?.get(String(visit.recurring_parent_id));
  if (!parent || String(parent.customer_id) !== String(visit.customer_id)) return null;
  if (!parentMatchesService(parent, visit) || !parentMatchesProperty(parent, visit)) return null;
  return parent.source_estimate_id ? String(parent.source_estimate_id) : null;
}

function invoiceMatchesVisitProperty(visit, inv, customerAddr = null) {
  if (visit.property_id != null && inv.property_id != null) {
    return String(visit.property_id) === String(inv.property_id);
  }
  const srcKey = scheduledPropertyKey({
    service_address_line1: inv.src_address_line1,
    service_address_line2: inv.src_address_line2,
    service_address_city: inv.src_address_city,
    service_address_zip: inv.src_address_zip,
  });
  if (srcKey.street || srcKey.zip) {
    const visitKey = effectiveAddressKey(visit, customerAddr);
    return (visitKey.street || visitKey.zip) ? samePropertyKey(visitKey, srcKey) : false;
  }
  return false;
}

async function findCoveredVisitIds(conn, visits) {
  if (!Array.isArray(visits) || !visits.length) return new Set();
  const { findBillingCoveredVisits } = require('../../routes/admin-schedule');
  const covered = await findBillingCoveredVisits(conn, visits, { liveInvoice: true });
  return new Set([...covered.keys()].map(String));
}

async function findCoveredAndBusyVisitIds(conn, visits) {
  const excluded = new Set();
  const byCust = new Map();
  for (const visit of Array.isArray(visits) ? visits : []) {
    const key = String(visit.customer_id);
    if (!byCust.has(key)) byCust.set(key, []);
    byCust.get(key).push(visit);
  }
  for (const custVisits of byCust.values()) {
    try {
      const covered = await findCoveredVisitIds(conn, custVisits);
      for (const id of covered) excluded.add(id);
    } catch (err) {
      if (err?.code !== 'VISIT_BUSY_RETRY') throw err;
      logger.warn(`[integrity-phase3] skipping busy customer ${custVisits[0]?.customer_id} during price scan: ${err.message}`);
      for (const v of custVisits) excluded.add(String(v.id));
    }
  }
  return excluded;
}

async function findCommittedEstimateIds(conn, estimateIds = []) {
  const uniqueIds = [...new Set((estimateIds || []).filter(Boolean).map(String))];
  if (!uniqueIds.length) return new Set();
  const { findEstimateScopedCommitment } = require('../../routes/admin-schedule');
  const committed = new Set();
  for (const estId of uniqueIds) {
    try {
      if (await findEstimateScopedCommitment(conn, estId)) committed.add(estId);
    } catch (err) {
      if (err?.code !== 'VISIT_BUSY_RETRY') throw err;
      logger.warn(`[integrity-phase3] skipping busy estimate ${estId} during price scan: ${err.message}`);
      committed.add(estId);
    }
  }
  return committed;
}

function parseTimestampMs(raw) {
  if (raw == null || raw === '') return null;
  const ms = raw instanceof Date ? raw.getTime() : Date.parse(String(raw));
  return Number.isFinite(ms) ? ms : null;
}

function proofTimestampMs(primary, fallback = null) {
  return parseTimestampMs(primary) ?? parseTimestampMs(fallback);
}

function estimateProofTime(est) {
  const exactMs = proofTimestampMs(est?.accepted_at, est?.created_at);
  if (exactMs == null) return null;
  return { ymd: etDateString(new Date(exactMs)), exactMs };
}

function invoiceProofTime(inv) {
  const serviceYmd = dateYmd(inv?.service_date) || dateYmd(inv?.src_scheduled_date);
  const createdMs = parseTimestampMs(inv?.created_at);
  if (serviceYmd) {
    if (createdMs != null && etDateString(new Date(createdMs)) === serviceYmd) {
      return { ymd: serviceYmd, exactMs: createdMs };
    }
    return { ymd: serviceYmd, exactMs: null };
  }
  if (createdMs == null) return null;
  return { ymd: etDateString(new Date(createdMs)), exactMs: createdMs };
}

function compareProofTimes(a, b) {
  if (!a || !b) return 0;
  if (a.ymd !== b.ymd) return a.ymd > b.ymd ? 1 : -1;
  if (a.exactMs != null && b.exactMs != null && a.exactMs !== b.exactMs) {
    return a.exactMs > b.exactMs ? 1 : -1;
  }
  return 0;
}

function resolveEstimateProofForVisit(visit, custEsts, serviceIndex, parentById, addr, tierDiscounts = null) {
  const linkedEstId = resolveLinkedEstimateId(visit, parentById);
  if (linkedEstId) {
    const linked = custEsts.find((e) => String(e.id) === linkedEstId && propertyMatches(visit, e, addr));
    if (!linked) return { blocked: true, linked: true };
    const estProof = acceptedEstimateProof(linked, visit, serviceIndex, tierDiscounts);
    if (!estProof || estProof.blocked) return { blocked: true, linked: true, tierValid: estProof?.tierValid === true };
    return {
      proof: estProof,
      proofId: linked.id,
      linked: true,
      proofAt: estimateProofTime(linked),
    };
  }

  const estPool = custEsts.filter((e) => propertyMatches(visit, e, addr));
  for (const est of estPool) {
    const estProof = acceptedEstimateProof(est, visit, serviceIndex, tierDiscounts);
    const proofAt = estimateProofTime(est);
    if (estProof?.blocked) return { blocked: true, linked: false, proofAt, tierValid: estProof.tierValid === true };
    if (estProof) return { proof: estProof, proofId: est.id, linked: false, proofAt };
  }
  return null;
}

function buildInvoiceTargetAndContext(inv, visit, serviceIndex = null) {
  const serviceKey = visit.service_key || visit.service_key_snapshot;
  const visitFamily = serviceFamilyOf(serviceKey, visit.service_type);
  const visitCadence = cadenceOf(`${serviceKey || ''} ${visit.service_type || ''}`, visit.recurring_pattern, visit.is_recurring);
  const target = !visitFamily || !visitCadence || visitCadence === 'custom' || visitCadence === CADENCE_CONFLICT
    ? null
    : {
      family: visitFamily,
      cadence: visitCadence,
      serviceKey: serviceKey ? String(serviceKey).trim().toLowerCase() : null,
      requireExactServiceKey: Boolean(
        catalogFamilyHasMultipleProducts(serviceIndex?.rows, visitFamily, visitCadence)
        || MULTI_PRODUCT_FAMILIES.has(visitFamily),
      ),
    };
  const invoiceSourceContext = {
    serviceKey: inv.src_service_key || inv.src_catalog_service_key || null,
    serviceType: inv.src_service_type || null,
    recurringPattern: inv.src_recurring_pattern || null,
    isRecurring: inv.src_is_recurring ?? null,
  };
  return { target, invoiceSourceContext };
}

function invoiceSourceIdentifiesTarget(invoiceSourceContext, target) {
  if (!invoiceSourceContext.serviceKey && !invoiceSourceContext.serviceType) return 'unknown';
  const srcIdentity = lineIdentity({
    serviceKey: invoiceSourceContext.serviceKey,
    serviceType: invoiceSourceContext.serviceType,
    recurringPattern: invoiceSourceContext.recurringPattern,
    is_recurring: invoiceSourceContext.isRecurring,
  });
  if (identityMatchesTarget(srcIdentity, target)) return 'match';
  if (srcIdentity.family && srcIdentity.family !== target.family) return 'mismatch';
  if (srcIdentity.cadence && srcIdentity.cadence !== target.cadence) return 'mismatch';
  return 'unknown';
}

function invoiceMatchesTargetService(inv, target, invoiceSourceContext) {
  if (!target) return false;
  const srcStatus = invoiceSourceIdentifiesTarget(invoiceSourceContext, target);
  if (srcStatus === 'match') return true;
  if (srcStatus === 'mismatch') return false;
  for (const item of parseJson(inv.line_items, [])) {
    if (!item || typeof item !== 'object') continue;
    if (isFeeOrAdjustmentLine(item).skip || isAddonInvoiceLine(item)) continue;
    if (identityMatchesTarget(lineIdentity(item, invoiceSourceContext), target)) return true;
  }
  return false;
}

function extractInvoiceProof(inv, visit, serviceIndex = null) {
  const { target, invoiceSourceContext } = buildInvoiceTargetAndContext(inv, visit, serviceIndex);
  if (!target) return null;
  return extractBasePriceFromInvoice(
    parseJson(inv.line_items, []),
    target,
    invoiceSourceContext,
    {
      discountAmount: inv.discount_amount,
      subtotal: inv.subtotal,
      total: inv.total,
    },
  );
}

function mergeInvoiceCandidate(best, candidate) {
  if (!best) return candidate;
  const cmp = compareProofTimes(candidate.proofAt, best.proofAt);
  if (cmp > 0) return candidate;
  if (cmp < 0) return best;
  const blocked = Boolean(
    best.blocked
    || candidate.blocked
    || Math.round(best.proof.amount * 100) !== Math.round(candidate.proof.amount * 100),
  );
  return blocked ? { blocked: true, proofAt: best.proofAt || candidate.proofAt } : best;
}

function resolveInvoiceProofForVisit(visit, custInvoices, addr, serviceIndex = null) {
  let best = null;
  for (const inv of custInvoices) {
    if (!invoiceMatchesVisitProperty(visit, inv, addr)) continue;
    const proofAt = invoiceProofTime(inv);
    const proof = extractInvoiceProof(inv, visit, serviceIndex);
    if (proof) {
      best = mergeInvoiceCandidate(best, { proof, proofId: inv.id, proofAt });
      continue;
    }
    const { target, invoiceSourceContext } = buildInvoiceTargetAndContext(inv, visit, serviceIndex);
    if (invoiceMatchesTargetService(inv, target, invoiceSourceContext)) {
      best = mergeInvoiceCandidate(best, { blocked: true, proofAt });
    }
  }
  return best;
}

function pickUnlinkedProof(estMatch, invMatch) {
  if (!estMatch && !invMatch) return null;
  if (!estMatch) return invMatch.blocked ? null : invMatch;
  if (!invMatch) return estMatch.blocked ? null : estMatch;
  const cmp = compareProofTimes(estMatch.proofAt, invMatch.proofAt);
  if (cmp !== 0) {
    const newer = cmp > 0 ? estMatch : invMatch;
    return newer.blocked ? null : newer;
  }
  if (estMatch.blocked || invMatch.blocked) return null;
  if (Math.round(estMatch.proof.amount * 100) !== Math.round(invMatch.proof.amount * 100)) return null;
  return estMatch;
}

function resolveVisitPriceProof(visit, estByCust, invByCust, serviceIndex, opts) {
  const { parentById, customerAddr, tierDiscounts, tierState } = opts || {};
  const custKey = String(visit.customer_id);
  const addr = customerAddr || customerAddressForVisit(visit);
  const estMatch = resolveEstimateProofForVisit(visit, estByCust.get(custKey) || [], serviceIndex, parentById, addr, tierDiscounts);
  if (estMatch?.linked) {
    if (tierState) tierState.tierValid = Boolean(estMatch.tierValid);
    return estMatch.blocked ? null : estMatch;
  }
  const invMatch = resolveInvoiceProofForVisit(visit, invByCust.get(custKey) || [], addr, serviceIndex);
  const picked = pickUnlinkedProof(estMatch, invMatch);
  if (!picked && tierState && estMatch?.tierValid) {
    tierState.tierValid = !invMatch || compareProofTimes(estMatch.proofAt, invMatch.proofAt) >= 0;
  }
  return picked;
}

function isVisitMonthlyLane(row) {
  if (!row) return true;
  if (String(row.billing_mode || '').toLowerCase() === 'monthly') return true;
  return resolveBillingLane(row).mode === 'monthly_membership';
}

async function processVisitPriceFix(visit, { estByCust, invByCust, serviceIndex, parentById, tierDiscounts, database, runId, dryRun = false }) {
  if (visitPriceDecisionRecorded(visit) || isCustomCadenceVisit(visit)) return 'skip';
  if (hasAuthoritativeZeroPrice(visit.estimated_price, visit.primary_line_price)) return 'skip';
  if (isVisitMonthlyLane(visit)) return 'skip';
  const tierState = { tierValid: false };
  const resolved = resolveVisitPriceProof(visit, estByCust, invByCust, serviceIndex, { parentById, tierDiscounts, tierState });
  if (!resolved || !(resolved.proof.amount > 0)) {
    await retireStalePendingPriceFix(database, visit.id, { ruleId: RULE_PRICE_FIX, dryRun, when: tierState.tierValid });
    return 'skip';
  }
  const currentPrice = money(visit.estimated_price);
  if (
    currentPrice != null
    && Math.abs(Math.round(currentPrice * 100) - Math.round(resolved.proof.amount * 100)) <= PENNY_ROUNDING_TOLERANCE_CENTS
  ) {
    await retireStalePendingPriceFix(database, visit.id, { ruleId: RULE_PRICE_FIX, dryRun });
    return 'skip';
  }

  const proposalInput = {
    rule_id: RULE_PRICE_FIX,
    rule_version: RULE_VERSION,
    resource_type: 'scheduled_service',
    resource_id: visit.id,
    scope_type: 'customer',
    scope_id: visit.customer_id,
    field: 'estimated_price',
    current_value: currentPrice,
    proposed_value: resolved.proof.amount,
    source: PHASE3_SOURCE,
    confidence: 0.99,
    tier: 'high',
    evidence: {
      proof_source: resolved.proof.proof_source,
      proof_id: String(resolved.proofId),
      property_id: visit.property_id || null,
      evidence_source_type: resolved.proof.proof_source,
      evidence_source_id: String(resolved.proofId),
      stripped_setup_fee: resolved.proof.stripped_setup_fee,
      stripped_card_fee: resolved.proof.stripped_card_fee,
      service_type: visit.service_type || null,
      scheduled_date: dateYmd(visit.scheduled_date),
      auto_apply_eligible: false,
    },
  };

  return persistOrCheckPriceFixProposal(database, proposalInput, {
    visitId: visit.id,
    ruleId: RULE_PRICE_FIX,
    runId,
    dryRun,
  });
}

async function loadSeriesParentsById(database, visits) {
  const parentIds = [...new Set(
    visits.filter((v) => !v.source_estimate_id && v.recurring_parent_id).map((v) => v.recurring_parent_id),
  )];
  if (!parentIds.length) return new Map();
  const rows = await database('scheduled_services')
    .whereIn('id', parentIds)
    .select(
      'id', 'customer_id', 'property_id', 'service_id', 'service_key_snapshot',
      'source_estimate_id', 'service_address_line1', 'service_address_line2',
      'service_address_city', 'service_address_zip',
    );
  return new Map((rows || []).map((r) => [String(r.id), r]));
}

async function scanBasePriceFixProposals({ runId = null, database = db, now = new Date(), dryRun = false } = {}) {
  if (!live()) return { created: 0, would_create: 0, duplicates: 0, errors: 0, scanned: 0 };
  const today = etDateString(now);

  const visits = await database('scheduled_services as s')
    .join('customers as c', 'c.id', 's.customer_id')
    .leftJoin('services as svc', 'svc.id', 's.service_id')
    .where('s.scheduled_date', '>=', today)
    .where('c.active', true)
    .whereNull('c.deleted_at')
    .whereNull('c.churned_at')
    .whereRaw("COALESCE(s.status, 'pending') NOT IN ('cancelled','canceled','skipped','no_show','rescheduled','completed')")
    .whereRaw('COALESCE(s.is_callback, false) = false')
    .whereRaw('COALESCE(s.followup_included, false) = false')
    .whereNull('s.prepaid_at')
    .whereNull('s.annual_prepay_term_id')
    .whereRaw('COALESCE(s.prepaid_amount, 0) <= 0')
    .whereRaw("COALESCE(c.billing_mode, '') NOT IN ('monthly', 'monthly_membership')")
    .whereRaw(
      `NOT EXISTS (
        SELECT 1 FROM invoices i
        LEFT JOIN service_records sr ON sr.id = i.service_record_id
        WHERE COALESCE(i.scheduled_service_id, sr.scheduled_service_id) = s.id
          AND i.status <> 'void'
          AND i.archived_at IS NULL
      )`,
    )
    .whereRaw(
      `NOT EXISTS (
        SELECT 1 FROM scheduled_service_addons a
        WHERE a.scheduled_service_id = s.id
          AND (COALESCE(a.estimated_price, 0) > 0 OR COALESCE(a.base_price, 0) > 0)
      )`,
    )
    .select(
      's.id',
      's.customer_id',
      's.property_id',
      's.service_id',
      's.recurring_parent_id',
      's.scheduled_date',
      's.window_start',
      's.service_type',
      's.service_key_snapshot',
      's.source_estimate_id',
      's.is_recurring',
      's.recurring_pattern',
      's.is_callback',
      's.prepaid_method',
      's.service_address_line1',
      's.service_address_line2',
      's.service_address_city',
      's.service_address_zip',
      's.estimated_price',
      's.primary_line_price',
      's.line_discount_id',
      's.line_discount_type',
      's.line_discount_name',
      's.line_discount_amount',
      's.line_discount_dollars',
      's.discount_id',
      's.discount_type',
      's.discount_name',
      's.discount_amount',
      's.discount_dollars',
      'svc.service_key',
      'c.billing_mode', 'c.waveguard_tier', 'c.monthly_rate',
      'c.address_line1', 'c.address_line2', 'c.city', 'c.zip',
    );

  if (!Array.isArray(visits) || !visits.length) return { created: 0, would_create: 0, duplicates: 0, errors: 0, scanned: 0 };

  const custIds = [...new Set(visits.map((v) => String(v.customer_id)))];
  const [estimates, paidInvoices, catalog, parentById, coveredIds, tierDiscounts] = await Promise.all([
    database('estimates')
      .whereIn('customer_id', custIds)
      .where('status', 'accepted')
      .orderByRaw('COALESCE(accepted_at, created_at) DESC NULLS LAST')
      .orderByRaw('created_at DESC NULLS LAST')
      .orderBy('id', 'desc')
      .select('id', 'customer_id', 'property_id', 'address', 'estimate_data', 'monthly_total', 'annual_total', 'onetime_total', 'waveguard_tier', 'accepted_at', 'created_at'),
    database('invoices as pi')
      .leftJoin('service_records as psr', 'psr.id', 'pi.service_record_id')
      .leftJoin('scheduled_services as pss', function joinSourceVisit() {
        this.on('pss.id', '=', database.raw('COALESCE(pi.scheduled_service_id, psr.scheduled_service_id)'));
      })
      .leftJoin('services as psvc', 'psvc.id', 'pss.service_id')
      .whereIn('pi.customer_id', custIds)
      .where('pi.status', 'paid')
      .whereNull('pi.archived_at')
      .orderByRaw("COALESCE((pi.service_date::timestamp AT TIME ZONE 'America/New_York'), (pss.scheduled_date::timestamp AT TIME ZONE 'America/New_York'), pi.created_at) DESC NULLS LAST")
      .orderByRaw('pi.created_at DESC NULLS LAST')
      .orderBy('pi.id', 'desc')
      .select(
        'pi.id', 'pi.customer_id', 'pi.line_items', 'pi.discount_amount', 'pi.subtotal', 'pi.total',
        'pi.service_date', 'pi.created_at',
        'pss.scheduled_date as src_scheduled_date',
        'pss.property_id as property_id',
        'pss.service_address_line1 as src_address_line1',
        'pss.service_address_line2 as src_address_line2',
        'pss.service_address_city as src_address_city',
        'pss.service_address_zip as src_address_zip',
        'pss.service_key_snapshot as src_service_key',
        'psvc.service_key as src_catalog_service_key',
        'pss.service_type as src_service_type',
        'pss.recurring_pattern as src_recurring_pattern',
        'pss.is_recurring as src_is_recurring',
      ),
    database('services').select(
      'id', 'service_key', 'name', 'short_name', 'category',
      'billing_type', 'frequency', 'visits_per_year', 'default_duration_minutes',
    ),
    loadSeriesParentsById(database, visits),
    findCoveredAndBusyVisitIds(database, visits),
    safeLoadTierDiscounts(database),
  ]);

  const { indexServicesForSchedule } = require('../../routes/admin-customers')._private;
  const serviceIndex = indexServicesForSchedule(catalog || []);
  const estByCust = buildVisitIndexByCustomer(estimates || []);
  const invByCust = buildVisitIndexByCustomer(paidInvoices || []);
  const committedEstIds = await findCommittedEstimateIds(
    database,
    visits.map((v) => resolveLinkedEstimateId(v, parentById)),
  );

  let created = 0;
  let wouldCreate = 0;
  let duplicates = 0;
  let errors = 0;

  for (const visit of visits) {
    if (coveredIds.has(String(visit.id))) continue;
    const linkedEstId = resolveLinkedEstimateId(visit, parentById);
    if (linkedEstId && committedEstIds.has(linkedEstId)) continue;
    try {
      const status = await processVisitPriceFix(visit, {
        estByCust, invByCust, serviceIndex, parentById, tierDiscounts, database, runId, dryRun,
      });
      if (status === 'created') created += 1;
      else if (status === 'would_create') wouldCreate += 1;
      else if (status === 'duplicate') duplicates += 1;
    } catch (err) {
      errors += 1;
      logger.warn(`[integrity-phase3] price-fix scan error for visit ${visit.id}: ${err.message}`);
    }
  }

  return { created, would_create: wouldCreate, duplicates, errors, scanned: visits.length };
}

async function runIntegrityPhase3Scan({ runId = null, database = db, now = new Date(), dryRun = false } = {}) {
  if (!live()) return { skipped: 'gate_off', created: 0, would_create: 0, duplicates: 0, errors: 0, scanned: 0 };
  const { raiseTierBadgeBells } = require('../account-integrity-tier-button');
  const [priceFix, tierBells] = await Promise.all([
    scanBasePriceFixProposals({ runId, database, now, dryRun }),
    raiseTierBadgeBells({ database, now, dryRun }),
  ]);
  return {
    dry_run: Boolean(dryRun),
    scanned: priceFix.scanned || 0,
    created: priceFix.created,
    would_create: priceFix.would_create || 0,
    duplicates: priceFix.duplicates,
    errors: priceFix.errors,
    price_fix: priceFix,
    tier_bells: tierBells,
  };
}

const VISIT_LOCK_COLUMNS = [
  'id', 'customer_id', 'property_id', 'service_id', 'service_type', 'service_key_snapshot',
  'source_estimate_id', 'recurring_parent_id', 'is_recurring', 'recurring_pattern', 'scheduled_date', 'window_start', 'status',
  'service_address_line1', 'service_address_line2', 'service_address_city', 'service_address_zip',
  'estimated_price', 'primary_line_price',
  'line_discount_id', 'line_discount_type', 'line_discount_name', 'line_discount_amount', 'line_discount_dollars',
  'discount_id', 'discount_type', 'discount_name', 'discount_amount', 'discount_dollars',
  'is_callback', 'followup_included', 'prepaid_method', 'prepaid_at', 'prepaid_amount', 'annual_prepay_term_id',
];
const CUSTOMER_LOCK_COLUMNS = [
  'id', 'active', 'deleted_at', 'churned_at', 'billing_mode', 'waveguard_tier', 'monthly_rate',
  'address_line1', 'address_line2', 'city', 'zip',
];
const PARENT_LOCK_COLUMNS = [
  'id', 'customer_id', 'property_id', 'service_id', 'service_key_snapshot',
  'source_estimate_id', 'service_address_line1', 'service_address_line2',
  'service_address_city', 'service_address_zip',
];
const ESTIMATE_LOCK_COLUMNS = [
  'id', 'customer_id', 'property_id', 'status', 'address', 'estimate_data',
  'monthly_total', 'annual_total', 'onetime_total', 'waveguard_tier',
];
const INVOICE_LOCK_COLUMNS = [
  'id', 'customer_id', 'status', 'archived_at', 'line_items', 'discount_amount', 'subtotal', 'total',
  'scheduled_service_id', 'service_record_id',
];
const SOURCE_VISIT_LOCK_COLUMNS = [
  'id', 'customer_id', 'property_id', 'service_id', 'service_key_snapshot', 'service_type',
  'recurring_pattern', 'is_recurring', 'service_address_line1', 'service_address_line2',
  'service_address_city', 'service_address_zip',
];

async function lockRowNoWait(trx, { table, id, lockMode = 'forUpdate', columns }) {
  try {
    const exec = (conn) => conn(table)
      .where({ id })
      [lockMode]()
      .noWait()
      .first(...columns);
    return typeof trx.transaction === 'function'
      ? await trx.transaction((sp) => exec(sp))
      : await exec(trx);
  } catch (err) {
    if (err && err.code === '55P03') return { __locked: true };
    throw err;
  }
}

async function revalidateLockedEstimateProof(trx, { proofId, visit, serviceIndex, addr, targetPrice, tierDiscounts = null }) {
  const lockedEst = await lockRowNoWait(trx, {
    table: 'estimates',
    id: proofId,
    lockMode: 'forShare',
    columns: ESTIMATE_LOCK_COLUMNS,
  });
  if (lockedEst?.__locked) return 'skipped';
  if (!lockedEst || String(lockedEst.status || '').toLowerCase() !== 'accepted') return 'stale';
  if (String(lockedEst.customer_id) !== String(visit.customer_id) || !propertyMatches(visit, lockedEst, addr)) {
    return 'stale';
  }
  const rechecked = acceptedEstimateProof(lockedEst, visit, serviceIndex, tierDiscounts);
  if (!rechecked || rechecked.blocked || Math.round(money(rechecked.amount) * 100) !== Math.round(targetPrice * 100)) {
    return 'stale';
  }
  return 'valid';
}

async function loadLockedInvoiceSourceVisit(trx, lockedInv) {
  let sourceVisitId = lockedInv.scheduled_service_id || null;
  if (!sourceVisitId && lockedInv.service_record_id) {
    const lockedRecord = await lockRowNoWait(trx, {
      table: 'service_records',
      id: lockedInv.service_record_id,
      lockMode: 'forShare',
      columns: ['id', 'scheduled_service_id'],
    });
    if (lockedRecord?.__locked) return { __locked: true };
    sourceVisitId = lockedRecord?.scheduled_service_id || null;
  }
  if (!sourceVisitId) return null;
  return lockRowNoWait(trx, {
    table: 'scheduled_services',
    id: sourceVisitId,
    lockMode: 'forShare',
    columns: SOURCE_VISIT_LOCK_COLUMNS,
  });
}

function buildLiveInvoiceFromLockedSource(lockedInv, lockedSrc, serviceIndex) {
  const catalogSvc = lockedSrc.service_id
    ? (serviceIndex?.rows || []).find((r) => String(r.id) === String(lockedSrc.service_id))
    : null;
  const optStr = (v) => v || null;
  return {
    ...lockedInv,
    property_id: lockedSrc.property_id ?? null,
    src_address_line1: optStr(lockedSrc.service_address_line1),
    src_address_line2: optStr(lockedSrc.service_address_line2),
    src_address_city: optStr(lockedSrc.service_address_city),
    src_address_zip: optStr(lockedSrc.service_address_zip),
    src_service_key: optStr(lockedSrc.service_key_snapshot),
    src_catalog_service_key: optStr(catalogSvc?.service_key),
    src_service_type: optStr(lockedSrc.service_type),
    src_recurring_pattern: optStr(lockedSrc.recurring_pattern),
    src_is_recurring: lockedSrc.is_recurring ?? null,
  };
}

async function revalidateLockedInvoiceProof(trx, { resolved, visit, serviceIndex, addr, targetPrice }) {
  const lockedInv = await lockRowNoWait(trx, {
    table: 'invoices',
    id: resolved.proofId,
    lockMode: 'forShare',
    columns: INVOICE_LOCK_COLUMNS,
  });
  if (lockedInv?.__locked) return 'skipped';
  if (!lockedInv || lockedInv.archived_at || String(lockedInv.status || '').toLowerCase() !== 'paid') return 'stale';
  if (String(lockedInv.customer_id) !== String(visit.customer_id)) return 'stale';
  const lockedSrc = await loadLockedInvoiceSourceVisit(trx, lockedInv);
  if (lockedSrc?.__locked) return 'skipped';
  if (!lockedSrc || String(lockedSrc.customer_id) !== String(visit.customer_id)) return 'stale';
  const liveInv = buildLiveInvoiceFromLockedSource(lockedInv, lockedSrc, serviceIndex);
  if (!invoiceMatchesVisitProperty(visit, liveInv, addr)) return 'stale';
  const rechecked = extractInvoiceProof(liveInv, visit, serviceIndex);
  if (!rechecked || Math.round(money(rechecked.amount) * 100) !== Math.round(targetPrice * 100)) {
    return 'stale';
  }
  return 'valid';
}

async function lockAndRevalidateResolvedProof(trx, { resolved, visit, serviceIndex, addr, targetPrice, tierDiscounts = null }) {
  if (resolved.proof.proof_source === 'accepted_estimate') {
    return revalidateLockedEstimateProof(trx, {
      proofId: resolved.proofId,
      visit,
      serviceIndex,
      addr,
      targetPrice,
      tierDiscounts,
    });
  }
  if (resolved.proof.proof_source === 'prior_paid_invoice') {
    return revalidateLockedInvoiceProof(trx, { resolved, visit, serviceIndex, addr, targetPrice });
  }
  return 'stale';
}

async function markProposalOutcome(trx, { proposal, status, reviewerId }) {
  return trx('data_hygiene_proposals')
    .where({ id: proposal.id })
    .update({
      status,
      reviewer_id: reviewerId,
      reviewed_via: 'ui',
      reviewed_at: trx.fn.now(),
      ...(status === 'approved' ? { applied_at: trx.fn.now() } : {}),
      updated_at: trx.fn.now(),
    })
    .returning('*');
}

function isVisitBasicEligible(visit, proposal, expectedCurrent, today) {
  if (!visit || String(visit.customer_id) !== String(proposal.scope_id)) return false;
  if (visit.is_callback || visit.followup_included || isCustomCadenceVisit(visit)) return false;
  if (visitPriceDecisionRecorded(visit)) return false;
  if (hasAuthoritativeZeroPrice(visit.estimated_price, visit.primary_line_price)) return false;
  const scheduled = dateYmd(visit.scheduled_date);
  if (!scheduled || scheduled < today) return false;
  if (TERMINAL_VISIT_STATUSES.includes(String(visit.status || '').toLowerCase())) return false;
  if (visit.prepaid_at || visit.annual_prepay_term_id || Number(visit.prepaid_amount) > 0) return false;
  const livePrice = money(visit.estimated_price);
  return expectedCurrent == null ? livePrice == null : livePrice === expectedCurrent;
}

function isCustomerEligibleForPriceFix(customer) {
  if (!customer || customer.active === false || customer.deleted_at || customer.churned_at) return false;
  return !isVisitMonthlyLane(customer);
}

function isRecordedProofStillLive(evidence, estimates, invoices) {
  if (!evidence?.proof_id) return true;
  if (evidence.proof_source === 'accepted_estimate') {
    return (estimates || []).some((e) => String(e.id) === String(evidence.proof_id));
  }
  if (evidence.proof_source === 'prior_paid_invoice') {
    return (invoices || []).some((i) => String(i.id) === String(evidence.proof_id));
  }
  return true;
}

async function fetchPriceProofBundleUnderLock(trx, visit) {
  const [catalog, estimates, paidInvoices, parentRow] = await Promise.all([
    trx('services').select(
      'id', 'service_key', 'name', 'short_name', 'category',
      'billing_type', 'frequency', 'visits_per_year', 'default_duration_minutes',
    ),
    trx('estimates')
      .where({ customer_id: visit.customer_id, status: 'accepted' })
      .orderByRaw('COALESCE(accepted_at, created_at) DESC NULLS LAST')
      .orderByRaw('created_at DESC NULLS LAST')
      .orderBy('id', 'desc')
      .select('id', 'customer_id', 'property_id', 'address', 'estimate_data', 'monthly_total', 'annual_total', 'onetime_total', 'waveguard_tier', 'accepted_at', 'created_at'),
    trx('invoices as pi')
      .leftJoin('service_records as psr', 'psr.id', 'pi.service_record_id')
      .leftJoin('scheduled_services as pss', function joinPaidSourceVisit() {
        this.on('pss.id', '=', trx.raw('COALESCE(pi.scheduled_service_id, psr.scheduled_service_id)'));
      })
      .leftJoin('services as psvc', 'psvc.id', 'pss.service_id')
      .where({ 'pi.customer_id': visit.customer_id, 'pi.status': 'paid' })
      .whereNull('pi.archived_at')
      .orderByRaw("COALESCE((pi.service_date::timestamp AT TIME ZONE 'America/New_York'), (pss.scheduled_date::timestamp AT TIME ZONE 'America/New_York'), pi.created_at) DESC NULLS LAST")
      .orderByRaw('pi.created_at DESC NULLS LAST')
      .orderBy('pi.id', 'desc')
      .select(
        'pi.id', 'pi.customer_id', 'pi.line_items', 'pi.discount_amount', 'pi.subtotal', 'pi.total',
        'pi.service_date', 'pi.created_at',
        'pss.scheduled_date as src_scheduled_date',
        'pss.property_id as property_id',
        'pss.service_address_line1 as src_address_line1',
        'pss.service_address_line2 as src_address_line2',
        'pss.service_address_city as src_address_city',
        'pss.service_address_zip as src_address_zip',
        'pss.service_key_snapshot as src_service_key',
        'psvc.service_key as src_catalog_service_key',
        'pss.service_type as src_service_type',
        'pss.recurring_pattern as src_recurring_pattern',
        'pss.is_recurring as src_is_recurring',
      ),
    !visit.source_estimate_id && visit.recurring_parent_id
      ? lockRowNoWait(trx, {
        table: 'scheduled_services',
        id: visit.recurring_parent_id,
        lockMode: 'forShare',
        columns: PARENT_LOCK_COLUMNS,
      })
      : null,
  ]);
  if (parentRow?.__locked) {
    return { catalog: catalog || [], estimates, paidInvoices, parentById: new Map(), parentLocked: true };
  }
  const parentById = parentRow ? new Map([[String(parentRow.id), parentRow]]) : new Map();
  return { catalog: catalog || [], estimates, paidInvoices, parentById, parentLocked: false };
}

async function lockLinkedParentEstimateId(trx, visit) {
  if (!visit) return { estimateId: null, locked: false };
  if (visit.source_estimate_id) return { estimateId: String(visit.source_estimate_id), locked: false };
  if (!visit.recurring_parent_id) return { estimateId: null, locked: false };
  const parentRow = await lockRowNoWait(trx, {
    table: 'scheduled_services',
    id: visit.recurring_parent_id,
    lockMode: 'forShare',
    columns: PARENT_LOCK_COLUMNS,
  });
  if (parentRow?.__locked) return { estimateId: null, locked: true };
  const parentById = parentRow ? new Map([[String(parentRow.id), parentRow]]) : new Map();
  return { estimateId: resolveLinkedEstimateId(visit, parentById), locked: false };
}

async function checkVisitCommitmentsUnderLock(trx, visit) {
  const { findCompletingCardRequestVisitId, findEstimateScopedCommitment } = require('../../routes/admin-schedule');
  try {
    const [existingInvoice, paidAddon, coveredIds, completingCardVisitId, estCommitReason] = await Promise.all([
      trx('invoices as inv')
        .leftJoin('service_records as sr', 'sr.id', 'inv.service_record_id')
        .whereRaw('COALESCE(inv.scheduled_service_id, sr.scheduled_service_id) = ?', [visit.id])
        .whereNot('inv.status', 'void')
        .whereNull('inv.archived_at')
        .first('inv.id'),
      trx('scheduled_service_addons')
        .where({ scheduled_service_id: visit.id })
        .whereRaw('(COALESCE(estimated_price, 0) > 0 OR COALESCE(base_price, 0) > 0)')
        .first('id'),
      findCoveredVisitIds(trx, [visit]),
      findCompletingCardRequestVisitId(trx, [visit.id]),
      findEstimateScopedCommitment(trx, visit.source_estimate_id),
    ]);
    if (existingInvoice || paidAddon || coveredIds.has(String(visit.id)) || estCommitReason) return 'stale';
    if (completingCardVisitId) return 'skipped';
    return 'valid';
  } catch (err) {
    if (err?.code === 'VISIT_BUSY_RETRY') return 'skipped';
    throw err;
  }
}

async function isParentEstimateCommitted(trx, visit, parentById) {
  const linkedEstId = resolveLinkedEstimateId(visit, parentById);
  if (!linkedEstId || String(linkedEstId) === String(visit.source_estimate_id || '')) return 'valid';
  const { findEstimateScopedCommitment } = require('../../routes/admin-schedule');
  try {
    return (await findEstimateScopedCommitment(trx, linkedEstId)) ? 'stale' : 'valid';
  } catch (err) {
    if (err?.code === 'VISIT_BUSY_RETRY') return 'skipped';
    throw err;
  }
}

function evidenceMatchesResolvedProof(evidence, resolved, targetPrice) {
  if (!resolved || Math.round(money(resolved.proof.amount) * 100) !== Math.round(targetPrice * 100)) {
    return false;
  }
  if (evidence.proof_source && resolved.proof.proof_source !== evidence.proof_source) return false;
  if (evidence.proof_id && String(resolved.proofId) !== String(evidence.proof_id)) return false;
  return true;
}

async function isPriceFixStillValidUnderLock(trx, visit, proposal, expectedCurrent, targetPrice, today, lockedCustomer = null) {
  if (!isVisitBasicEligible(visit, proposal, expectedCurrent, today)) return 'stale';
  const customer = lockedCustomer || await lockRowNoWait(trx, {
    table: 'customers',
    id: visit.customer_id,
    lockMode: 'forShare',
    columns: CUSTOMER_LOCK_COLUMNS,
  });
  if (customer?.__locked) return 'skipped';
  if (!isCustomerEligibleForPriceFix(customer)) return 'stale';

  const commitState = await checkVisitCommitmentsUnderLock(trx, visit);
  if (commitState !== 'valid') return commitState;

  const { catalog, estimates, paidInvoices, parentById, parentLocked } = await fetchPriceProofBundleUnderLock(trx, visit);
  if (parentLocked) return 'skipped';
  const parentEstState = await isParentEstimateCommitted(trx, visit, parentById);
  if (parentEstState !== 'valid') return parentEstState;

  const evidence = parseJson(proposal.evidence, {});
  if (!isRecordedProofStillLive(evidence, estimates, paidInvoices)) return 'stale';
  const tierDiscounts = await safeLoadTierDiscounts(trx, { forShare: true });
  const { indexServicesForSchedule } = require('../../routes/admin-customers')._private;
  const visitWithKey = buildLockedVisitForProof(visit, catalog, customer);
  const addr = customerAddressForVisit(visit, customer);
  const serviceIndex = indexServicesForSchedule(catalog);
  const resolved = resolveVisitPriceProof(
    visitWithKey,
    buildVisitIndexByCustomer(estimates || []),
    buildVisitIndexByCustomer(paidInvoices || []),
    serviceIndex,
    { parentById, customerAddr: addr, tierDiscounts },
  );
  if (!evidenceMatchesResolvedProof(evidence, resolved, targetPrice)) return 'stale';
  return lockAndRevalidateResolvedProof(trx, {
    resolved,
    visit: visitWithKey,
    serviceIndex,
    addr,
    targetPrice,
    tierDiscounts,
  });
}

async function applyIntegrityPriceFixProposal({ trx, proposal, reviewerId, now = new Date() }) {
  if (!live()) {
    const err = new Error('Integrity Phase 3 proposals are turned off');
    err.status = 409;
    throw err;
  }
  const targetPrice = money(parseJson(proposal.proposed_value, proposal.proposed_value));
  const expectedCurrent = money(parseJson(proposal.current_value, proposal.current_value));
  if (!(targetPrice > 0) || !proposal.resource_id) {
    const [staleRow] = await markProposalOutcome(trx, { proposal, status: 'stale', reviewerId });
    return { outcome: 'stale', proposal: staleRow };
  }

  const { tryAcquireScheduledInvoiceMintLock } = require('../scheduled-invoice-mint');
  if (!(await tryAcquireScheduledInvoiceMintLock(trx, proposal.resource_id))) {
    return { outcome: 'skipped', proposal };
  }

  const customer = proposal.scope_id
    ? await lockRowNoWait(trx, {
      table: 'customers',
      id: proposal.scope_id,
      lockMode: 'forShare',
      columns: CUSTOMER_LOCK_COLUMNS,
    })
    : null;
  if (customer && customer.__locked) return { outcome: 'skipped', proposal };

  const visit = await lockRowNoWait(trx, {
    table: 'scheduled_services',
    id: proposal.resource_id,
    lockMode: 'forUpdate',
    columns: VISIT_LOCK_COLUMNS,
  });
  if (visit && visit.__locked) return { outcome: 'skipped', proposal };

  const livePrice = visit ? money(visit.estimated_price) : null;
  const validationState = await isPriceFixStillValidUnderLock(
    trx,
    visit,
    proposal,
    expectedCurrent,
    targetPrice,
    etDateString(now),
    customer,
  );
  if (validationState === 'skipped') return { outcome: 'skipped', proposal };
  if (validationState !== 'valid') {
    const [staleRow] = await markProposalOutcome(trx, { proposal, status: 'stale', reviewerId });
    return { outcome: 'stale', proposal: staleRow };
  }

  await trx('scheduled_services')
    .where({ id: visit.id })
    .update({ estimated_price: targetPrice, updated_at: trx.fn.now() });

  await auditHygieneProposalApply({
    trx,
    proposal_id: proposal.id,
    rule_id: proposal.rule_id,
    rule_version: proposal.rule_version,
    source: proposal.source,
    field: proposal.field,
    resource_type: proposal.resource_type,
    resource_id: visit.id,
    scope_type: proposal.scope_type,
    scope_id: proposal.scope_id,
    before_redacted: livePrice,
    after_redacted: targetPrice,
    reviewer_id: reviewerId,
    reviewed_via: 'ui',
    is_sensitive: false,
  });

  const [approvedRow] = await markProposalOutcome(trx, { proposal, status: 'approved', reviewerId });
  return { outcome: 'applied', proposal: approvedRow };
}

module.exports = {
  RULE_PRICE_FIX,
  PENNY_ROUNDING_TOLERANCE_CENTS,
  INTEGRITY_PHASE3_RULES,
  live,
  canApplyIntegrityPhase3,
  extractBasePriceFromEstimate,
  extractBasePriceFromInvoice,
  extractProvenBasePrice,
  serviceFamilyOf,
  lockLinkedParentEstimateId,
  processVisitPriceFix,
  scanBasePriceFixProposals,
  runIntegrityPhase3Scan,
  applyIntegrityPriceFixProposal,
  _private: {
    acceptedEstimateProof,
    resolveTierUpgradedEstimateAmount,
  },
};
