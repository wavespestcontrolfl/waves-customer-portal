'use strict';

/**
 * What the self-clearing admin bells are about: one entry per kind of work (owner 2026-12-24: the Alerts page's
 * items become notifications, and each must "have a way to trigger that they're done").
 *
 * attention-bells.js raises and closes; this file only reads. An entry:
 *   prefix    dedupe key prefix, `<prefix><record id>`: one bell per record.
 *   category  the notification category (settings group).
 *   load()    every record the work is true for now: [{ id, spec, metadata }]. A failed read throws, so nothing closes.
 *   settled(conn, ids)  Map of id -> why it is done, for the ids that are. Kinds without it are done when load()
 *             no longer lists the record, with `done` as the reason.
 *   raises    false: the bell is raised by the event itself (estimate-event-bells.js); only the close is here.
 *   backlog   records already there on the first run, or a burst of more than five, do not ring by name.
 *   group     the one bell that counts them. Without it another alert already counts them.
 */

const db = require('../models/db');
const { fitAction } = require('./admin-alert-names');
const { callButtons } = require('./alert-call-button');
const { CHECK_KINDS } = require('./attention-bell-checks');
const { INTERNAL_TEST_CUSTOMERS } = require('./internal-test-customers');
const { etDateString, addETDays, dateOnlyString } = require('../utils/datetime-et');

const OVERDUE_DAYS = 30;
const CARD_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;
const RISK_LEVELS = ['at_risk', 'critical', 'high'];
const SETTLED_STATUSES = { accepted: 'Estimate was accepted', declined: 'Estimate was declined', expired: 'Estimate expired' };

const nameOf = (row) => [row.first_name, row.last_name].map((part) => String(part || '').trim()).filter(Boolean).join(' ');
const possessive = (who) => `${who}${/s$/i.test(who) ? "'" : "'s"}`;
const money = (value) => `$${Number(value).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
// A calendar day (never a UTC instant) as staff read it: "Fri, Dec 25".
const dayLabel = (ymd) => new Date(`${ymd}T12:00:00Z`)
  .toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });
const joined = (parts) => parts.filter(Boolean).join(' · ');

function priceLabel(row) {
  if (Number(row.monthly_total) > 0) return `${money(row.monthly_total)} a month`;
  return Number(row.onetime_total) > 0 ? `${money(row.onetime_total)} one time` : null;
}

// One bell's words and record. `templates` take the person's or product's name, longest first (fitAction).
function item({ id, area, name, templates, why, link, subject, doneWhen, customerId = null, refs = {} }) {
  const call = callButtons({ customerId, ...refs });
  const spec = {
    area, severity: 'needs-you', who: 'person', action: fitAction(area, name, templates), why, link, subject, doneWhen,
    // One tap calls (owner 2026-12-24: "no pop-ups. It's click to call"): no question first.
    ...(call && { buttons: { ...call, items: call.items.map(({ prompt: _asked, ...button }) => button) } }),
  };
  return { id: String(id), spec, metadata: { ...(customerId ? { customerId } : {}), ...refs } };
}

const estimateLink = (id) => `/admin/estimates?estimateId=${id}`;
// A prospect with no customer on file: a call or text to the estimate's own number still counts as contact.
const estimateItem = (row, { templates, why, doneWhen, link = estimateLink(row.id) }) => item({
  id: row.id, area: 'Estimates', name: row.customer_name || 'A customer', templates, why, doneWhen, link,
  subject: { type: 'estimate', id: String(row.id) }, customerId: row.customer_id,
  refs: { estimateId: String(row.id), ...(!row.customer_id && row.customer_phone ? { contactPhone: row.customer_phone } : {}) },
});

/* Why an estimate bell is done, read from the estimate itself. */

// Accepted, declined, expired, archived or gone; null while the estimate is still open.
function estimateEnded(row, now = new Date()) {
  if (!row) return 'Estimate was removed';
  const status = String(row.status || '').toLowerCase();
  if (row.accepted_at) return SETTLED_STATUSES.accepted;
  if (SETTLED_STATUSES[status]) return SETTLED_STATUSES[status];
  if (row.archived_at) return 'Estimate was archived';
  return row.expires_at && new Date(row.expires_at) <= now ? SETTLED_STATUSES.expired : null;
}

// Expires today or tomorrow, Eastern.
const expiresSoon = (row, now) => Boolean(row?.expires_at)
  && etDateString(new Date(row.expires_at)) <= etDateString(addETDays(now, 1));

function viewedDone(row, now) {
  return estimateEnded(row, now) || (expiresSoon(row, now) ? 'Now listed as expiring' : null);
}

function expiringDone(row, now) {
  return estimateEnded(row, now) || (expiresSoon(row, now) ? null : 'Estimate has more time');
}

function unsentDone(row, now) {
  if (row?.sent_at) return 'Estimate was sent';
  return estimateEnded(row, now) || (row.status === 'draft' ? 'No longer waiting to be sent' : 'Estimate was sent');
}

// A decline stands until the customer says yes, the office sends it again, or it is put away.
function declinedDone(row) {
  if (!row) return 'Estimate was removed';
  if (row.accepted_at) return SETTLED_STATUSES.accepted;
  if (row.archived_at) return 'Estimate was archived';
  return String(row.status).toLowerCase() === 'declined' ? null : 'Estimate was sent again';
}

const estimatesSettledBy = (reasonOf) => async (conn, ids) => {
  const rows = await conn('estimates').whereRaw('id::text = ANY(?::text[])', [ids])
    .select('id', 'status', 'sent_at', 'accepted_at', 'archived_at', 'expires_at');
  const byId = new Map(rows.map((row) => [String(row.id), row]));
  const now = new Date();
  return new Map(ids.map((id) => [id, reasonOf(byId.get(id), now)]).filter(([, reason]) => reason));
};

/* The records each kind is true for now. */

async function loadExpiring() {
  const now = new Date();
  const rows = await db('estimates as e').leftJoin('customers as c', 'c.id', 'e.customer_id')
    .whereNull('e.archived_at').whereNull('e.accepted_at').whereIn('e.status', ['sent', 'viewed'])
    .where('e.expires_at', '>', now)
    .whereRaw("(e.expires_at AT TIME ZONE 'America/New_York')::date <= ?::date", [etDateString(addETDays(now, 1))])
    // A self-serve quote nobody delivered carries a no-follow-up contract (dashboard-alerts.js, C4).
    .where(require('./self-serve-estimates').whereNotUndeliveredSelfServe('e'))
    .select('e.id', 'e.customer_id', 'e.customer_name', 'e.customer_phone', 'e.monthly_total', 'e.onetime_total', 'e.expires_at', 'e.viewed_at', 'c.first_name', 'c.last_name');
  return rows.filter((row) => !isTest(row.customer_name) && !isTest(nameOf(row))).map((row) => {
    const day = dayLabel(etDateString(new Date(row.expires_at)));
    return estimateItem(row, {
      templates: [(who) => `${possessive(who)} estimate expires ${day}`],
      why: joined([priceLabel(row), row.viewed_at ? 'They have opened it' : 'They have not opened it']),
      doneWhen: 'estimate_decided',
    });
  });
}

const isTest = (name) => INTERNAL_TEST_CUSTOMERS.includes(String(name || '').trim().toLowerCase());

// The morning digest's own list: drafts a day old that nothing has replaced, booked or sent.
async function loadUnsent() {
  const drafts = (await require('./estimate-stuck-alert').loadActionableUnsentDrafts()).filter((draft) => !isTest(draft.customerName));
  return drafts.map((draft) => estimateItem({ id: draft.id, customer_name: draft.customerName }, {
    templates: [(who) => `${possessive(who)} estimate was not sent`],
    why: joined([draft.serviceInterest, draft.needsPrice ? 'Needs a price' : priceLabel({ monthly_total: draft.monthlyTotal, onetime_total: draft.oneTimeTotal })]),
    link: `/admin/pipeline?tab=estimates&selectedQuote=${draft.id}`,
    doneWhen: 'estimate_sent_or_closed',
  }));
}

// The list above shows two weeks of drafts. An older one is asked again with the list reaching back to it.
async function unsentSettled(conn, ids) {
  const reasons = await estimatesSettledBy(unsentDone)(conn, ids);
  const drafts = await conn('estimates').whereRaw('id::text = ANY(?::text[])', [ids]).where({ status: 'draft' }).whereNull('sent_at').select('id', 'created_at');
  if (!drafts.length) return reasons;
  const oldest = Math.min(...drafts.map((row) => new Date(row.created_at).getTime()));
  const lookbackDays = Math.ceil((Date.now() - oldest) / DAY_MS) + 1;
  const waiting = await require('./estimate-stuck-alert').loadActionableUnsentDrafts({ conn, lookbackDays });
  waiting.forEach((draft) => reasons.delete(String(draft.id)));
  return reasons;
}

async function loadNeedsEstimate() {
  const callers = await require('./lead-followup-queue').loadQuietCallersBucket(db, new Date());
  return callers.filter((caller) => !isTest(caller.name)).map((caller) => item({
    id: caller.leadId, area: 'Leads', name: caller.name || 'A caller',
    templates: [(who) => `${who} needs an estimate`],
    why: joined([caller.serviceLabel, caller.city, 'No estimate and no visit yet']),
    link: `/admin/leads?lead=${caller.leadId}`, subject: { type: 'lead', id: String(caller.leadId) },
    doneWhen: 'estimate_sent_or_booked', customerId: caller.customerId, refs: { leadId: String(caller.leadId) },
  }));
}

// The list above shows two weeks of callers. An older one is still waiting until an estimate, a visit or a person says so.
async function callersDone(conn, ids) {
  const { query } = await require('./lead-followup-queue').leadsWaitingForEstimate(conn);
  const waiting = new Set((await query.whereRaw('l.id::text = ANY(?::text[])', [ids]).select('l.id')).map((row) => String(row.id)));
  return new Map(ids.filter((id) => !waiting.has(id)).map((id) => [id, 'No longer waiting for an estimate']));
}

// The dashboard's own unpaid list, past due by more than 30 days. A bill a payer owes is not the customer's to be called about.
async function loadOverdueInvoices() {
  const { executeDashboardTool } = require('./intelligence-bar/dashboard-tools');
  const owed = await executeDashboardTool('get_outstanding_balances', { list_all: true });
  if (!owed || owed.error || !Array.isArray(owed.top_balances)) throw new Error('outstanding balances not read');
  const late = owed.top_balances.filter((row) => row.days_past_due > OVERDUE_DAYS);
  if (!late.length) return [];
  const payerBilled = new Set((await db('invoices').whereIn('id', late.map((row) => row.invoice_id))
    .where((q) => q.whereNotNull('payer_id').orWhereNotNull('payer_statement_id')).select('id')).map((row) => String(row.id)));
  return late.filter((row) => !payerBilled.has(String(row.invoice_id))).map((row) => item({
    id: row.invoice_id, area: 'Billing', name: row.customer, templates: [(who) => `${possessive(who)} invoice is overdue`],
    why: joined([money(row.amount), `Was due ${dayLabel(dateOnlyString(row.due_date))}`]),
    link: `/admin/invoices?invoice=${row.invoice_id}`, subject: { type: 'invoice', id: String(row.invoice_id) },
    doneWhen: 'invoice_paid', customerId: row.customer_id, refs: { invoiceId: String(row.invoice_id) },
  }));
}

async function loadOverdueVisits() {
  const { applyStaleVisitEligibility } = require('./stale-visit-sweep');
  const rows = await applyStaleVisitEligibility(db('scheduled_services as ss'), etDateString(), 'ss')
    .join('customers as c', 'c.id', 'ss.customer_id')
    .select('ss.id', 'ss.customer_id', 'ss.service_type', 'c.first_name', 'c.last_name', db.raw("to_char(ss.scheduled_date, 'YYYY-MM-DD') as day"));
  return rows.filter((row) => !isTest(nameOf(row))).map((row) => item({
    id: row.id, area: 'Schedule', name: nameOf(row) || 'A customer', templates: [(who) => `${possessive(who)} visit is overdue`],
    why: joined([row.service_type, `Was set for ${dayLabel(row.day)}`]),
    link: `/admin/schedule?date=${row.day}&appointment=${row.id}`, subject: { type: 'visit', id: String(row.id) },
    doneWhen: 'visit_closed_or_moved', customerId: row.customer_id, refs: { scheduledServiceId: String(row.id) },
  }));
}

const productItem = (row, { templates, why, link, doneWhen }) => item({
  id: row.id, area: 'Inventory', name: row.name, templates, why, link, doneWhen,
  subject: { type: 'check', id: `product:${row.id}` }, refs: { productId: String(row.id) },
});

// At or under its own low mark, or short for the booked visits in the forecast that still holds against today's count.
async function loadLowStock() {
  const forecast = await db('admin_alerts').where({ dedupe_key: 'waveguard_inventory_forecast', status: 'open' }).first('metadata');
  const needed = new Map((forecast?.metadata?.shortProducts || []).map((row) => [String(row.productId), row]));
  const rows = await db('products_catalog').whereNotNull('inventory_on_hand')
    .where((q) => q.whereRaw('inventory_on_hand <= low_stock_threshold').orWhereRaw('id::text = ANY(?::text[])', [[...needed.keys()]]))
    .select('id', 'name', 'inventory_on_hand', 'inventory_unit', 'low_stock_threshold');
  const stillLow = (row) => {
    if (row.low_stock_threshold != null && Number(row.inventory_on_hand) <= Number(row.low_stock_threshold)) return true;
    const need = needed.get(String(row.id));
    return Boolean(need) && (need.inventoryUnit !== row.inventory_unit || Number(row.inventory_on_hand) < Number(need.committedDemand));
  };
  return rows.filter(stillLow).map((row) => productItem(row, {
    templates: [(name) => `${name} is running low`],
    why: `${Number(row.inventory_on_hand)} ${String(row.inventory_unit || '').replace(/_/g, ' ')} left`.replace(/\s+/g, ' '),
    link: '/admin/inventory?tab=forecast', doneWhen: 'restocked',
  }));
}

async function loadUnitMissing() {
  const { applyUnitReviewQueueFilter } = require('./inventory-unit-review');
  const rows = await applyUnitReviewQueueFilter(db('products_catalog')).select('id', 'name');
  return rows.map((row) => productItem(row, {
    templates: [(name) => `${name} needs a unit`], why: 'Its stock count cannot be used until the unit is set.',
    link: '/admin/inventory?tab=unit-review', doneWhen: 'unit_set',
  }));
}

const signalList = (value) => {
  try { const list = typeof value === 'string' ? JSON.parse(value) : value; return Array.isArray(list) ? list : []; } catch { return []; }
};

async function loadMayCancel() {
  const { CUSTOMER_STAGES } = require('./customer-stages');
  const latest = db('customer_health_scores').distinctOn('customer_id').select('customer_id', 'churn_risk', 'churn_signals')
    .orderBy([{ column: 'customer_id' }, { column: 'scored_at', order: 'desc', nulls: 'last' }, { column: 'created_at', order: 'desc' }]).as('h');
  const rows = await db(latest).join('customers as c', 'c.id', 'h.customer_id')
    .where('c.active', true).whereNull('c.deleted_at').whereIn('c.pipeline_stage', CUSTOMER_STAGES).whereIn('h.churn_risk', RISK_LEVELS)
    .select('c.id', 'c.first_name', 'c.last_name', 'h.churn_signals');
  return rows.filter((row) => !isTest(nameOf(row))).map((row) => item({
    id: row.id, area: 'Customers', name: nameOf(row) || 'A customer', templates: [(who) => `${who} may cancel`],
    why: signalList(row.churn_signals).map((signal) => signal?.message).find(Boolean) || 'Their health score is low.',
    link: `/admin/customers?customerId=${row.id}`, subject: { type: 'customer', id: String(row.id) },
    doneWhen: 'customer_reached', customerId: row.id,
  }));
}

async function loadExpiringCards() {
  const { query } = await require('./dashboard-alerts').expiringCardsQuery(CARD_DAYS);
  const rows = await query.select('payment_methods.id', 'customers.id as customer_id', 'customers.first_name', 'customers.last_name');
  return rows.filter((row) => !isTest(nameOf(row))).map((row) => item({
    id: row.id, area: 'Billing', name: nameOf(row) || 'A customer', templates: [(who) => `${possessive(who)} card is expiring`],
    why: 'Auto Pay stops working at the end of the month unless they add a new card.',
    link: `/admin/customers?customerId=${row.customer_id}`, subject: { type: 'customer', id: String(row.customer_id) },
    doneWhen: 'card_updated', customerId: row.customer_id,
  }));
}

// An expired card still on Auto Pay is not done: it left the list above only because its month ended.
async function cardsDone(_conn, ids) {
  const { query } = await require('./dashboard-alerts').expiringCardsQuery(CARD_DAYS, { expiredToo: true });
  const waiting = new Set((await query.whereIn('payment_methods.id', ids).select('payment_methods.id')).map((row) => String(row.id)));
  return new Map(ids.filter((id) => !waiting.has(id)).map((id) => [id, 'Card was updated or is no longer used']));
}

// The review page's own pairs, each by its two customers: a new pair is new work even when the count is the same.
// If the "not a duplicate" answers cannot be read this throws, and the notification stays as it is.
async function loadDuplicates() {
  const groups = await require('./customer-dedupe').findDuplicateGroups(db, { failClosedOnDismissals: true });
  return groups.flatMap(({ winner, candidates }) => candidates.map(({ loser }) => ({ id: [winner.id, loser.id].sort().join(':') })));
}

const plural = (count, one, many) => `${count} ${count === 1 ? one : many}`;
const WORK_THE_LIST = 'Open the list to work through them.';

const KINDS = [
  { prefix: 'estimate-viewed:', category: 'estimate', raises: false, settled: estimatesSettledBy(viewedDone) },
  { prefix: 'estimate-declined:', category: 'estimate', raises: false, settled: estimatesSettledBy(declinedDone) },
  { prefix: 'estimate-expiring:', category: 'estimate', load: loadExpiring, settled: estimatesSettledBy(expiringDone), backlog: true,
    group: { area: 'Estimates', action: (n) => `${plural(n, 'more estimate expires', 'more estimates expire')} by tomorrow`, link: '/admin/pipeline?tab=estimates' } },
  // The morning unsent-drafts digest counts the older ones.
  { prefix: 'estimate-unsent:', category: 'estimate', load: loadUnsent, settled: unsentSettled, backlog: true, coveredBy: 'estimateId' },
  { prefix: 'needs-estimate:', category: 'lead', load: loadNeedsEstimate, backlog: true, coveredBy: 'leadId', settled: callersDone,
    group: { area: 'Leads', action: (n) => `${plural(n, 'older caller needs', 'older callers need')} an estimate`, link: '/admin/leads' } },
  { prefix: 'invoice-overdue:', category: 'billing', load: loadOverdueInvoices, backlog: true, done: 'Invoice was paid or closed',
    group: { area: 'Billing', action: (n) => `${plural(n, 'older invoice is', 'older invoices are')} overdue`, link: '/admin/invoices' } },
  // The nightly stale-visit sweep counts the older ones.
  { prefix: 'visit-overdue:', category: 'schedule', load: loadOverdueVisits, backlog: true, done: 'Visit was closed or moved' },
  { prefix: 'stock-low:', category: 'inventory', load: loadLowStock, backlog: true, done: 'Back in stock',
    group: { area: 'Inventory', action: (n) => `${plural(n, 'more product is', 'more products are')} running low`, link: '/admin/inventory?tab=forecast' } },
  { prefix: 'stock-unit:', category: 'inventory', load: loadUnitMissing, backlog: true, done: 'Unit was set',
    group: { area: 'Inventory', action: (n) => `${plural(n, 'more product needs', 'more products need')} a unit`, link: '/admin/inventory?tab=unit-review' } },
  { prefix: 'may-cancel:', category: 'customer', load: loadMayCancel, backlog: true, done: 'No longer at risk',
    group: { area: 'Customers', action: (n) => `${plural(n, 'more customer', 'more customers')} may cancel`, link: '/admin/customers?healthRisk=at_risk' } },
  { prefix: 'card-expiring:', category: 'billing', load: loadExpiringCards, backlog: true, settled: cardsDone,
    group: { area: 'Billing', action: (n) => `${plural(n, 'more card is', 'more cards are')} expiring`, link: '/admin/customers' } },
  { prefix: 'customer-duplicate:', category: 'customer', load: loadDuplicates, groupOnly: true, done: 'Duplicates were reviewed',
    group: { area: 'Customers', action: (n) => `${plural(n, 'possible duplicate', 'possible duplicates')} to review`, link: '/admin/customers/duplicates' } },
  ...CHECK_KINDS,
];

// These also close once a person called, texted or emailed the customer back (admin-alert-relevance.js).
const CONTACT_CLOSES = [['estimate-viewed:', 'estimate'], ['estimate-declined:', 'estimate'], ['estimate-expiring:', 'estimate'], ['may-cancel:', 'customer']];

module.exports = { KINDS, CONTACT_CLOSES, WORK_THE_LIST, estimateItem, priceLabel, joined };
