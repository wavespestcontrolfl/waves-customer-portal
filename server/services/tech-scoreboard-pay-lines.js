'use strict';

/**
 * The pay lines behind a technician's own Scoreboard amounts, read only. Commission in the year and the pay on a finalized
 * paycheck are sums of payroll_pay_lines, so the lines themselves are the breakdown: nothing here is worked out again.
 *
 * A commission line names the customer and its amount (owner 2026-12-28, "build it with the customer name and amount"), on the
 * technician's OWN sales only: every query is bound to their technician_id. The customer's name is the only thing read about them.
 */
const { yearCommissionLines, LINE_DAY_SQL, lineEarnedOnBindings } = require('./tech-rewards-scoreboard');
const { SOURCE_TYPE: COMMISSION_SOURCE_TYPE } = require('./payroll-commission');
const { paysTwoRates } = require('./dynamic-sales-ladder');
const { CATCHUP_SOURCE_TYPE } = require('./payroll-review-bonuses');
const { TECH_REWARD_KINDS } = require('./payroll-pay-lines');

const CATEGORY_LABELS = Object.freeze({
  pest: 'Pest plan',
  mosquito: 'Mosquito plan',
  termite: 'Termite plan',
  rodent: 'Rodent plan',
  lawn: 'Lawn plan',
  tree_shrub: 'Tree & shrub plan',
  commercial: 'Commercial plan',
  one_time: 'One-time job',
});
const planLabelOf = (category) => CATEGORY_LABELS[String(category || '').toLowerCase()] || 'Sold plan';

// A commission line's source is '<entry id>:<n>'. The entry is a commission_entries row, or 'm1_<plan event id>' (the half paid at
// the second visit) or 'm2_<plan event id>' (the half at day 180) from payroll-commission-milestones.js.
const ENTRY_SQL = "lower(split_part(l.source_id, ':', 1))";
const HALVES = Object.freeze({ m1: 'First two visits', m2: 'Day 180' });

function payLineOf(row) {
  const line = { id: row.id, kind: row.kind, status: row.status, cents: Number(row.amount_cents), date: row.earned_on, weekStart: row.week_start };
  if (row.kind === 'review_bonus') return { ...line, catchUp: row.source_type === CATCHUP_SOURCE_TYPE };
  if (row.kind !== 'commission') return { ...line, date: row.covers_to };
  return {
    ...line,
    customerName: [row.first_name, row.last_name].map((name) => String(name || '').trim()).filter(Boolean).join(' ') || null,
    planLabel: row.rate_bps == null ? null : planLabelOf(row.service_category),
    half: HALVES[String(row.entry_id || '').split('_')[0]] || null,
    rateBps: row.rate_bps == null ? null : Number(row.rate_bps),
    mixedRate: paysTwoRates(row.rate_bps, row.flat_value_cents),
  };
}

// `query` picks the lines (payroll_pay_lines as l) and is already bound to one technician.
async function describeLines(conn, query) {
  const rows = await query
    .leftJoin('commission_entries as n', function entry() {
      this.on('l.source_type', conn.raw('?', [COMMISSION_SOURCE_TYPE])).andOn(conn.raw(`n.id::text = ${ENTRY_SQL}`));
    })
    .leftJoin('commission_sales as s', 's.id', 'n.sale_id')
    // Both keys are unique, so a line never joins twice.
    .leftJoin('commission_plan_events as p', function plan() {
      this.on('p.sale_id', 's.id').orOn(conn.raw(`(l.source_type = ? AND ${ENTRY_SQL} IN ('m1_' || p.id, 'm2_' || p.id))`, [COMMISSION_SOURCE_TYPE]));
    })
    .leftJoin('customers as c', 'c.id', conn.raw('COALESCE(s.customer_id, p.customer_id)'))
    .select(
      'l.id', 'l.kind', 'l.status', 'l.amount_cents', 'l.source_type', 'c.first_name', 'c.last_name', 'p.service_category', 'p.flat_value_cents',
      conn.raw(`${ENTRY_SQL} AS entry_id`),
      conn.raw('COALESCE(s.rate_bps, p.locked_rate_bps) AS rate_bps'),
      conn.raw(`to_char(${LINE_DAY_SQL}, 'YYYY-MM-DD') AS earned_on`, lineEarnedOnBindings()),
      conn.raw("to_char(l.covers_to, 'YYYY-MM-DD') AS covers_to"),
      conn.raw("to_char(l.earned_week_start, 'YYYY-MM-DD') AS week_start"),
    );
  const newest = (line) => `${line.date || line.weekStart}${line.id}`;
  return rows.map(payLineOf).sort((a, b) => (newest(a) < newest(b) ? 1 : -1));
}

/** The lines the year's commission adds up from (readCommission sums the same rows). */
const readCommissionLines = (conn, technicianId, today) => describeLines(conn, yearCommissionLines(conn, technicianId, today));

/** The commission, review and Tech Rewards lines one finalized paycheck paid. */
const readCheckLines = (conn, technicianId, checkId) => describeLines(conn, conn('payroll_pay_lines as l')
  .where({ 'l.technician_id': technicianId, 'l.check_id': checkId, 'l.status': 'paid' })
  .whereIn('l.kind', ['commission', 'review_bonus', ...TECH_REWARD_KINDS]));

module.exports = { readCommissionLines, readCheckLines, planLabelOf };
