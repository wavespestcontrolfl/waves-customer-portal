'use strict';

/**
 * A termite bond near its renewal date, treated like a prepaid year (owner 2026-12-24): the technician asks on the
 * bond's last visit, the office gets one bell, and no text or email goes to the customer.
 *
 * prepaid-year-ask.js owns the box and the tap; this file knows which visit asks about a bond and posts its bell.
 * Bonds are the termite_bonds rows that lifecycle-email-sweeps.js keeps in sync. Nothing here renews, bills or ends one.
 */
const db = require('../models/db');
const logger = require('./logger');
const { composeAdminAlert } = require('./admin-alert-compose');
const AlertEpisodes = require('./admin-alert-episodes');
const { fitAction, fullName, shortDateET, tidyName } = require('./admin-alert-names');
const { TECH_DEAD_ASSIGNMENT_STATUSES } = require('./technician-visit-scope');
const { etDateString } = require('../utils/datetime-et');

const LOG = '[termite-bond-ask]';
const KEY_PREFIX = 'termite-bond-end:';
// The office's bell: from 30 days before the renewal date, still raised up to 60 days after (as for a prepaid year).
const LEAD_DAYS = 30;
const LATE_DAYS = 60;
// Bonds are serviced quarterly, so the last visit falls within a quarter of the renewal date.
const LAST_VISIT_DAYS = 100;

const alertKey = (row) => `${KEY_PREFIX}${row.id}:${row.term_end}`;
const DEAD = TECH_DEAD_ASSIGNMENT_STATUSES.map(() => '?').join(', ');

// Bonds a person still has to ask about: live, a current customer, and no newer bond on the same home.
function openBonds(conn) {
  return conn('termite_bonds as b')
    .join('customers as c', 'c.id', 'b.customer_id')
    .leftJoin('scheduled_services as anchor', 'anchor.id', 'b.scheduled_service_id')
    .where('b.status', 'active')
    .whereNull('c.deleted_at')
    .whereRaw('c.active is not false')
    .whereRaw(`not exists (select 1 from termite_bonds n left join scheduled_services a on a.id = n.scheduled_service_id
      where n.customer_id = b.customer_id and n.id <> b.id and n.status = 'active' and n.renews_at > b.renews_at
      and a.property_id is not distinct from anchor.property_id)`);
}

const BOND_COLUMNS = ['b.id', 'b.customer_id', 'b.service_type', 'b.next_year_answer', 'b.next_year_answered_at'];
const termEnd = (conn) => conn.raw("to_char(b.renews_at, 'YYYY-MM-DD') as term_end");

/** The visits among `visitIds` that are the last of a bond on or before its renewal date. */
function lastVisitBonds(conn, visitIds, today = etDateString()) {
  return openBonds(conn)
    .joinRaw('join scheduled_services s on coalesce(s.recurring_parent_id, s.id) = b.scheduled_service_id and s.customer_id = b.customer_id')
    .whereIn('s.id', visitIds)
    .whereNotIn('s.status', TECH_DEAD_ASSIGNMENT_STATUSES)
    .whereRaw('b.renews_at >= ?::date - ?::int', [today, LATE_DAYS])
    .whereRaw('s.scheduled_date between b.renews_at - ?::int and b.renews_at', [LAST_VISIT_DAYS])
    .whereRaw(`not exists (select 1 from scheduled_services n where coalesce(n.recurring_parent_id, n.id) = b.scheduled_service_id
      and n.status not in (${DEAD}) and n.scheduled_date <= b.renews_at and (n.scheduled_date, n.id) > (s.scheduled_date, s.id))`, TECH_DEAD_ASSIGNMENT_STATUSES)
    .select('s.id as visit_id', ...BOND_COLUMNS, termEnd(conn));
}

const ACTIONS = Object.freeze({
  yes: [(n) => `renew ${n}'s termite bond`, 'Said yes at the visit'],
  no: [(n) => `close out ${n}'s termite bond`, 'Said no at the visit'],
  unsure: [(n) => `call ${n} about the termite bond`, 'Unsure at the visit'],
});

function alertSpec(row) {
  const due = shortDateET(new Date(`${row.term_end}T12:00:00Z`));
  const [action, said] = ACTIONS[row.next_year_answer] || [(n) => `ask ${n} about the termite bond`, null];
  const name = fullName(row) || tidyName(row.company_name) || 'the customer';
  return {
    area: 'Billing',
    action: fitAction('Billing', name, [action]),
    why: said ? `${said}; the bond ends ${due}.` : `Termite bond ends ${due} and nobody has recorded an answer.`,
    severity: 'needs-you',
    link: `/admin/customers?customerId=${encodeURIComponent(row.customer_id)}`,
    subject: { type: 'customer', id: String(row.customer_id) },
    doneWhen: 'termite_bond_settled',
    who: 'person',
  };
}

async function postBell(conn, row, refresh = {}) {
  const composed = composeAdminAlert(alertSpec(row));
  const posted = await AlertEpisodes.raiseAdminAlertWithReopen('billing', composed.headline, composed.why, {
    link: composed.link,
    bell: true,
    detail: `${row.service_type}. The customer gets no text or email about this. Dismiss it once the bond is renewed or closed out.`,
    dedupeKey: alertKey(row),
    metadata: { ...composed.metadata, customerId: row.customer_id, bondId: row.id, termEnd: row.term_end },
    ...refresh,
    ...(conn.isTransaction ? { trx: conn } : {}),
  });
  return Boolean(posted?.rang);
}

const bellRows = (conn) => openBonds(conn).select(...BOND_COLUMNS, termEnd(conn), 'c.first_name', 'c.last_name', 'c.company_name');

/** Saves the answer on the bond and rewrites its one bell, even one the office already closed. */
async function saveAnswer(trx, bondId, saved) {
  await trx('termite_bonds').where({ id: bondId }).update(saved);
  const row = await bellRows(trx).where('b.id', bondId).first();
  return postBell(trx, row, {
    refreshOnDedupe: true, bumpOnRefresh: true, dedupeVersion: `answer:${row.next_year_answer}:${new Date(row.next_year_answered_at).getTime()}`,
  });
}

/** Daily: one bell per bond near its renewal date; a bell whose bond is renewed, ended or moved closes. */
async function runTermiteBondBell({ conn = db, today = etDateString() } = {}) {
  const openKeys = await AlertEpisodes.openAdminAlertKeys(conn, KEY_PREFIX);
  const openIds = openKeys.map((key) => Number(key.slice(KEY_PREFIX.length).split(':')[0])).filter(Number.isInteger);
  const rows = await bellRows(conn).where((scope) => {
    scope.whereRaw('b.renews_at between ?::date - ?::int and ?::date + ?::int', [today, LATE_DAYS, today, LEAD_DAYS]).orWhereIn('b.id', openIds);
  });
  const current = new Set(rows.map(alertKey));
  const stale = openKeys.filter((key) => !current.has(key));
  const closed = stale.length
    ? await AlertEpisodes.closeAdminAlertKeys(conn, stale, 'termite_bond_settled', { resolution: 'This bond was renewed, ended or changed its renewal date.' })
    : 0;
  let raised = 0;
  for (const row of rows.filter((bond) => !openKeys.includes(alertKey(bond)))) {
    try {
      if (await postBell(conn, row)) raised += 1;
    } catch (err) { logger.warn(`${LOG} bond ${row.id} failed: ${err.message}`); }
  }
  return { raised, closed };
}

module.exports = { openBonds, lastVisitBonds, saveAnswer, runTermiteBondBell };
