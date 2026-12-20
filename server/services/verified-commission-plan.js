'use strict';

const { recordAuditEvent } = require('./audit-log');
const ladder = require('./dynamic-sales-ladder');
const { previousYearMonth } = require('./tech-scorecard-v2-calc');
const { readMonthlyScorecard } = require('./tech-scorecard-v2-monthly');
const { etDateString, validCalendarDate } = require('../utils/datetime-et');

const categories = new Set(['pest', 'mosquito', 'lawn', 'tree_shrub', 'commercial', 'one_time']);
const origin = { flag: 'onsite_addition', office: 'logged_referral', print: 'field_outreach' };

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
  return row;
}

function verifyOrigin(input, sale) {
  if (!origin[sale.sold_by_source] || input.origin !== origin[sale.sold_by_source]
    || !sale.sold_by_set_at || new Date(sale.sold_by_set_at) > new Date(sale.sale_at)
    || (sale.sold_by_source !== 'office' && !sale.sold_by_lead_id)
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
    service_category: serviceCategory === 'tree_shrub' ? 'lawn' : serviceCategory,
    is_recurring: isRecurring, is_annual_prepay: isAnnualPrepay,
  };
}

function checkOrder(row) {
  if (row.visit_2_paid_on && (!row.visit_1_completed_on || row.visit_2_paid_on < row.visit_1_completed_on
    || (row.cancelled_on && row.visit_2_paid_on > row.cancelled_on))) throw new Error('Check visit order');
  if (row.cancelled_on && row.visit_1_completed_on && row.visit_1_completed_on > row.cancelled_on) throw new Error('Check visit order');
}

function milestones(input, existing, acceptedOn) {
  const days = [
    ['visit_1_completed_on', input.firstCompletedOn],
    ['visit_2_paid_on', input.secondPaidOn],
    ['cancelled_on', input.cancelledOn],
  ];
  const patch = {};
  for (const [field, day] of days) {
    if (day === undefined) continue;
    if (typeof day !== 'string' || !validCalendarDate(day) || day < acceptedOn || day > etDateString(new Date(Date.now()))) throw new Error('Invalid milestone date');
    if (existing?.[field] && existing[field] !== day) throw new Error('Cannot overwrite confirmed milestones');
    if (!existing?.[field]) patch[field] = day;
  }
  checkOrder({ ...existing, ...patch });
  if (patch.cancelled_on) {
    if (!['other', ...ladder.CANCEL_EXEMPT_REASONS].includes(input.cancelReason)) throw new Error('Invalid cancellation reason');
    patch.cancel_reason_code = input.cancelReason;
    patch.cancel_exempt = ladder.isCancelExempt(patch);
  }
  return patch;
}

async function rateAtAcceptance(trx, tech, terms, day) {
  const snap = await ladder.readTechnicianLadderSnapshot(tech.id, { asOfDate: day }, trx);
  const prior = previousYearMonth(day.slice(0, 7));
  const grace = ladder.newHireGrace(tech.hire, prior);
  const quality = grace ? null : await readMonthlyScorecard(tech.id, prior, {}, trx);
  const args = {
    effectivePlans90d: Math.max(0, snap.activePlans90d + 1 - snap.earlyCancels90d),
    serviceCategory: terms.service_category, isRecurring: terms.is_recurring,
    asOfDate: day, priorMonthQualityScore: quality?.complete ? quality.score : null, isNewHireGrace: grace,
  };
  const preview = ladder.resolveCommissionRateBps(args);
  const locked = snap.gateEnabled ? preview : { tier: 'starter', rateBps: 1000, qualityFloorApplied: false };
  return { locked, preview };
}

async function updateMilestones(trx, existing, patch) {
  await trx('commission_plan_events').where({ id: existing.id }).update({ ...patch, updated_at: trx.fn.now() });
  return { rateBps: existing.locked_rate_bps };
}

function sameSale(row, sale, day) {
  return row.technician_id === sale.technician_id && row.customer_id === sale.customer_id && row.accepted_on === day;
}

async function recordSale(trx, { input, sale, tech, identity, day, patch }) {
  const terms = verifiedTerms(input, sale);
  if (await trx('commission_plan_events').where({ technician_id: tech.id }).where('accepted_on', '>', day).first('id')) {
    throw new Error('Reconcile later locks before backdating a sale');
  }
  const prior = await trx('commission_sales').where({ estimate_id: input.estimateId })
    .first('id', 'technician_id', 'customer_id', 'rate_bps', trx.raw("to_char(accepted_on, 'YYYY-MM-DD') as accepted_on"));
  if (prior && !sameSale(prior, sale, day)) {
    throw new Error('Ledger identity mismatch');
  }
  const { locked, preview } = await rateAtAcceptance(trx, tech, terms, day);
  const rateBps = prior?.rate_bps ?? locked.rateBps;
  await trx('commission_plan_events').insert({
    ...identity, ...terms, ...patch, sale_id: prior?.id ?? null, accepted_on: day,
    locked_rate_bps: rateBps, ladder_tier: locked.tier, quality_floor_applied: locked.qualityFloorApplied,
  });
  return { rateBps, previewBps: preview.rateBps };
}

// Trusted office import, one transaction per verification. Replays cannot change a lock.
async function verifyCommissionPlan(trx, input) {
  const { estimateId, actorId, evidenceRef } = input;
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
    .first('*', ...['accepted_on', 'cancelled_on', 'visit_1_completed_on', 'visit_2_paid_on']
      .map((column) => trx.raw("to_char(??, 'YYYY-MM-DD') as ??", [column, column])));
  const patch = milestones(input, existing, day);
  if (existing && !sameSale(existing, sale, day)) {
    throw new Error('Sale identity changed after verification');
  }
  if (existing && !Object.keys(patch).length) return { recorded: false, rateBps: existing.locked_rate_bps };
  const result = existing ? await updateMilestones(trx, existing, patch)
    : await recordSale(trx, { input, sale, tech, identity, day, patch });
  await recordAuditEvent({
    actor_type: 'admin', actor_id: admin.id, action: existing ? 'commission.milestone' : 'commission.verified',
    resource_type: 'estimate', resource_id: estimateId, critical: true, trx,
    metadata: { evidenceRef, source: sale.sold_by_source, ...patch, ...result },
  });
  return { recorded: true, ...result };
}

module.exports = { verifyCommissionPlan };
