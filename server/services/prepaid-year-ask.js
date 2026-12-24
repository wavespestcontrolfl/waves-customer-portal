'use strict';

/**
 * "Prepay next year?" on the last visit of a prepaid year (owner 2026-12-23: tell the tech, because
 * no visit follows it to ask on). The tech or the office taps Yes, No or Unsure; the answer is kept
 * on the term and rewrites the office's own year-end bell (prepay-year-end-bell.js), which closes
 * itself once next year is settled.
 *
 * It texts and emails nobody, charges nothing, and changes no coverage, billing mode or renewal
 * decision. Termite annual plans (annual_plan_version set) and termite bonds (termite-bond-ask.js) are
 * asked about the same way (owner 2026-12-24).
 */
const db = require('../models/db');
const YearEndBell = require('./prepay-year-end-bell');
const BondAsk = require('./termite-bond-ask');
const { technicianCurrentVisitFilter, TECH_DEAD_ASSIGNMENT_STATUSES } = require('./technician-visit-scope');
const { ANNUAL_PREPAY_DISCOUNT_PCT } = require('./pricing-engine/constants');
const { etDateString } = require('../utils/datetime-et');

const ANSWERS = Object.freeze(['yes', 'no', 'unsure']);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const cents = (value) => Math.round(value * 100) / 100;
const refuse = (status, code, message) => Object.assign(new Error(message), { status, code, isOperational: true });

const DEAD = TECH_DEAD_ASSIGNMENT_STATUSES.map(() => '?').join(', ');

// The visits among `visitIds` that are the last of a prepaid year still waiting on a decision. "Last" = no later
// live visit on the same term, and either every paid visit is on the calendar or the year ends within the bell's
// 30 days (a term whose visits are not all booked yet has no last visit to speak of).
function lastVisitTerms(conn, visitIds, today) {
  return conn('scheduled_services as s')
    .join('annual_prepay_terms as t', 't.id', 's.annual_prepay_term_id')
    .join('customers as c', 'c.id', 't.customer_id')
    .whereIn('s.id', visitIds)
    .whereRaw('s.customer_id = t.customer_id')
    .whereNotIn('s.status', TECH_DEAD_ASSIGNMENT_STATUSES)
    .whereIn('t.status', ['active', 'renewal_pending'])
    .whereNull('t.renewal_decision')
    // A termite plan has no end date until its stations are installed, and bills beside whatever else the customer has.
    .whereRaw(`case when t.annual_plan_version is null then c.billing_mode = 'annual_prepay'
      else t.renewed_from_term_id is not null or t.installation_anchored_at is not null end`)
    .whereRaw('t.term_end >= ?::date - ?::int', [today, YearEndBell.LATE_RAISE_DAYS])
    .whereNull('c.deleted_at')
    .whereRaw(`not exists (select 1 from scheduled_services n where n.annual_prepay_term_id = t.id
      and n.status not in (${DEAD}) and (n.scheduled_date, n.id) > (s.scheduled_date, s.id))`, TECH_DEAD_ASSIGNMENT_STATUSES)
    .whereRaw(`(t.term_end <= ?::date + ?::int or t.coverage_visit_count <= (select count(*) from scheduled_services v
      where v.annual_prepay_term_id = t.id and v.status not in (${DEAD})))`,
    [today, YearEndBell.TERM_END_LEAD_DAYS, ...TECH_DEAD_ASSIGNMENT_STATUSES])
    .select(
      's.id as visit_id', 't.id', 't.customer_id', 't.coverage_service_type', 't.coverage_visit_count', 't.next_year_answer',
      't.annual_plan_version', 't.prepay_amount',
      conn.raw('coalesce(s.recurring_parent_id, s.id) as root_id'),
      conn.raw("to_char(t.term_end, 'YYYY-MM-DD') as term_end"), 'c.property_type',
    );
}

// Drops the years whose next year is already sold, paid or only invoiced: there is nothing left to ask.
async function openTermAsks(conn, ids, today) {
  const rows = await lastVisitTerms(conn, ids, today);
  if (!rows.length) return [];
  const others = await conn('annual_prepay_terms')
    .whereIn('customer_id', rows.map((row) => row.customer_id))
    .whereNot('status', 'cancelled')
    .select('id', 'customer_id', 'coverage_service_type', 'annual_plan_version', conn.raw("to_char(term_start, 'YYYY-MM-DD') as term_start"));
  return rows.filter((row) => !others.some((o) => o.customer_id === row.customer_id && YearEndBell.isNextYearOf(o, row)));
}

// One question per visit: its prepaid year or termite plan, else its termite bond.
async function openAsks(conn, visitIds, today = etDateString()) {
  const ids = [...new Set((visitIds || []).filter((id) => UUID_RE.test(String(id))))];
  if (!ids.length) return [];
  const terms = (await openTermAsks(conn, ids, today))
    .map((ask) => ({ ...ask, table: 'annual_prepay_terms', plan: ask.annual_plan_version ? 'Termite plan' : null }));
  const taken = new Set(terms.map((ask) => ask.visit_id));
  const bonds = (await BondAsk.lastVisitBonds(conn, ids, today)).filter((ask) => !taken.has(ask.visit_id))
    .map((ask) => ({ ...ask, table: 'termite_bonds', plan: 'Termite bond' }));
  return [...terms, ...bonds];
}

// Next year's prepay = visits x visit price, minus the pay-up-front discount (owner 2026-10-26). Null, and the office
// quotes it, unless every visit the plan would book next carries one known price and the invoice adds no tax or payer.
// A termite plan renews at its own annual fee; a bond's price is the office's to quote.
async function nextYearPrice(conn, ask) {
  if (ask.plan) return ask.prepay_amount > 0 ? { price: Number(ask.prepay_amount), saves: null } : null;
  const visits = Number(ask.coverage_visit_count);
  if (!(visits > 0) || ['commercial', 'business'].includes(String(ask.property_type || '').toLowerCase())) return null;
  const payer = await require('./payer').resolveForInvoice({ database: conn, customerId: ask.customer_id, throwOnError: true });
  if (payer?.payerId) return null;
  const next = await require('../routes/admin-schedule').seriesNextOccurrencePrices(conn, ask.root_id);
  const prices = [...new Set((next?.prices || []).map(Number))];
  if (!next || next.unverified || prices.length !== 1 || !(prices[0] > 0)) return null;
  const full = cents(prices[0] * visits);
  const price = cents(full * (1 - ANNUAL_PREPAY_DISCOUNT_PCT));
  return { price, saves: cents(full - price) };
}

/** { visitId -> { yearEnds, plan } } for the day feed; plan names what ends. No amounts: the visit's own box reads those. */
async function yearEndsByVisit(conn, visitIds) {
  const asks = await openAsks(conn, visitIds);
  return new Map(asks.filter((ask) => !ask.next_year_answer).map((ask) => [String(ask.visit_id), { yearEnds: ask.term_end, plan: ask.plan || 'Prepaid year' }]));
}

async function askForVisit(req, visitId, conn) {
  if (!UUID_RE.test(String(visitId))) return null;
  const visit = await conn('scheduled_services').where({ 'scheduled_services.id': visitId })
    .modify((q) => technicianCurrentVisitFilter(req, q)).first('scheduled_services.id');
  return visit ? { ask: (await openAsks(conn, [visit.id]))[0] || null } : null;
}

/** The box for one visit the caller may read: null when there is no such visit, { ask: null } when nothing is asked. */
async function readAsk(req, visitId, conn = db) {
  const found = await askForVisit(req, visitId, conn);
  if (!found?.ask) return found;
  const { ask } = found;
  const amounts = await nextYearPrice(conn, ask).catch(() => null);
  return { ask: { plan: ask.plan, yearEnds: ask.term_end, answer: ask.next_year_answer || null, price: amounts?.price ?? null, saves: amounts?.saves ?? null } };
}

/** One tap. The answer and the office's bell land together or not at all. */
async function answerAsk(req, visitId, answer, conn = db) {
  if (!ANSWERS.includes(answer)) throw refuse(400, 'bad_answer', 'Choose Yes, No or Unsure.');
  const first = await askForVisit(req, visitId, conn);
  if (!first) return null;
  // Read before the transaction: it walks the plan's calendar, and a failed read must not abort the save.
  const consequence = first.ask?.table === 'annual_prepay_terms' ? await YearEndBell.consequenceOrCheck(conn, first.ask.id) : null;
  await conn.transaction(async (trx) => {
    if (first.ask) await trx(first.ask.table).where({ id: first.ask.id }).forUpdate().first('id');
    const ask = (await askForVisit(req, visitId, trx))?.ask;
    if (!ask || ask.id !== first.ask?.id || ask.table !== first.ask.table) throw refuse(409, 'not_open', 'Next year is already settled. Refresh the visit.');
    if (ask.next_year_answer === answer) return;
    const answeredAt = new Date();
    const saved = {
      next_year_answer: answer, next_year_answered_at: answeredAt, next_year_answered_by: req.technicianId || null,
      next_year_answer_visit_id: visitId, updated_at: answeredAt,
    };
    if (ask.table === 'termite_bonds') {
      await BondAsk.saveAnswer(trx, ask.id, saved);
      return;
    }
    await trx('annual_prepay_terms').where({ id: ask.id }).update(saved);
    await YearEndBell.raiseAnswered(trx, ask.id, consequence);
  });
  return readAsk(req, visitId, conn);
}

module.exports = { readAsk, answerAsk, yearEndsByVisit };
