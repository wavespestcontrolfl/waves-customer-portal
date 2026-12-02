'use strict';

// Account Integrity Phase 3 — portal-native proposal scanner and guarded appliers
// (GATE_INTEGRITY_PROPOSAL_BUTTONS, $0/mo, zero immediate customer messages).
//   1. RULE_PRICE_FIX: explicit-dollar base-price fix on unbilled upcoming visits
//      from saved accepted estimates or prior paid invoice subtotals (stripping $99
//      setup fees and 2.9% card surcharges; never net/(1-rate) division).
//   2. RULE_RECURRING_SLOT: drive-checked recurring slot booking with no booking
//      confirmation text (sendConfirmation: false; booked visits keep standard
//      72h/24h reminders per 2026-08-17 ruling; excludes paused/held/stopped/no-SMS plans).

const db = require('../../models/db');
const logger = require('../logger');
const { etDateString, addETDays, parseETDateTime, etParts } = require('../../utils/datetime-et');
const { auditHygieneProposalApply } = require('../audit-log');
const { upsertProposal } = require('./proposal-store');
const { hasAuthoritativeZeroPrice, resolveBillingLane } = require('../billing-lane');
const { visitPriceDecisionRecorded } = require('../completion-pricing');
const { isCommercialAccount } = require('../self-booking-plan-sync');
const { copyStampedServiceAddressFields, recurringServiceAddress } = require('../booking/visit-financial-stamps');

const RULE_PRICE_FIX = 'integrity.visit_base_price_fix';
const RULE_RECURRING_SLOT = 'integrity.recurring_slot_book';
const RULE_VERSION = 'v1';
const PHASE3_SOURCE = 'cross-record-backfill';
const INTEGRITY_PHASE3_RULES = new Set([RULE_PRICE_FIX, RULE_RECURRING_SLOT]);

const TERMINAL_VISIT_STATUSES = ['cancelled', 'canceled', 'skipped', 'no_show', 'rescheduled', 'completed'];
const INACTIVE_STAGES = new Set(['churned', 'past_customer', 'dormant', 'lost', 'cancelled']);
const FINITE_SERVICE_RE = /roach|flea|bed_?bug|trapping|wildlife|one_time|exclusion|inspection/i;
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
  if (!value) return null;
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  const s = String(value).slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null;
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
  [/\bbi[-\s_]?monthly\b|every\s*other\s*month|every\s*(?:2|two)\s*months|6x/i, 'bimonthly'],
  [/\bsemi[-\s_]?annual\b|\bbi[-\s_]?annual\b|every\s*6\s*months|twice\s*yearly|2x/i, 'semiannual'],
  [/\btri[-\s_]?annual\b|3x/i, 'triannual'],
  [/\bbi[-\s_]?weekly\b|every\s*(?:2|two)\s*weeks/i, 'biweekly'],
  [/every[_\s]*6[_\s]*weeks|lawn[_\s]*rounds|9x/i, 'every_6_weeks'],
  [/seasonal[_\s]*feb[_\s]*oct|feb.*oct/i, 'seasonal_feb_oct'],
  [/one[\s_-]?time|\bsingle\b/i, 'one_time'],
  [/monthly_nth_weekday|monthlynthweekday|\bmonthly\b|every\s*month|12x/i, 'monthly'],
  [/\bquarterly\b|every\s*quarter|every\s*(?:3|three)\s*months|4x/i, 'quarterly'],
  [/\bannual\b|\byearly\b|1x/i, 'annual'],
  [/\bweekly\b|every\s*week/i, 'weekly'],
  [/\bcustom\b/i, 'custom'],
];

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
  if (fromPattern) return fromPattern;
  const fromText = matchCadenceText(text);
  if (fromText) return fromText;
  if (isRecurring === false) return 'one_time';
  return null;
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
  const sKey = firstPresent(item, ['service_key', 'serviceKey', 'service']);
  const label = firstPresent(item, ['service_type', 'serviceType', 'name', 'displayName', 'label', 'description']) || '';
  const family = serviceFamilyOf(sKey, label);
  const pat = firstPresent(item, ['recurring_pattern', 'recurringPattern', 'frequency', 'frequencyKey', 'frequency_key', 'interval']);
  const cadence = cadenceOf(`${sKey || ''} ${label}`, pat, item.is_recurring) || fallbackCadence(fallbackSource, family);
  return { family, cadence, serviceKey: sKey ? String(sKey).trim().toLowerCase() : null };
}

function identityMatchesTarget(candidate, target) {
  if (!target?.family || !target?.cadence) return false;
  if (candidate.family !== target.family) return false;
  if (!candidate.cadence || candidate.cadence !== target.cadence) return false;
  if (target.serviceKey && candidate.serviceKey && target.serviceKey !== candidate.serviceKey) {
    return false;
  }
  return true;
}

function extractBasePriceFromEstimate(estimateItems = [], target) {
  if (!Array.isArray(estimateItems) || !estimateItems.length || !target?.family || !target?.cadence) return null;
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
    const price = firstPositiveNumber(
      item.perTreatment,
      item.perVisit,
      item.per_visit_price,
      item.perApplicationPrice,
      item.per_application_price,
      item.perApp,
      item.pa,
      item.recurring_price,
      item.recurringPrice,
      item.price,
      item.unitPrice,
      item.unit_price,
      item.amount,
    );
    if (price != null) matches.push(money(price));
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

function invoiceLineAmount(item = {}) {
  if (item.quantity != null && item.quantity !== '') {
    const qty = Number(item.quantity);
    if (!Number.isFinite(qty) || qty !== 1) return null;
  }
  const unitAmt = firstPositiveNumber(item.unitPrice, item.unit_price);
  const lineAmt = firstPositiveNumber(item.amount, item.price);
  if (unitAmt != null && lineAmt != null && Math.abs(unitAmt - lineAmt) >= 0.01) {
    return null;
  }
  return lineAmt ?? unitAmt ?? null;
}

function lineHasDiscountOrCredit(item, flags) {
  if (flags.isDiscount) return true;
  if (Number(item.discount) > 0 || Number(item.discount_dollars) > 0 || Number(item.discountAmount) > 0 || Number(item.discount_amount) > 0) {
    return true;
  }
  return [item.amount, item.price, item.unitPrice, item.unit_price].some((v) => v != null && Number(v) < 0);
}

function extractBasePriceFromInvoice(invoiceLineItems = [], target, invoiceSourceContext = null) {
  if (!Array.isArray(invoiceLineItems) || !invoiceLineItems.length || !target?.family || !target?.cadence) return null;
  let strippedSetupFee = false;
  let strippedCardFee = false;
  const remaining = [];
  for (const item of invoiceLineItems) {
    if (!item || typeof item !== 'object') continue;
    const flags = isFeeOrAdjustmentLine(item);
    if (lineHasDiscountOrCredit(item, flags)) return null;
    strippedSetupFee = strippedSetupFee || flags.isSetup;
    strippedCardFee = strippedCardFee || flags.isCardFee;
    if (flags.skip) continue;
    const lineAmt = invoiceLineAmount(item);
    if (lineAmt != null) remaining.push({ item, amount: money(lineAmt) });
  }
  const matched = remaining.filter((entry) => identityMatchesTarget(lineIdentity(entry.item, invoiceSourceContext), target));
  if (matched.length !== 1 || !(matched[0].amount > 0)) return null;
  return {
    amount: matched[0].amount,
    proof_source: 'prior_paid_invoice',
    stripped_setup_fee: strippedSetupFee,
    stripped_card_fee: strippedCardFee,
  };
}

function extractProvenBasePrice({
  estimateItems = null,
  invoiceLineItems = null,
  serviceKey = null,
  serviceType = null,
  recurringPattern = null,
  isRecurring = null,
  invoiceSourceContext = null,
} = {}) {
  const family = serviceFamilyOf(serviceKey, serviceType);
  const cadence = cadenceOf(`${serviceKey || ''} ${serviceType || ''}`, recurringPattern, isRecurring);
  if (!family || !cadence) return null;
  const target = {
    family,
    cadence,
    serviceKey: serviceKey ? String(serviceKey).trim().toLowerCase() : null,
  };
  const fromEstimate = extractBasePriceFromEstimate(estimateItems, target);
  if (fromEstimate) return fromEstimate;
  return extractBasePriceFromInvoice(invoiceLineItems, target, invoiceSourceContext);
}

function getEstimateItems(estimate) {
  if (!estimate) return [];
  const { recurringServicesFromEstimateData } = require('../estimate-converter');
  const parsed = parseJson(estimate.estimate_data, {});
  const list = recurringServicesFromEstimateData(parsed || {});
  if (Array.isArray(list) && list.length) return list;
  return Array.isArray(parsed?.services) ? parsed.services : [];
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

function evidenceMatchesProperty(recordPropId, visit, custProps = []) {
  if (visit.property_id != null) {
    return recordPropId != null && String(recordPropId) === String(visit.property_id);
  }
  if (custProps.length > 1) return false;
  if (custProps.length === 1) {
    return recordPropId == null || String(recordPropId) === String(custProps[0].id);
  }
  return recordPropId == null;
}

function linkedEstimateAllowed(linkedEst, visit, custProps = []) {
  if (!linkedEst) return false;
  if (visit.property_id != null && linkedEst.property_id != null) {
    return String(linkedEst.property_id) === String(visit.property_id);
  }
  return visit.property_id == null || linkedEst.property_id == null || custProps.length <= 1;
}

function resolveVisitPriceProof(visit, estByCust, invByCust, propsByCust = new Map()) {
  const custKey = String(visit.customer_id);
  const custEsts = estByCust.get(custKey) || [];
  const custProps = propsByCust.get(custKey) || [];
  const serviceKey = visit.service_key || visit.service_key_snapshot;

  const estPool = visit.source_estimate_id
    ? custEsts.filter((e) => String(e.id) === String(visit.source_estimate_id) && linkedEstimateAllowed(e, visit, custProps))
    : custEsts.filter((e) => evidenceMatchesProperty(e.property_id, visit, custProps));

  for (const est of estPool) {
    const estProof = extractProvenBasePrice({
      estimateItems: getEstimateItems(est),
      serviceKey,
      serviceType: visit.service_type,
      recurringPattern: visit.recurring_pattern,
      isRecurring: visit.is_recurring,
    });
    if (estProof) return { proof: estProof, proofId: est.id };
  }

  for (const inv of invByCust.get(custKey) || []) {
    if (!evidenceMatchesProperty(inv.property_id, visit, custProps)) continue;
    const proof = extractProvenBasePrice({
      invoiceLineItems: parseJson(inv.line_items, []),
      serviceKey,
      serviceType: visit.service_type,
      recurringPattern: visit.recurring_pattern,
      isRecurring: visit.is_recurring,
      invoiceSourceContext: {
        serviceKey: inv.src_service_key || null,
        serviceType: inv.src_service_type || null,
        recurringPattern: inv.src_recurring_pattern || null,
        isRecurring: inv.src_is_recurring ?? null,
      },
    });
    if (proof) return { proof, proofId: inv.id };
  }
  return null;
}

function isVisitMonthlyLane(row) {
  if (!row) return true;
  if (String(row.billing_mode || '').toLowerCase() === 'monthly') return true;
  return resolveBillingLane(row).mode === 'monthly_membership';
}

async function processVisitPriceFix(visit, { estByCust, invByCust, propsByCust, database, runId }) {
  if (visitPriceDecisionRecorded(visit)) return 'skip';
  if (hasAuthoritativeZeroPrice(visit.estimated_price, visit.primary_line_price)) return 'skip';
  if (isVisitMonthlyLane(visit)) return 'skip';
  const resolved = resolveVisitPriceProof(visit, estByCust, invByCust, propsByCust);
  if (!resolved || !(resolved.proof.amount > 0)) return 'skip';
  const currentPrice = money(visit.estimated_price);
  if (currentPrice != null && Math.abs(currentPrice - resolved.proof.amount) < 0.01) return 'skip';

  const res = await upsertProposal({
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
  }, { trx: database, run_id: runId });

  return res.inserted ? 'created' : 'duplicate';
}

async function scanBasePriceFixProposals({ runId = null, database = db, now = new Date() } = {}) {
  if (!live()) return { created: 0, duplicates: 0, errors: 0, scanned: 0 };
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
      's.scheduled_date',
      's.service_type',
      's.service_key_snapshot',
      's.source_estimate_id',
      's.is_recurring',
      's.recurring_pattern',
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
      'c.billing_mode',
      'c.waveguard_tier',
      'c.monthly_rate',
    );

  if (!Array.isArray(visits) || !visits.length) return { created: 0, duplicates: 0, errors: 0, scanned: 0 };

  const custIds = [...new Set(visits.map((v) => String(v.customer_id)))];
  const [estimates, paidInvoices, activeProps] = await Promise.all([
    database('estimates')
      .whereIn('customer_id', custIds)
      .where('status', 'accepted')
      .orderBy('accepted_at', 'desc')
      .orderBy('created_at', 'desc')
      .select('id', 'customer_id', 'property_id', 'estimate_data'),
    database('invoices as pi')
      .leftJoin('service_records as psr', 'psr.id', 'pi.service_record_id')
      .leftJoin('scheduled_services as pss', function joinSourceVisit() {
        this.on('pss.id', '=', database.raw('COALESCE(pi.scheduled_service_id, psr.scheduled_service_id)'));
      })
      .whereIn('pi.customer_id', custIds)
      .where('pi.status', 'paid')
      .whereNull('pi.archived_at')
      .orderBy('pi.paid_at', 'desc')
      .orderBy('pi.created_at', 'desc')
      .select(
        'pi.id', 'pi.customer_id', 'pi.line_items',
        'pss.property_id as property_id',
        'pss.service_key_snapshot as src_service_key',
        'pss.service_type as src_service_type',
        'pss.recurring_pattern as src_recurring_pattern',
        'pss.is_recurring as src_is_recurring',
      ),
    database('customer_properties')
      .whereIn('customer_id', custIds)
      .where({ active: true })
      .select('id', 'customer_id'),
  ]);

  const estByCust = buildVisitIndexByCustomer(estimates || []);
  const invByCust = buildVisitIndexByCustomer(paidInvoices || []);
  const propsByCust = buildVisitIndexByCustomer(activeProps || []);

  let created = 0;
  let duplicates = 0;
  let errors = 0;

  for (const visit of visits) {
    try {
      const status = await processVisitPriceFix(visit, { estByCust, invByCust, propsByCust, database, runId });
      if (status === 'created') created += 1;
      else if (status === 'duplicate') duplicates += 1;
    } catch (err) {
      errors += 1;
      logger.warn(`[integrity-phase3] price-fix scan error for visit ${visit.id}: ${err.message}`);
    }
  }

  return { created, duplicates, errors, scanned: visits.length };
}

function resolvePlacedPattern(raw, seeder) {
  const clean = String(raw || '').trim().toLowerCase();
  if (!clean) return null;
  const pattern = seeder.schedulerPlacesPattern(clean) ? clean : seeder.normalizeRecurringPattern(clean);
  return pattern && seeder.schedulerPlacesPattern(pattern) ? pattern : null;
}

function isWeekendDate(dateStr) {
  const safe = dateYmd(dateStr);
  if (!safe) return false;
  const d = parseETDateTime(`${safe}T12:00`);
  if (Number.isNaN(d.getTime())) return false;
  const { dayOfWeek } = etParts(d);
  return dayOfWeek === 0 || dayOfWeek === 6;
}

function parseValidCoords(rawLat, rawLng) {
  if (rawLat == null || rawLat === '' || rawLng == null || rawLng === '') return null;
  const lat = Number(rawLat);
  const lng = Number(rawLng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  if (lat === 0 && lng === 0) return null;
  return { lat, lng };
}

function isDateInSeason(dateStr) {
  const m = Number(String(dateStr || '').slice(5, 7));
  return m >= 2 && m <= 10;
}

function advanceSeasonalTarget({ anchorDate, rOpts, head, anchor, tomorrow, seeder }) {
  for (let i = 1; i <= 24; i += 1) {
    let candidate = seeder.nextRecurringDate(anchorDate, seeder.SEASONAL_FEB_OCT, i, rOpts);
    if (!candidate) return null;
    if (head.skip_weekends || anchor.skip_weekends) {
      candidate = seeder.shiftPastWeekend(candidate, true, head.weekend_shift || anchor.weekend_shift || 'forward');
    }
    if (isDateInSeason(candidate) && candidate >= tomorrow) return candidate;
  }
  return null;
}

function nextTargetDate(anchor, head, today) {
  const anchorDate = dateYmd(anchor?.scheduled_date);
  if (!anchorDate || !head) return null;
  const seeder = require('../recurring-appointment-seeder');
  const pattern = resolvePlacedPattern(head.recurring_pattern, seeder);
  if (!pattern) return null;

  const rOpts = seeder._internals.recurrenceOrdinalOptions(anchorDate, {
    nth: head.recurring_nth ?? anchor.recurring_nth,
    weekday: head.recurring_weekday ?? anchor.recurring_weekday,
    intervalDays: head.recurring_interval_days ?? anchor.recurring_interval_days,
    roundAnchor: head.recurring_round_anchor_date || anchor.recurring_round_anchor_date || anchorDate,
  });
  const tomorrow = etDateString(addETDays(parseETDateTime(`${today}T12:00`), 1));
  if (pattern === seeder.SEASONAL_FEB_OCT) {
    return advanceSeasonalTarget({ anchorDate, rOpts, head, anchor, tomorrow, seeder });
  }

  let target = seeder.nextRecurringDate(anchorDate, pattern, 1, rOpts);
  if (!target) return null;
  const skipWeekends = Boolean(head.skip_weekends || anchor.skip_weekends);
  if (target < tomorrow) {
    return skipWeekends ? seeder.shiftPastWeekend(tomorrow, true, 'forward') : tomorrow;
  }
  if (skipWeekends) {
    return seeder.shiftPastWeekend(target, true, head.weekend_shift || anchor.weekend_shift || 'forward');
  }
  return target;
}

function isLiveSeriesRow(row) {
  return !TERMINAL_VISIT_STATUSES.includes(String(row.status || '').toLowerCase());
}

function isPauseCancelledFuture(row, today) {
  const status = String(row.status || '').toLowerCase();
  const d = dateYmd(row.scheduled_date);
  return (status === 'cancelled' || status === 'canceled')
    && d && d >= today
    && /paus/i.test(String(row.cancellation_reason || ''));
}

function groupOngoingSeries(allRows = []) {
  const bySeries = new Map();
  for (const r of allRows) {
    if (r.is_callback || r.followup_included) continue;
    const skey = r.service_key || r.service_key_snapshot || '';
    if (FINITE_SERVICE_RE.test(`${skey} ${r.service_type || ''}`)) continue;
    const rootId = String(r.recurring_parent_id || r.id);
    if (!bySeries.has(rootId)) bySeries.set(rootId, []);
    bySeries.get(rootId).push(r);
  }
  return bySeries;
}

function seriesAnchorAndHead(srows, today) {
  if (!srows.some((r) => r.is_recurring && r.recurring_ongoing)) return null;
  if (srows.some((r) => r.held_at != null || isPauseCancelledFuture(r, today))) return null;
  const hasFuture = srows.some((r) => {
    const d = dateYmd(r.scheduled_date);
    return d && d >= today && r.status !== 'completed' && isLiveSeriesRow(r);
  });
  if (hasFuture) return null;

  const completed = srows
    .filter((r) => r.status === 'completed' && dateYmd(r.scheduled_date))
    .sort((a, b) => dateYmd(a.scheduled_date).localeCompare(dateYmd(b.scheduled_date)));
  const anchor = completed[completed.length - 1];
  if (!anchor) return null;
  const head = srows.find((r) => r.recurring_pattern) || anchor;
  return { anchor, head };
}

function firstPresent(obj, keys) {
  for (const k of keys) {
    if (obj && obj[k] != null && obj[k] !== '') return obj[k];
  }
  return null;
}

function normalizeCandidateFields(cand) {
  if (!cand || typeof cand !== 'object') return null;
  const date = firstPresent(cand, ['date', 'scheduled_date']);
  const windowStart = firstPresent(cand, ['start_time', 'window_start', 'start']);
  const windowEnd = firstPresent(cand, ['end_time', 'window_end', 'end']);
  if (!date || !windowStart || !windowEnd) return null;
  return {
    date,
    windowStart,
    windowEnd,
    technicianId: (cand.technician && cand.technician.id) ?? cand.technician_id ?? null,
    driveMinutes: firstPresent(cand, ['detour_minutes', 'total_drive_minutes', 'drive_minutes', 'travel_minutes']),
  };
}

async function firstConflictFreeCandidate(slots, database, { durationMinutes, serviceKey, seasonal = false, skipWeekends = false }) {
  const { probeMoveConflicts } = require('../rebooker');
  for (const rawCand of Array.isArray(slots) ? slots : []) {
    const cand = normalizeCandidateFields(rawCand);
    if (!cand) continue;
    if (seasonal && !isDateInSeason(cand.date)) continue;
    if (skipWeekends && isWeekendDate(cand.date)) continue;
    const conflict = await probeMoveConflicts({
      conn: database,
      target: { id: null, date: cand.date, windowStart: cand.windowStart, windowEnd: cand.windowEnd, technicianId: cand.technicianId },
      excludeServiceIds: [],
    });
    if (!conflict?.rows?.length) {
      return {
        scheduled_date: cand.date,
        window_start: cand.windowStart,
        window_end: cand.windowEnd,
        technician_id: cand.technicianId,
        drive_minutes: cand.driveMinutes,
        durationMinutes,
        serviceKey,
      };
    }
  }
  return null;
}

function effectiveSeriesAddress(head, anchor) {
  const fromAnchor = recurringServiceAddress(anchor);
  const fromHead = recurringServiceAddress(head);
  const merged = {};
  for (const [k, v] of Object.entries(fromAnchor)) {
    if (v != null && v !== '') merged[k] = v;
  }
  for (const [k, v] of Object.entries(fromHead)) {
    if (v != null && v !== '') merged[k] = v;
  }
  const headOverride = recurringServiceAddress({ recurring_template_overrides: head?.recurring_template_overrides });
  for (const [k, v] of Object.entries(headOverride)) {
    if (v !== undefined) merged[k] = v;
  }
  return merged;
}

async function pickVerifiedSlot({ anchor, head, seriesAddr, customer, targetStart, database }) {
  const rawLat = seriesAddr?.lat ?? anchor.property_lat ?? customer.lat;
  const rawLng = seriesAddr?.lng ?? anchor.property_lng ?? customer.lng;
  const coords = parseValidCoords(rawLat, rawLng);
  if (!coords) return null;

  const { findAvailableSlots } = require('../scheduling/find-time');
  const dateTo = etDateString(addETDays(parseETDateTime(`${targetStart}T12:00`), 14));
  const durationMinutes = Number(anchor.estimated_duration_minutes || anchor.default_duration_minutes || 60);
  const serviceKey = anchor.service_key || anchor.service_key_snapshot || null;

  const avail = await findAvailableSlots({
    lat: coords.lat,
    lng: coords.lng,
    durationMinutes,
    dateFrom: targetStart,
    dateTo,
    slotStepMinutes: 60,
    strictBlackout: true,
    techStartPoints: true,
    providerTravel: false,
    serviceKey,
    topN: 5,
  });

  return firstConflictFreeCandidate(avail?.slots, database, {
    durationMinutes,
    serviceKey,
    seasonal: head?.recurring_pattern === 'seasonal_feb_oct',
    skipWeekends: Boolean(head?.skip_weekends ?? anchor?.skip_weekends),
  });
}

async function processSeriesSlotProposal({ custId, rootId, srows, customer, stoppedRoots, database, runId, today }) {
  if (stoppedRoots.has(rootId)) return 'skip';
  const picked = seriesAnchorAndHead(srows, today);
  if (!picked) return 'skip';
  const { anchor, head } = picked;
  const targetStart = nextTargetDate(anchor, head, today);
  if (!targetStart) return 'skip';

  const seriesAddr = effectiveSeriesAddress(head, anchor);
  const chosen = await pickVerifiedSlot({ anchor, head, seriesAddr, customer, targetStart, database });
  if (!chosen) return 'skip';

  const res = await upsertProposal({
    rule_id: RULE_RECURRING_SLOT,
    rule_version: RULE_VERSION,
    resource_type: 'scheduled_service',
    resource_id: rootId,
    scope_type: 'customer',
    scope_id: custId,
    field: '_book_recurring_slot',
    current_value: null,
    proposed_value: {
      ...seriesAddr,
      scheduled_date: chosen.scheduled_date,
      window_start: chosen.window_start,
      window_end: chosen.window_end,
      technician_id: chosen.technician_id,
      service_id: anchor.service_id || null,
      service_key_snapshot: chosen.serviceKey,
      service_type: anchor.service_type,
      recurring_pattern: head.recurring_pattern,
      recurring_interval_days: head.recurring_interval_days || null,
      recurring_nth: head.recurring_nth ?? null,
      recurring_weekday: head.recurring_weekday ?? null,
      skip_weekends: Boolean(head.skip_weekends ?? anchor.skip_weekends),
      weekend_shift: head.weekend_shift || anchor.weekend_shift || 'forward',
      recurring_parent_id: rootId,
      recurring_ongoing: true,
      is_recurring: true,
      estimated_price: money(anchor.estimated_price),
      estimated_duration_minutes: chosen.durationMinutes,
      property_id: seriesAddr.property_id || anchor.property_id || null,
    },
    source: PHASE3_SOURCE,
    confidence: 0.98,
    tier: 'high',
    evidence: {
      send_confirmation: false,
      drive_minutes: chosen.drive_minutes,
      last_visit_id: String(anchor.id),
      last_visit_date: dateYmd(anchor.scheduled_date),
      cadence: head.recurring_pattern,
      service_family: serviceFamilyOf(chosen.serviceKey, anchor.service_type),
      evidence_source_type: 'recurring_series',
      evidence_source_id: rootId,
      auto_apply_eligible: false,
    },
  }, { trx: database, run_id: runId });

  return res.inserted ? 'created' : 'duplicate';
}

async function scanRecurringSlotProposals({ runId = null, database = db, now = new Date() } = {}) {
  if (!live()) return { created: 0, duplicates: 0, errors: 0, scanned: 0 };
  const today = etDateString(now);

  const customers = await database('customers')
    .where({ active: true })
    .whereNull('deleted_at')
    .whereNull('churned_at')
    .whereNull('service_paused_at')
    .whereRaw('COALESCE(sms_enabled, true) = true')
    .whereRaw("COALESCE(pipeline_stage, '') NOT IN ('churned','past_customer','dormant','lost','cancelled')")
    .whereRaw("LOWER(COALESCE(waveguard_tier, '')) <> 'commercial'")
    .select('id', 'first_name', 'last_name', 'lat', 'lng', 'property_type');

  const eligibleCustomers = (customers || []).filter(
    (c) => !String(c.first_name || '').toLowerCase().startsWith('shakedown')
      && String(c.property_type || '').toLowerCase() !== 'commercial',
  );
  if (!eligibleCustomers.length) return { created: 0, duplicates: 0, errors: 0, scanned: 0 };

  const custIds = eligibleCustomers.map((c) => c.id);
  const custMap = new Map(eligibleCustomers.map((c) => [String(c.id), c]));

  const [visitRows, holds, alerts] = await Promise.all([
    database('scheduled_services as s')
      .leftJoin('services as svc', 'svc.id', 's.service_id')
      .leftJoin('customer_properties as cp', 'cp.id', 's.property_id')
      .whereIn('s.customer_id', custIds)
      .select(
        's.id', 's.customer_id', 's.property_id', 's.service_id', 's.service_type',
        's.service_key_snapshot', 's.scheduled_date', 's.status', 's.is_recurring',
        's.is_callback', 's.followup_included', 's.recurring_parent_id', 's.recurring_pattern',
        's.recurring_interval_days', 's.recurring_nth', 's.recurring_weekday',
        's.recurring_round_anchor_date', 's.skip_weekends', 's.weekend_shift',
        's.recurring_ongoing', 's.estimated_price',
        's.service_address_line1', 's.service_address_line2', 's.service_address_city',
        's.service_address_state', 's.service_address_zip', 's.lat', 's.lng', 's.zone',
        's.recurring_template_overrides',
        's.estimated_duration_minutes', 's.held_at', 's.cancellation_reason',
        'svc.service_key', 'svc.default_duration_minutes',
        'cp.lat as property_lat', 'cp.lng as property_lng',
      ),
    database('plan_holds')
      .whereIn('customer_id', custIds)
      .whereNot('status', 'cancelled')
      .where('resume_on', '>', today)
      .select('customer_id'),
    database('recurring_plan_alerts')
      .whereIn('customer_id', custIds)
      .whereIn('resolved_action', ['let_lapse', 'cancel_series'])
      .select('recurring_parent_id'),
  ]);

  const heldCustomers = new Set((holds || []).map((h) => String(h.customer_id)));
  const stoppedRoots = new Set((alerts || []).map((a) => String(a.recurring_parent_id)));
  const visitsByCust = buildVisitIndexByCustomer(visitRows || []);

  let created = 0;
  let duplicates = 0;
  let errors = 0;

  for (const [custId, allRows] of visitsByCust) {
    const customer = !heldCustomers.has(custId) ? custMap.get(custId) : null;
    if (!customer) continue;
    for (const [rootId, srows] of groupOngoingSeries(allRows)) {
      try {
        const status = await processSeriesSlotProposal({
          custId, rootId, srows, customer, stoppedRoots, database, runId, today,
        });
        if (status === 'created') created += 1;
        else if (status === 'duplicate') duplicates += 1;
      } catch (err) {
        errors += 1;
        logger.warn(`[integrity-phase3] recurring-slot scan error for series ${rootId}: ${err.message}`);
      }
    }
  }

  return { created, duplicates, errors, scanned: eligibleCustomers.length };
}

async function runIntegrityPhase3Scan({ runId = null, database = db, now = new Date(), dryRun = false } = {}) {
  if (!live()) return { skipped: 'gate_off', created: 0, duplicates: 0, errors: 0 };
  if (dryRun) return { dry_run: true, created: 0, duplicates: 0, errors: 0 };
  const { raiseTierBadgeBells } = require('../account-integrity-tier-button');
  const [priceFix, slotBook, tierBells] = await Promise.all([
    scanBasePriceFixProposals({ runId, database, now }),
    scanRecurringSlotProposals({ runId, database, now }),
    raiseTierBadgeBells({ database, now }),
  ]);
  return {
    created: priceFix.created + slotBook.created,
    duplicates: priceFix.duplicates + slotBook.duplicates,
    errors: priceFix.errors + slotBook.errors,
    price_fix: priceFix,
    recurring_slot: slotBook,
    tier_bells: tierBells,
  };
}

async function lockVisitNoWait(trx, visitId) {
  try {
    const exec = (conn) => conn('scheduled_services')
      .where({ id: visitId })
      .forUpdate()
      .noWait()
      .first(
        'id', 'customer_id', 'property_id', 'service_id', 'service_type', 'service_key_snapshot',
        'source_estimate_id', 'is_recurring', 'recurring_pattern', 'scheduled_date', 'status',
        'estimated_price', 'primary_line_price',
        'line_discount_id', 'line_discount_type', 'line_discount_name', 'line_discount_amount', 'line_discount_dollars',
        'discount_id', 'discount_type', 'discount_name', 'discount_amount', 'discount_dollars',
        'is_callback', 'followup_included', 'prepaid_at', 'prepaid_amount', 'annual_prepay_term_id',
      );
    return typeof trx.transaction === 'function'
      ? await trx.transaction((sp) => exec(sp))
      : await exec(trx);
  } catch (err) {
    if (err && err.code === '55P03') return { __locked: true };
    throw err;
  }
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
  if (visit.is_callback || visit.followup_included) return false;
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
  const [svcRow, estimates, paidInvoices, activeProps] = await Promise.all([
    visit.service_id && !visit.service_key_snapshot
      ? trx('services').where({ id: visit.service_id }).first('service_key')
      : null,
    trx('estimates')
      .where({ customer_id: visit.customer_id, status: 'accepted' })
      .orderBy('accepted_at', 'desc')
      .orderBy('created_at', 'desc')
      .select('id', 'customer_id', 'property_id', 'estimate_data'),
    trx('invoices as pi')
      .leftJoin('service_records as psr', 'psr.id', 'pi.service_record_id')
      .leftJoin('scheduled_services as pss', function joinPaidSourceVisit() {
        this.on('pss.id', '=', trx.raw('COALESCE(pi.scheduled_service_id, psr.scheduled_service_id)'));
      })
      .where({ 'pi.customer_id': visit.customer_id, 'pi.status': 'paid' })
      .whereNull('pi.archived_at')
      .orderBy('pi.paid_at', 'desc')
      .orderBy('pi.created_at', 'desc')
      .select(
        'pi.id', 'pi.customer_id', 'pi.line_items',
        'pss.property_id as property_id',
        'pss.service_key_snapshot as src_service_key',
        'pss.service_type as src_service_type',
        'pss.recurring_pattern as src_recurring_pattern',
        'pss.is_recurring as src_is_recurring',
      ),
    trx('customer_properties')
      .where({ customer_id: visit.customer_id, active: true })
      .select('id', 'customer_id'),
  ]);
  return { svcRow, estimates, paidInvoices, activeProps };
}

async function isPriceFixStillValidUnderLock(trx, visit, proposal, expectedCurrent, targetPrice, today) {
  if (!isVisitBasicEligible(visit, proposal, expectedCurrent, today)) return false;
  const [customer, existingInvoice, paidAddon] = await Promise.all([
    trx('customers').where({ id: visit.customer_id }).first(
      'id', 'active', 'deleted_at', 'churned_at', 'billing_mode', 'waveguard_tier', 'monthly_rate',
    ),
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
  ]);
  if (!isCustomerEligibleForPriceFix(customer) || existingInvoice || paidAddon) return false;

  const { svcRow, estimates, paidInvoices, activeProps } = await fetchPriceProofBundleUnderLock(trx, visit);
  const evidence = parseJson(proposal.evidence, {});
  if (!isRecordedProofStillLive(evidence, estimates, paidInvoices)) return false;
  const resolved = resolveVisitPriceProof(
    { ...visit, service_key: visit.service_key_snapshot || svcRow?.service_key || null },
    buildVisitIndexByCustomer(estimates || []),
    buildVisitIndexByCustomer(paidInvoices || []),
    buildVisitIndexByCustomer(activeProps || []),
  );
  return Boolean(resolved && money(resolved.proof.amount) === targetPrice);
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

  const visit = await lockVisitNoWait(trx, proposal.resource_id);
  if (visit && visit.__locked) return { outcome: 'skipped', proposal };

  const livePrice = visit ? money(visit.estimated_price) : null;
  const stillValid = await isPriceFixStillValidUnderLock(
    trx,
    visit,
    proposal,
    expectedCurrent,
    targetPrice,
    etDateString(now),
  );
  if (!stillValid) {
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

function isCustomerEligibleForSlot(customer) {
  if (!customer || customer.active === false || customer.deleted_at || customer.churned_at) return false;
  if (customer.service_paused_at || customer.sms_enabled === false) return false;
  if (INACTIVE_STAGES.has(String(customer.pipeline_stage || '').toLowerCase())) return false;
  if (String(customer.first_name || '').toLowerCase().startsWith('shakedown')) return false;
  if (String(customer.property_type || '').toLowerCase() === 'commercial') return false;
  if (String(customer.waveguard_tier || '').trim().toLowerCase() === 'commercial') return false;
  return !isCommercialAccount(customer);
}

async function inspectSeriesState(trx, proposal, slot, today) {
  if (!slot.recurring_parent_id) {
    const existingFuture = await trx('scheduled_services')
      .where({ customer_id: proposal.scope_id, service_type: slot.service_type })
      .where('scheduled_date', '>=', today)
      .whereRaw("COALESCE(status, 'pending') NOT IN ('cancelled','canceled','skipped','no_show','rescheduled','completed')")
      .first('id');
    return { blocked: Boolean(existingFuture), seriesSource: null };
  }
  const srows = await trx('scheduled_services')
    .where({ customer_id: proposal.scope_id })
    .where((q) => q.where('recurring_parent_id', slot.recurring_parent_id).orWhere('id', slot.recurring_parent_id))
    .select(
      'id', 'status', 'scheduled_date', 'is_recurring', 'recurring_pattern', 'recurring_ongoing',
      'held_at', 'cancellation_reason', 'annual_prepay_term_id', 'property_id',
      'service_address_line1', 'service_address_line2', 'service_address_city',
      'service_address_state', 'service_address_zip', 'lat', 'lng', 'zone', 'recurring_template_overrides',
    );
  if (!Array.isArray(srows) || !srows.some((r) => r.is_recurring && r.recurring_ongoing)) {
    return { blocked: true, seriesSource: null };
  }
  if (srows.some((r) => r.held_at != null || isPauseCancelledFuture(r, today))) {
    return { blocked: true, seriesSource: null };
  }
  const hasFuture = srows.some((r) => {
    const d = dateYmd(r.scheduled_date);
    return d && d >= today && r.status !== 'completed' && isLiveSeriesRow(r);
  });
  if (hasFuture) return { blocked: true, seriesSource: null };

  const parent = srows.find((r) => String(r.id) === String(slot.recurring_parent_id))
    || srows.find((r) => r.recurring_pattern)
    || srows[0];
  const anchor = srows
    .filter((r) => r.status === 'completed' && dateYmd(r.scheduled_date))
    .sort((a, b) => dateYmd(a.scheduled_date).localeCompare(dateYmd(b.scheduled_date)))
    .pop() || parent;
  return {
    blocked: false,
    seriesSource: parent,
    liveAddress: effectiveSeriesAddress(parent, anchor),
  };
}

async function resolveSeriesContext(trx, proposal, slot, today) {
  const [activeHold, stoppedAlert, seriesState] = await Promise.all([
    trx('plan_holds')
      .where({ customer_id: proposal.scope_id })
      .whereNot('status', 'cancelled')
      .where('resume_on', '>', today)
      .first('id'),
    slot.recurring_parent_id
      ? trx('recurring_plan_alerts')
        .where({ recurring_parent_id: slot.recurring_parent_id })
        .whereIn('resolved_action', ['let_lapse', 'cancel_series'])
        .first('id')
      : null,
    inspectSeriesState(trx, proposal, slot, today),
  ]);
  return {
    blocked: Boolean(activeHold || stoppedAlert || seriesState.blocked),
    seriesSource: seriesState.seriesSource,
    liveAddress: seriesState.liveAddress || null,
  };
}

function buildRecurringVisitPayload(customerId, slot) {
  return {
    customer_id: customerId,
    property_id: slot.property_id || null,
    service_id: slot.service_id || null,
    service_key_snapshot: slot.service_key_snapshot || null,
    service_type: slot.service_type,
    scheduled_date: slot.scheduled_date,
    window_start: slot.window_start,
    window_end: slot.window_end,
    technician_id: slot.technician_id || null,
    status: 'pending',
    is_recurring: true,
    recurring_pattern: slot.recurring_pattern || null,
    recurring_interval_days: slot.recurring_interval_days || null,
    recurring_nth: slot.recurring_nth ?? null,
    recurring_weekday: slot.recurring_weekday ?? null,
    skip_weekends: Boolean(slot.skip_weekends),
    weekend_shift: slot.weekend_shift || 'forward',
    recurring_parent_id: slot.recurring_parent_id || null,
    recurring_ongoing: true,
    estimated_price: money(slot.estimated_price),
    estimated_duration_minutes: Number(slot.estimated_duration_minutes || 60),
  };
}

function isElapsedSlot(slot, now = new Date()) {
  const d = dateYmd(slot?.scheduled_date);
  const w = String(slot?.window_start || '').slice(0, 5);
  if (!d || !/^\d{2}:\d{2}$/.test(w)) return true;
  const slotStart = parseETDateTime(`${d}T${w}`);
  return Number.isNaN(slotStart.getTime()) || slotStart.getTime() <= now.getTime();
}

function slotMatchesSavedOffer(slots, target) {
  const wantStart = String(target.window_start || '').slice(0, 5);
  const wantEnd = String(target.window_end || '').slice(0, 5);
  return (Array.isArray(slots) ? slots : []).some((raw) => {
    const norm = normalizeCandidateFields(raw);
    if (!norm || norm.date !== target.scheduled_date) return false;
    const sameWindow = String(norm.windowStart).slice(0, 5) === wantStart
      && String(norm.windowEnd).slice(0, 5) === wantEnd;
    if (!sameWindow) return false;
    return !target.technician_id || String(norm.technicianId) === String(target.technician_id);
  });
}

async function resolveSlotCoordinates(trx, slot, customer, liveAddress = null) {
  const direct = parseValidCoords(liveAddress?.lat ?? slot.lat, liveAddress?.lng ?? slot.lng);
  if (direct) return direct;
  const propId = liveAddress?.property_id || slot.property_id;
  const propRow = propId
    ? await trx('customer_properties').where({ id: propId }).first('lat', 'lng')
    : null;
  const rawLat = propRow?.lat !== undefined && propRow?.lat !== null ? propRow.lat : customer?.lat;
  const rawLng = propRow?.lng !== undefined && propRow?.lng !== null ? propRow.lng : customer?.lng;
  return parseValidCoords(rawLat, rawLng);
}

async function bookVerifiedRecurringSlot(trx, proposal, slot, customer, { seriesSource, liveAddress }) {
  const { acquireOccupancyLock } = require('../scheduling/occupancy');
  const { probeMoveConflicts } = require('../rebooker');
  const { findAvailableSlots } = require('../scheduling/find-time');
  const { createScheduledService } = require('../booking/create-scheduled-service');
  const { scheduledServiceColumns, _internals } = require('../recurring-appointment-seeder');

  await acquireOccupancyLock(trx, slot.scheduled_date);
  const coords = await resolveSlotCoordinates(trx, slot, customer, liveAddress);
  if (!coords) return null;

  const conflict = await probeMoveConflicts({
    conn: trx,
    target: {
      id: null,
      date: slot.scheduled_date,
      windowStart: slot.window_start,
      windowEnd: slot.window_end,
      technicianId: slot.technician_id || null,
    },
    excludeServiceIds: [],
    travel: { lat: coords.lat, lng: coords.lng, serviceType: slot.service_type },
  });
  if (conflict?.rows?.length) return null;

  const liveAvail = await findAvailableSlots({
    lat: coords.lat,
    lng: coords.lng,
    durationMinutes: Number(slot.estimated_duration_minutes || 60),
    dateFrom: slot.scheduled_date,
    dateTo: slot.scheduled_date,
    technicianId: slot.technician_id || undefined,
    slotStepMinutes: 60,
    strictBlackout: true,
    techStartPoints: true,
    providerTravel: false,
    serviceKey: slot.service_key_snapshot || null,
    topN: 20,
  });
  if (!slotMatchesSavedOffer(liveAvail?.slots, slot)) return null;

  const cols = await scheduledServiceColumns(trx);
  const insertData = buildRecurringVisitPayload(proposal.scope_id, slot);
  copyStampedServiceAddressFields(insertData, slot, cols);
  if (liveAddress) copyStampedServiceAddressFields(insertData, liveAddress, cols);

  const created = await createScheduledService({
    trx,
    insertData,
    cols,
    source: { sourceAction: 'integrity_phase3' },
    idempotencyKey: `integrity-phase3-slot:${proposal.id}`,
  });
  if (created && (slot.recurring_parent_id || seriesSource?.annual_prepay_term_id)) {
    const parentForPrepay = seriesSource || { id: slot.recurring_parent_id || created.id, customer_id: proposal.scope_id };
    await _internals.applySeededPrepayCoverage(trx, parentForPrepay, cols, [slot.scheduled_date], trx);
  }
  return created;
}

function isSlotCandidateValid(slot, now) {
  if (!slot?.scheduled_date || !slot?.window_start || !slot?.window_end || !slot?.service_type) return false;
  if (isElapsedSlot(slot, now)) return false;
  if (slot.recurring_pattern === 'seasonal_feb_oct' && !isDateInSeason(slot.scheduled_date)) return false;
  if (Boolean(slot.skip_weekends) && isWeekendDate(slot.scheduled_date)) return false;
  return true;
}

async function applyIntegrityRecurringSlotProposal({ trx, proposal, reviewerId, now = new Date() }) {
  if (!live()) {
    const err = new Error('Integrity Phase 3 proposals are turned off');
    err.status = 409;
    throw err;
  }
  const slot = parseJson(proposal.proposed_value, {});
  if (!isSlotCandidateValid(slot, now)) {
    const [staleRow] = await markProposalOutcome(trx, { proposal, status: 'stale', reviewerId });
    return { outcome: 'stale', proposal: staleRow };
  }

  // Acquire the canonical two-key recurring-series-maintenance advisory lock BEFORE
  // inspecting eligibility and BEFORE acquireOccupancyLock(date) so concurrent cancellations
  // or extensions cannot interleave before our insert commits.
  const maintenanceTarget = slot.recurring_parent_id
    ? String(slot.recurring_parent_id)
    : `${proposal.scope_id}:${slot.service_type}`;
  await trx.raw(
    'SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))',
    ['recurring-series-maintenance', maintenanceTarget],
  );

  const customer = await trx('customers').where({ id: proposal.scope_id }).first(
    'id', 'first_name', 'active', 'deleted_at', 'churned_at', 'service_paused_at',
    'sms_enabled', 'pipeline_stage', 'property_type', 'waveguard_tier', 'lat', 'lng',
  );
  const seriesCtx = await resolveSeriesContext(trx, proposal, slot, etDateString(now));
  if (!isCustomerEligibleForSlot(customer) || seriesCtx.blocked) {
    const [staleRow] = await markProposalOutcome(trx, { proposal, status: 'stale', reviewerId });
    return { outcome: 'stale', proposal: staleRow };
  }

  const created = await bookVerifiedRecurringSlot(trx, proposal, slot, customer, seriesCtx);
  if (!created) {
    const [staleRow] = await markProposalOutcome(trx, { proposal, status: 'stale', reviewerId });
    return { outcome: 'stale', proposal: staleRow };
  }

  await auditHygieneProposalApply({
    trx,
    proposal_id: proposal.id,
    rule_id: proposal.rule_id,
    rule_version: proposal.rule_version,
    source: proposal.source,
    field: proposal.field,
    resource_type: proposal.resource_type,
    resource_id: created.id,
    scope_type: proposal.scope_type,
    scope_id: proposal.scope_id,
    before_redacted: null,
    after_redacted: {
      scheduled_date: created.scheduled_date,
      window_start: created.window_start,
      window_end: created.window_end,
      technician_id: created.technician_id || null,
    },
    reviewer_id: reviewerId,
    reviewed_via: 'ui',
    is_sensitive: false,
  });

  const [approvedRow] = await trx('data_hygiene_proposals')
    .where({ id: proposal.id })
    .update({
      status: 'approved',
      resource_id: created.id,
      reviewer_id: reviewerId,
      reviewed_via: 'ui',
      reviewed_at: trx.fn.now(),
      applied_at: trx.fn.now(),
      updated_at: trx.fn.now(),
    })
    .returning('*');

  return {
    outcome: 'applied',
    proposal: approvedRow,
    postCommit: {
      visitId: created.id,
      customerId: proposal.scope_id,
      scheduledDate: slot.scheduled_date,
      windowStart: slot.window_start,
      serviceType: slot.service_type,
    },
  };
}

async function registerSilentAppointmentPostCommit(postCommit) {
  if (!postCommit?.visitId || !postCommit?.customerId) return;
  try {
    const AppointmentReminders = require('../appointment-reminders');
    const hhmm = String(postCommit.windowStart || '09:00').slice(0, 5);
    const appointmentTime = parseETDateTime(`${postCommit.scheduledDate}T${hhmm}`);
    await AppointmentReminders.registerAppointment(
      postCommit.visitId,
      postCommit.customerId,
      appointmentTime,
      postCommit.serviceType,
      'integrity_phase3',
      { sendConfirmation: false, fromCommittedRow: true },
    );
  } catch (err) {
    logger.warn(`[integrity-phase3] silent reminder registration failed for visit ${postCommit.visitId}: ${err.message}`);
  }
}

module.exports = {
  RULE_PRICE_FIX,
  RULE_RECURRING_SLOT,
  INTEGRITY_PHASE3_RULES,
  live,
  canApplyIntegrityPhase3,
  extractBasePriceFromEstimate,
  extractBasePriceFromInvoice,
  extractProvenBasePrice,
  serviceFamilyOf,
  nextTargetDate,
  scanBasePriceFixProposals,
  scanRecurringSlotProposals,
  runIntegrityPhase3Scan,
  applyIntegrityPriceFixProposal,
  applyIntegrityRecurringSlotProposal,
  registerSilentAppointmentPostCommit,
};
