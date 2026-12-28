'use strict';

const { recordAuditEvent } = require('./audit-log');
const ladder = require('./dynamic-sales-ladder');
const { lockLadderStartShared } = require('./payroll-lock');
const { previousYearMonth } = require('./tech-scorecard-v2-calc');
const { readMonthlyScorecard } = require('./tech-scorecard-v2-monthly');
const { etDateString, validCalendarDate } = require('../utils/datetime-et');

const { addStaffWorkDays } = require('../utils/staff-time-work-date');
const { assertFirstSaleOfScan, readScanLeadId } = require('./walkup-scan-credit');
const { readPlanVisits } = require('./commission-visits');

const categories = new Set(['pest', 'mosquito', 'termite', 'rodent', 'lawn', 'tree_shrub', 'commercial', 'one_time']);
const NON_LADDER_CATEGORIES = new Set(['commercial', 'one_time']);
const origin = { flag: 'onsite_addition', office: 'logged_referral', print: 'field_outreach' };

// The intake that proves a Quote QR walk-up: this technician's, for this customer, whom it created, with no earlier
// customer or open lead. Creator credit stays on an estimate moved to another customer, so the customer must match.
async function readWalkupIntakeId(trx, estimateId, sale) {
  if (sale.sold_by_source !== 'creator') return null;
  const intake = await trx('tech_walkup_intakes')
    .where({
      estimate_id: estimateId, technician_id: sale.technician_id, customer_id: sale.customer_id,
      customer_was_created: true, had_existing_customer_match: false, had_open_lead_match: false,
    })
    .whereNull('revoked_at').where('created_at', '<=', sale.sale_at).orderBy('created_at').first('id');
  return intake?.id ?? null;
}

// The operator supplies the evidence reference, never the seller, sale date, rate or score.
// Use the same Eastern acceptance/first non-cancelled booking boundary as the ledger.
async function readSale(trx, estimateId) {
  const row = await trx('estimates as e').where('e.id', estimateId).forUpdate('e')
    .first('e.customer_id', 'e.sold_by_technician_id as technician_id', 'e.sold_by_source',
      'e.sold_by_set_at', 'e.accepted_service_mode', 'e.sold_by_lead_id',
      trx.raw(`coalesce(e.accepted_at, case when e.source = 'quote_wizard' then
        (select min(ss.created_at) from scheduled_services ss
          where ss.source_estimate_id = e.id and ss.status <> 'cancelled') end) as sale_at`));
  if (!row?.sale_at || !row.customer_id || !row.technician_id || new Date(row.sale_at) > new Date(Date.now())) {
    throw new Error('An accepted sale with a customer and seller is required');
  }
  return { ...row, walkup_intake_id: await readWalkupIntakeId(trx, estimateId, row), scan_lead_id: await readScanLeadId(trx, estimateId, row) };
}

// Any other creator or scan credit stays refused: the technician estimate tool writes creator for office leads too.
function expectedOrigin(sale) {
  return sale.walkup_intake_id || sale.scan_lead_id ? 'field_walkup' : origin[sale.sold_by_source];
}

function verifyOrigin(input, sale) {
  const expected = expectedOrigin(sale);
  const needsLead = sale.sold_by_source !== 'office' && !sale.walkup_intake_id;
  if (!expected || input.origin !== expected
    || !sale.sold_by_set_at || new Date(sale.sold_by_set_at) > new Date(sale.sale_at)
    || (needsLead && !sale.sold_by_lead_id)
    || input.priceListVerified !== true || input.originationVerified !== true) {
    throw new Error('Verify qualifying origination before acceptance and full list price');
  }
}

function verifiedTerms(input, sale) {
  verifyOrigin(input, sale);
  const { serviceCategory, isRecurring, isAnnualPrepay } = input;
  if (!categories.has(serviceCategory) || typeof isRecurring !== 'boolean' || typeof isAnnualPrepay !== 'boolean'
    || (serviceCategory === 'one_time' && isRecurring) || (isAnnualPrepay && !isRecurring)
    || (sale.accepted_service_mode === 'one_time' && isRecurring)
    || (sale.accepted_service_mode === 'recurring' && !isRecurring)) {
    throw new Error('Check service, recurring and prepayment terms');
  }
  return {
    service_category: serviceCategory,
    is_recurring: isRecurring, is_annual_prepay: isAnnualPrepay,
  };
}

function commissionWindowEnd(acceptedOn) {
  const [y, m, d] = acceptedOn.split('-').map(Number);
  const nextYear = new Date(Date.UTC(y + 1, m - 1, d, 12, 0, 0));
  if (nextYear.getUTCMonth() !== m - 1) nextYear.setUTCDate(0);
  return addStaffWorkDays(nextYear.toISOString().slice(0, 10), -1);
}

function checkDay180Order(row) {
  if (!row.day_180_active_verified_on) return;
  const beforeDay180 = !row.day_180_on || row.day_180_active_verified_on < row.day_180_on;
  const cancelledOnOrBefore = row.cancelled_on && row.cancelled_on <= row.day_180_active_verified_on;
  if (!row.visit_2_paid_on || beforeDay180 || row.day_180_active_verified_on < row.visit_2_paid_on || cancelledOnOrBefore) {
    throw new Error('Check Day 180 active verification order');
  }
}

function checkOrder(row) {
  if (row.visit_2_paid_on && (!row.visit_1_completed_on || row.visit_2_paid_on < row.visit_1_completed_on
    || (row.cancelled_on && row.visit_2_paid_on > row.cancelled_on))) throw new Error('Check visit order');
  if (row.cancelled_on && row.visit_1_completed_on && row.visit_1_completed_on > row.cancelled_on) throw new Error('Check visit order');
  checkDay180Order(row);
}

function firstYearValuePatch(fyv, existing, isRecurring) {
  if (fyv === undefined) return {};
  if (!Number.isSafeInteger(fyv) || fyv < 0) throw new Error('Invalid first-year plan value');
  if (!isRecurring && fyv > 0) throw new Error('First-year plan value applies to recurring plans only');
  const prev = Number(existing?.first_year_value_cents || 0);
  if (prev > 0 && prev !== fyv) throw new Error('Cannot overwrite confirmed first-year plan value');
  if (existing && prev === fyv) return {};
  return { first_year_value_cents: fyv };
}

// Day 180 counts from visit 1, so it is written once both the visit and the plan value are on record.
function day180Patch(patch, merged) {
  if (!patch.visit_1_completed_on && !patch.first_year_value_cents) return {};
  if (!merged.visit_1_completed_on || !(Number(merged.first_year_value_cents) > 0)) return {};
  return { day_180_on: ladder.day180From(merged.visit_1_completed_on) };
}

// The lawn and tree & shrub part of a quote that also holds a ladder service. It pays 5%, so it is asked for whenever the
// rest can pay more. A plan of 5% services alone has no such part.
function flatValueCents(input, terms, firstYearValue, day) {
  const flat = input.flatValueCents;
  if (!terms.is_recurring || ladder.SERVICE_RATE_CAPS_BPS[terms.service_category] === ladder.STARTER_FLOOR_BPS) return 0;
  if (flat === undefined && (day < ladder.OFFER_V11_EFFECTIVE_ON || !(firstYearValue > 0))) return 0;
  if (flat === undefined) throw new Error('Confirmed lawn and tree & shrub value is required');
  if (!Number.isSafeInteger(flat) || flat < 0 || (flat > 0 && flat >= firstYearValue)) throw new Error('Invalid lawn and tree & shrub value');
  return flat;
}

function milestoneRefundPatch(refund, existing, acceptedOn, allowRefundDecrease) {
  if (refund === undefined) return {};
  if (!Number.isSafeInteger(refund) || refund < 0) throw new Error('Invalid milestone refund amount');
  const prev = Number(existing?.milestone_refund_cents || 0);
  if (refund < prev && allowRefundDecrease !== true) {
    throw new Error('Cannot decrease recorded milestone refund without explicit reversal');
  }
  if (refund > prev && etDateString(new Date(Date.now())) > commissionWindowEnd(acceptedOn)) {
    throw new Error('Cannot increase milestone refund after the 12-month commission window');
  }
  if (existing && prev === refund) return {};
  return { milestone_refund_cents: refund };
}

function milestoneDollarsPatch(input, existing, acceptedOn, isRecurring) {
  return {
    ...firstYearValuePatch(input.firstYearValueCents, existing, isRecurring),
    ...milestoneRefundPatch(input.milestoneRefundCents, existing, acceptedOn, input.allowRefundDecrease),
  };
}

function milestones(input, existing, acceptedOn, isRecurring) {
  const days = [
    ['visit_1_completed_on', input.firstCompletedOn],
    ['visit_2_paid_on', input.secondPaidOn],
    ['day_180_active_verified_on', input.day180ActiveVerifiedOn],
    ['cancelled_on', input.cancelledOn],
  ];
  const patch = {};
  for (const [field, day] of days) {
    if (day === undefined) continue;
    if (typeof day !== 'string' || !validCalendarDate(day) || day < acceptedOn || day > etDateString(new Date(Date.now()))) throw new Error('Invalid milestone date');
    if (existing?.[field] && existing[field] !== day) throw new Error('Cannot overwrite confirmed milestones');
    if (!existing?.[field]) patch[field] = day;
  }
  Object.assign(patch, milestoneDollarsPatch(input, existing, acceptedOn, isRecurring));
  Object.assign(patch, day180Patch(patch, { ...existing, ...patch }));
  checkOrder({ ...existing, ...patch });
  if (patch.cancelled_on) {
    if (!['other', ...ladder.CANCEL_EXEMPT_REASONS].includes(input.cancelReason)) throw new Error('Invalid cancellation reason');
    patch.cancel_reason_code = input.cancelReason;
    patch.cancel_exempt = ladder.isCancelExempt(patch);
  }
  return patch;
}

// The first half needs both of the first two visits done and paid. A day with an open bill on record, or before a visit or a
// payment the records show, is refused. Where they show no payment for a visit, the office decides.
async function assertFirstTwoVisitsPaid(trx, { input, existing, customerId, patch }) {
  const paidOn = patch.visit_2_paid_on;
  if (!paidOn) return;
  const estimateId = input.estimateId;
  const customer = await trx('customers').where({ id: customerId }).first('billing_mode', 'monthly_rate', 'waveguard_tier', 'payer_id');
  const row = { ...customer, estimate_id: estimateId, customer_id: customerId, is_annual_prepay: existing ? existing.is_annual_prepay : input.isAnnualPrepay };
  const visits = Object.values((await readPlanVisits(trx, [row])).get(estimateId) || {});
  if (visits.some((visit) => visit.owes)) throw new Error('A first or second visit bill is still open');
  if (visits.some((visit) => visit.settled_on > paidOn)) throw new Error('The first two visits were not both paid by then');
}

async function rateAtAcceptance(trx, tech, terms, day) {
  const snap = await ladder.readTechnicianLadderSnapshot(tech.id, { asOfDate: day }, trx);
  const prior = previousYearMonth(day.slice(0, 7));
  const grace = ladder.newHireGrace(tech.hire, prior);
  const quality = grace ? null : await readMonthlyScorecard(tech.id, prior, {}, trx);
  const countsOnLadder = terms.is_recurring && !NON_LADDER_CATEGORIES.has(terms.service_category);
  const args = {
    effectivePlans90d: snap.activePlans90d + (countsOnLadder ? 1 : 0),
    serviceCategory: terms.service_category, isRecurring: terms.is_recurring,
    asOfDate: day, priorMonthQualityScore: quality?.complete ? quality.score : null, isNewHireGrace: grace,
  };
  const preview = ladder.resolveCommissionRateBps(args);
  // With no ladder start on record, a sale before 2027 keeps the 10% of the owner's 2026-10-29 ruling, one-time sales too: the
  // offer letter's flat 5% covers sales from January 11, 2027. From 2027 it is 500 bps (5%).
  const locked = snap.gateEnabled ? preview : { tier: 'starter', rateBps: ladder.darkFloorBpsForDate(day), qualityFloorApplied: false };
  return { locked, preview };
}

async function assertNoMilestoneConflict(trx, estimateId, existing, patch) {
  if (!(Number(patch.first_year_value_cents || 0) > 0)) return;
  if (existing?.sale_id || Number(existing?.prepay_paid_commission_cents || 0) > 0
    || await trx('commission_sales').where({ estimate_id: estimateId }).first('id')) {
    throw new Error('Cannot attach milestone payout to an existing invoice-ledger or legacy-prepay sale');
  }
}

async function updateMilestones(trx, existing, patch) {
  await assertNoMilestoneConflict(trx, existing.estimate_id, existing, patch);
  await trx('commission_plan_events').where({ id: existing.id }).update({ ...patch, updated_at: trx.fn.now() });
  return { rateBps: existing.locked_rate_bps };
}

function sameSale(row, sale, day) {
  return row.technician_id === sale.technician_id && row.customer_id === sale.customer_id && row.accepted_on === day;
}

async function recordSale(trx, { input, sale, tech, identity, day, patch }) {
  const terms = verifiedTerms(input, sale);
  await assertFirstSaleOfScan(trx, input.estimateId, sale.scan_lead_id);
  if (day >= ladder.OFFER_V11_EFFECTIVE_ON && terms.is_recurring && !(Number(patch.first_year_value_cents || 0) > 0)) {
    throw new Error('Confirmed first-year plan value is required for recurring plans');
  }
  // Only plans move the ladder, and a one-time sale's rate never depends on it, so its order does not matter.
  if (terms.is_recurring && await trx('commission_plan_events').where({ technician_id: tech.id, is_recurring: true })
    .where('accepted_on', '>', day).first('id')) {
    throw new Error('Reconcile later locks before backdating a sale');
  }
  const prior = await trx('commission_sales').where({ estimate_id: input.estimateId })
    .first('id', 'technician_id', 'customer_id', 'rate_bps', trx.raw("to_char(accepted_on, 'YYYY-MM-DD') as accepted_on"));
  if (prior && !sameSale(prior, sale, day)) {
    throw new Error('Ledger identity mismatch');
  }
  await assertNoMilestoneConflict(trx, input.estimateId, null, patch);
  const flat = flatValueCents(input, terms, patch.first_year_value_cents, day);
  const { locked, preview } = await rateAtAcceptance(trx, tech, terms, day);
  const rateBps = prior?.rate_bps ?? locked.rateBps;
  await trx('commission_plan_events').insert({
    ...identity, ...terms, ...patch, flat_value_cents: flat, sale_id: prior?.id ?? null, accepted_on: day,
    locked_rate_bps: rateBps, ladder_tier: locked.tier, quality_floor_applied: locked.qualityFloorApplied,
  });
  return { rateBps, previewBps: preview.rateBps, ...(flat ? { flatValueCents: flat } : {}) };
}

// A creator source alone does not show why the sale qualified; a milestone update checks no origin.
function originEvidence(existing, input, sale) {
  return existing ? {} : { origin: input.origin, walkupIntakeId: sale.walkup_intake_id, scanLeadId: sale.scan_lead_id };
}

// Trusted office import, one transaction per verification. Replays cannot change a lock.
async function verifyCommissionPlan(trx, input) {
  const { estimateId, actorId, evidenceRef } = input;
  await lockLadderStartShared(trx);
  const admin = await trx('technicians').where({ id: actorId, role: 'admin', active: true }).first('id');
  if (!admin || !/^[a-z0-9_.-]{3,96}$/i.test(typeof evidenceRef === 'string' ? evidenceRef : '')) {
    throw new Error('Active administrator and evidence reference required');
  }
  const sale = await readSale(trx, estimateId);
  if (sale.technician_id === admin.id) throw new Error('Cannot approve your own sale');
  const day = etDateString(sale.sale_at);
  const tech = await trx('technicians').where({ id: sale.technician_id, employment_type: 'w2' })
    .forUpdate().first('id', trx.raw("to_char(hire_date, 'YYYY-MM-DD') as hire"));
  if (!tech || (tech.hire && tech.hire > day)) throw new Error('Check W-2 seller and hire date');
  const identity = { estimate_id: estimateId, technician_id: tech.id, customer_id: sale.customer_id };
  const existing = await trx('commission_plan_events').where({ estimate_id: estimateId }).forUpdate()
    .first('*', ...['accepted_on', 'cancelled_on', 'visit_1_completed_on', 'visit_2_paid_on', 'day_180_on', 'day_180_active_verified_on']
      .map((column) => trx.raw("to_char(??, 'YYYY-MM-DD') as ??", [column, column])));
  const recurring = existing ? existing.is_recurring : input.isRecurring === true;
  const patch = milestones(input, existing, day, recurring);
  if (existing && !sameSale(existing, sale, day)) {
    throw new Error('Sale identity changed after verification');
  }
  await assertFirstTwoVisitsPaid(trx, { input, existing, customerId: sale.customer_id, patch });
  if (existing && !Object.keys(patch).length) return { recorded: false, rateBps: existing.locked_rate_bps };
  const result = existing ? await updateMilestones(trx, existing, patch)
    : await recordSale(trx, { input, sale, tech, identity, day, patch });
  await recordAuditEvent({
    actor_type: 'admin', actor_id: admin.id, action: existing ? 'commission.milestone' : 'commission.verified',
    resource_type: 'estimate', resource_id: estimateId, critical: true, trx,
    metadata: { evidenceRef, source: sale.sold_by_source, ...originEvidence(existing, input, sale), ...patch, ...result },
  });
  return { recorded: true, ...result };
}

module.exports = { verifyCommissionPlan };
