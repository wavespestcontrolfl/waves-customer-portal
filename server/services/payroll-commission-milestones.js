'use strict';

/**
 * Offer Letter v11 2-half recurring milestone payout loader and entry builder
 * (50% after Visit #2 paid, 50% after Day 180 verified active while employed on max(day180, visit2)).
 * Persisted automatic payment refunds (milestone_auto_refund_cents) are updated by payroll-commission.js
 * using the canonical invoice lineage / share / showsFullRefund / 12-month cutoff helpers.
 */
const {
  STARTER_FLOOR_BPS,
  MILESTONE_DAY_180_DAYS,
  computeRecurringMilestoneSchedule,
} = require('./dynamic-sales-ladder');
const { STAFF_TIME_ZONE, addStaffWorkDays, staffWeekStartForWorkDate } = require('../utils/staff-time-work-date');
const { isEmployedOnDate } = require('./technician-employment-periods');

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const monthDay = (ymd) => `${MONTHS[Number(ymd.slice(5, 7)) - 1]} ${Number(ymd.slice(8, 10))}`;
const centsOf = (val) => Number(val) || 0;
const employedOn = (techState, ymd) => !techState || !ymd || isEmployedOnDate(techState, ymd);

const customerLabelOf = (row) => {
  const first = String(row.first_name || '').trim().slice(0, 60);
  const last = String(row.last_name || '').trim().slice(0, 1).toUpperCase();
  return first ? `${first}${last ? ` ${last}.` : ''}` : 'customer';
};

const clampSpanStart = (fromDate, toDate) => {
  const floor = addStaffWorkDays(toDate, -365);
  const start = fromDate < floor ? floor : fromDate;
  return staffWeekStartForWorkDate(start <= toDate ? start : toDate);
};

// A scanned Quote QR sale pays only while it is still the sale the admin verified: same technician, customer and
// Eastern sale date (the rule salesRateTermsSql applies to invoice sales, and verifyCommissionPlan to a milestone).
const SCANNED_SALE_CHANGED_SQL = `
  SELECT 1 FROM estimates e
   WHERE e.id = p.estimate_id AND e.sold_by_source = 'scan'
     AND (p.technician_id, p.customer_id, p.accepted_on) IS DISTINCT FROM (e.sold_by_technician_id, e.customer_id,
       (COALESCE(e.accepted_at, CASE WHEN e.source = 'quote_wizard' THEN
         (SELECT MIN(ss.created_at) FROM scheduled_services ss
           WHERE ss.source_estimate_id = e.id AND ss.status <> 'cancelled') END) AT TIME ZONE ?)::date)`;

// Loads Offer v11 recurring milestone plans only (first_year_value_cents > 0), strictly excluding
// any row linked to commission_sales or legacy prepay_paid_commission_cents to prevent double payout.
function loadMilestonePlanEvents(trx, weekEnd, { technicianId = null, includeCustomer = true } = {}) {
  const query = trx('commission_plan_events as p')
    .join('technicians as t', 't.id', 'p.technician_id')
    .where('t.employment_type', 'w2')
    .where('p.is_recurring', true)
    .whereNull('p.sale_id')
    .where('p.first_year_value_cents', '>', 0)
    .whereRaw('COALESCE(p.prepay_paid_commission_cents, 0) = 0')
    .whereNotExists(function noInvoiceSale() {
      this.select(1).from('commission_sales as cs').whereRaw('cs.estimate_id = p.estimate_id');
    })
    .whereRaw(`NOT EXISTS (${SCANNED_SALE_CHANGED_SQL})`, [STAFF_TIME_ZONE])
    .where('p.accepted_on', '<=', weekEnd)
    .orderBy([{ column: 'p.accepted_on' }, { column: 'p.id' }]);
  if (technicianId) query.where('p.technician_id', technicianId);
  const cols = [
    'p.id', 'p.estimate_id', 'p.customer_id', 'p.technician_id', 'p.service_category', 'p.locked_rate_bps',
    'p.first_year_value_cents', 'p.milestone_refund_cents', 'p.milestone_auto_refund_cents',
    trx.raw("to_char(p.accepted_on, 'YYYY-MM-DD') as accepted_on"),
    trx.raw("to_char((p.accepted_on + interval '12 months' - interval '1 day')::date, 'YYYY-MM-DD') as window_end"),
    trx.raw("to_char(p.visit_2_paid_on, 'YYYY-MM-DD') as visit_2_paid_on"),
    trx.raw("to_char(p.day_180_on, 'YYYY-MM-DD') as day_180_on"),
    trx.raw("to_char(p.day_180_active_verified_on, 'YYYY-MM-DD') as day_180_active_verified_on"),
    trx.raw("to_char(p.cancelled_on, 'YYYY-MM-DD') as cancelled_on"),
  ];
  if (includeCustomer) {
    query.leftJoin('customers as c', 'c.id', 'p.customer_id');
    cols.push('c.first_name', 'c.last_name');
  }
  return query.select(cols);
}

// Applies the canonical 12-month countedRefund cutoff when persisting payment refunds for milestone plans:
// evaluates through max(weekEnd, today) so historical pay runs never erase later refunds;
// decreases (won disputes) apply; increases only apply while today <= window_end.
async function syncMilestoneAutoRefunds(trx, events, weekEnd, today, computeRefundCents) {
  const evalThrough = weekEnd > today ? weekEnd : today;
  for (const ev of events) {
    const now = await computeRefundCents(trx, ev, evalThrough);
    const prev = centsOf(ev.milestone_auto_refund_cents);
    const next = now <= prev ? now : (today <= ev.window_end ? now : prev);
    if (next !== prev) {
      await trx('commission_plan_events').where({ id: ev.id }).update({
        milestone_auto_refund_cents: next, updated_at: trx.fn.now(),
      });
      ev.milestone_auto_refund_cents = next;
    }
  }
}

const effectiveRefundOf = (ev) => Math.max(centsOf(ev.milestone_refund_cents), centsOf(ev.milestone_auto_refund_cents));

function milestoneEntryRow(ev, { prefix, amountCents, payOn, spanFrom, spanTo, label, milestoneLabel, countedCents, refundCents }) {
  const coversTo = spanTo || payOn;
  return {
    id: `${prefix}_${ev.id}`,
    technician_id: ev.technician_id,
    service_category: ev.service_category,
    basis_type: 'milestone',
    milestone_label: milestoneLabel,
    rate_bps: centsOf(ev.locked_rate_bps) || STARTER_FLOOR_BPS,
    counted_cents: String(countedCents),
    refund_counted_cents: String(refundCents),
    commission_cents: String(amountCents),
    payment_on: payOn,
    accepted_on: ev.accepted_on,
    covers_from: clampSpanStart(spanFrom, coversTo),
    covers_to: coversTo,
    custom_note: `${label}: ${customerLabelOf(ev)}, ${monthDay(coversTo)}`,
  };
}

function milestoneScheduleInput(ev, techState, weekEnd) {
  const day180 = ev.day_180_on || addStaffWorkDays(ev.accepted_on, MILESTONE_DAY_180_DAYS);
  // Employment for Half 2 is strictly checked on the milestone date max(day180, visit2PaidOn),
  // NEVER shifted by delayed office verification (verification only releases payout).
  const milestoneDate = ev.visit_2_paid_on && day180 < ev.visit_2_paid_on ? ev.visit_2_paid_on : day180;
  return {
    firstYearValueCents: centsOf(ev.first_year_value_cents),
    refundedCashCents: effectiveRefundOf(ev),
    rateBps: centsOf(ev.locked_rate_bps) || STARTER_FLOOR_BPS,
    acceptedOn: ev.accepted_on,
    visit2PaidOn: ev.visit_2_paid_on,
    day180On: day180,
    day180ActiveVerifiedOn: ev.day_180_active_verified_on,
    cancelledOn: ev.cancelled_on,
    asOfDate: weekEnd,
    employedOnVisit2: employedOn(techState, ev.visit_2_paid_on),
    employedOnDay180: employedOn(techState, milestoneDate),
  };
}

// Allocate displayed base & refund in the exact same order as splitMilestoneEarned (refunds reduce Half 2 first, then Half 1).
function allocateMilestoneBases(ev, sched) {
  const fyv = centsOf(ev.first_year_value_cents);
  const refunded = Math.min(fyv, effectiveRefundOf(ev));
  const half1Cap = Math.round(fyv / 2);
  const half2Cap = fyv - half1Cap;
  const half1Base = sched.half1EarnedCents > 0 ? Math.min(half1Cap, sched.keptCashCents) : 0;
  const half2Base = sched.half2EarnedCents > 0 ? Math.max(0, sched.keptCashCents - half1Cap) : 0;
  const half2Refund = Math.min(half2Cap, refunded);
  const half1Refund = Math.max(0, refunded - half2Refund);
  return { half1Base, half2Base, half1Refund, half2Refund };
}

function milestoneEntriesForEvent(ev, techState, weekEnd) {
  const sched = computeRecurringMilestoneSchedule(milestoneScheduleInput(ev, techState, weekEnd));
  const bases = allocateMilestoneBases(ev, sched);
  const rows = [];
  if (sched.half1Date) {
    rows.push(milestoneEntryRow(ev, {
      prefix: 'm1', amountCents: sched.half1EarnedCents, payOn: sched.half1Date,
      spanFrom: ev.accepted_on, label: 'Commission (1st half, Visit #2)', milestoneLabel: 'Visit #2 milestone',
      countedCents: bases.half1Base, refundCents: bases.half1Refund,
    }));
  }
  if (sched.half2Date) {
    const day180 = ev.day_180_on || addStaffWorkDays(ev.accepted_on, MILESTONE_DAY_180_DAYS);
    const milestoneDate = ev.visit_2_paid_on && day180 < ev.visit_2_paid_on ? ev.visit_2_paid_on : day180;
    const from = ev.visit_2_paid_on && ev.visit_2_paid_on <= milestoneDate ? ev.visit_2_paid_on : ev.accepted_on;
    rows.push(milestoneEntryRow(ev, {
      prefix: 'm2', amountCents: sched.half2EarnedCents, payOn: sched.half2Date,
      spanFrom: from, spanTo: milestoneDate, label: 'Commission (2nd half, Day 180)', milestoneLabel: 'Day 180 milestone',
      countedCents: bases.half2Base, refundCents: bases.half2Refund,
    }));
  }
  return rows;
}

function buildMilestoneEntries(events, employmentByTech, weekEnd) {
  return events.flatMap((ev) => milestoneEntriesForEvent(ev, employmentByTech.get(ev.technician_id) || null, weekEnd));
}

module.exports = { loadMilestonePlanEvents, syncMilestoneAutoRefunds, buildMilestoneEntries };
