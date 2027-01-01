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
 *   refresh   true: the words of a bell that stands follow the record, and it does not ring again.
 *   dailyLimit { rings, prefixes }: these kinds together ring at most this often in one Eastern day; the rest wait.
 */

const db = require('../models/db');
const { fitAction } = require('./admin-alert-names');
const { callButtons } = require('./alert-call-button');
const { CHECK_KINDS } = require('./attention-bell-checks');
const { DISPATCH_ALERT_KINDS } = require('./dispatch-alert-bell-kinds');
const { DUPLICATE_KINDS } = require('./duplicate-bell-kinds');
const { TRUCK_KINDS, loadLowTrucks } = require('./truck-bell-kinds');
const { STUCK_MESSAGE_KINDS } = require('./stuck-message-bell-kinds');
const { PAYER_UNCONFIRMED_KIND } = require('./booking-payer');
const { PAYER_NOT_TOLD_KIND } = require('./payer-visit-notice');
const { UNBILLED_VISIT_KIND } = require('./unbilled-visit-bell');
const { FAILING_CODE_KIND } = require('./gate-code-results');
const { SITEONE_READY_KIND } = require('./procurement/siteone-ready');
const { ORDER_LATE_KIND } = require('./procurement/late-orders');
const { INTERNAL_TEST_CUSTOMERS } = require('./internal-test-customers');
const { quoteCustomerLeftSql } = require('./customer-stages');
const { etDateString, addETDays, dateOnlyString } = require('../utils/datetime-et');

const OVERDUE_DAYS = 30;
const CARD_DAYS = 7;
const MAX_SEND_TRIES = 5; // invoice.js processScheduledSends stops picking a bill up here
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

// One bell's words and record. `templates` take the person's or product's name, longest first (fitAction).
function item({ id, area, name, templates, why, link, subject, doneWhen, dueDate, customerId = null, refs = {} }) {
  const call = callButtons({ customerId, ...refs });
  const spec = {
    area, severity: 'needs-you', who: 'person', action: fitAction(area, name, templates), why, link, subject, doneWhen,
    // One tap calls (owner 2026-12-24: "no pop-ups. It's click to call"): no question first.
    ...(call && { buttons: { ...call, items: call.items.map(({ prompt: _asked, ...button }) => button) } }),
  };
  return { id: String(id), spec, metadata: { ...(customerId ? { customerId } : {}), ...(dueDate ? { dueDate } : {}), ...refs } };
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
    .select('id', 'status', 'sent_at', 'accepted_at', 'archived_at', 'expires_at', conn.raw(`${quoteCustomerLeftSql('estimates')} AS customer_left`));
  const byId = new Map(rows.map((row) => [String(row.id), row]));
  const now = new Date();
  return new Map(ids.map((id) => [id, reasonOf(byId.get(id), now) || (byId.get(id).customer_left ? 'The customer left' : null)]).filter(([, reason]) => reason));
};

/* The records each kind is true for now. */

async function loadExpiring() {
  const now = new Date();
  const rows = await db('estimates as e').leftJoin('customers as c', 'c.id', 'e.customer_id')
    .whereNull('e.archived_at').whereNull('e.accepted_at').whereIn('e.status', ['sent', 'viewed'])
    .where('e.expires_at', '>', now)
    .whereRaw("(e.expires_at AT TIME ZONE 'America/New_York')::date <= ?::date", [etDateString(addETDays(now, 1))])
    .whereRaw(`NOT ${quoteCustomerLeftSql('e')}`)
    // A self-serve quote nobody delivered carries a no-follow-up contract (dashboard-alerts.js, C4).
    .where(require('./self-serve-estimates').whereNotUndeliveredSelfServe('e'))
    .select('e.id', 'e.customer_id', 'e.customer_name', 'e.customer_phone', 'e.monthly_total', 'e.onetime_total', 'e.expires_at', 'e.viewed_at', 'c.first_name', 'c.last_name');
  return rows.filter((row) => !isTest(row.customer_name) && !isTest(nameOf(row))).map((row) => {
    const day = dayLabel(etDateString(new Date(row.expires_at)));
    return estimateItem(row, {
      templates: [(who) => `${possessive(who)} estimate expires ${day}`],
      why: row.viewed_at ? 'They have opened it.' : 'They have not opened it.',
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
    why: joined([draft.serviceInterest, draft.needsPrice && 'Needs a price']) || 'It is written and waiting to go out.',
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
    why: money(row.amount), dueDate: dateOnlyString(row.due_date),
    link: `/admin/invoices?invoice=${row.invoice_id}`, subject: { type: 'invoice', id: String(row.invoice_id) },
    doneWhen: 'invoice_paid', customerId: row.customer_id, refs: { invoiceId: String(row.invoice_id) },
  }));
}

// A scheduled bill the sender gave up on: five failed tries, or a send that stopped partway, so the customer may or may not have
// it. Either way nothing sends it again by itself. A bill behind a customer hold that still has its own bell is left to that one.
async function loadUnsentInvoices() {
  const { STALE_SEND_PARK_ERROR, invoiceAmountDue } = require('./invoice-helpers');
  const rows = await db('invoices as i').leftJoin('customers as c', 'c.id', 'i.customer_id')
    .where('i.status', 'scheduled').whereNull('i.archived_at')
    .whereRaw("COALESCE(i.scheduled_send_error, '') NOT LIKE 'chemical_addon_review:%'")
    .where((q) => q.where('i.scheduled_send_attempts', '>=', MAX_SEND_TRIES)
      .orWhere((parked) => parked.whereNull('i.scheduled_send_at').whereRaw('starts_with(i.scheduled_send_error, ?)', [STALE_SEND_PARK_ERROR])))
    .whereNotExists(function ownHoldBell() {
      this.select(1).from('notifications as n').where('n.recipient_type', 'admin').whereNull('n.done_at')
        .whereRaw("split_part(n.metadata->>'dedupeKey', ':', 1) IN ('hold-claim-stranded', 'hold-claim-maybe-stuck')")
        .whereRaw("split_part(n.metadata->>'dedupeKey', ':', 2) = i.id::text");
    })
    .select('i.id', 'i.total', 'i.credit_applied', 'i.amount_paid', 'i.scheduled_send_at', 'c.first_name', 'c.last_name');
  return rows.filter((row) => !isTest(nameOf(row))).map((row) => item({
    id: row.id, area: 'Billing', name: nameOf(row) || 'A customer', templates: [(who) => `${possessive(who)} invoice did not send`],
    // Parked partway through a send: a second copy could reach a customer who already has the first.
    why: `${money(invoiceAmountDue(row))} ${row.scheduled_send_at ? `failed to send ${MAX_SEND_TRIES} times.` : 'may have reached them already, so check before you send it again.'}`,
    link: `/admin/invoices?invoice=${row.id}`, subject: { type: 'invoice', id: String(row.id) },
    doneWhen: 'invoice_sent', refs: { invoiceId: String(row.id) },
  }));
}

// One stop, one alert (owner 2026-12-27): the visits of one customer, day and address share one id, the lowest of
// them all, open or not, so finishing one of them neither closes the alert nor rings a new one.
const STOP_ID = `(SELECT MIN(s.id::text) FROM scheduled_services s WHERE s.customer_id = ss.customer_id AND s.scheduled_date = ss.scheduled_date
  AND s.property_id IS NOT DISTINCT FROM ss.property_id
  AND lower(concat_ws('|', s.service_address_line1, NULLIF(s.service_address_line2, ''), s.service_address_zip)) = lower(concat_ws('|', ss.service_address_line1, NULLIF(ss.service_address_line2, ''), ss.service_address_zip)))`;

async function loadOverdueVisits() {
  const { applyStaleVisitEligibility } = require('./stale-visit-sweep');
  const rows = await applyStaleVisitEligibility(db('scheduled_services as ss'), etDateString(), 'ss')
    .join('customers as c', 'c.id', 'ss.customer_id').orderBy('ss.id')
    .select('ss.id', 'ss.customer_id', 'ss.service_type', 'c.first_name', 'c.last_name', db.raw("to_char(ss.scheduled_date, 'YYYY-MM-DD') as day"), db.raw(`${STOP_ID} as stop_id`));
  const stops = new Map();
  for (const row of rows.filter((r) => !isTest(nameOf(r)))) stops.set(row.stop_id, [...(stops.get(row.stop_id) || []), row]);
  return [...stops].map(([stopId, [row, ...more]]) => item({
    id: stopId, area: 'Schedule', name: nameOf(row) || 'A customer', templates: [(who) => `${possessive(who)} visit is overdue`],
    why: more.length ? 'More than one service was open at this stop.' : row.service_type || 'It is still open.', dueDate: row.day,
    link: `/admin/schedule?date=${row.day}&appointment=${row.id}`, subject: { type: 'visit', id: String(row.id) },
    doneWhen: 'visit_closed_or_moved', customerId: row.customer_id, refs: { scheduledServiceId: String(row.id) },
  }));
}

const productItem = (row, { templates, why, link, doneWhen }) => item({
  id: row.id, area: 'Inventory', name: row.name, templates, why, link, doneWhen,
  subject: { type: 'check', id: `product:${row.id}` }, refs: { productId: String(row.id) },
});

// In use and at or under its own low mark, or short for the booked visits in the forecast that still holds against today's count.
async function loadLowStock() {
  const forecast = await db('admin_alerts').where({ dedupe_key: 'waveguard_inventory_forecast', status: 'open' }).first('metadata');
  const needed = new Map((forecast?.metadata?.shortProducts || []).map((row) => [String(row.productId), row]));
  const rows = await db('products_catalog').whereNotNull('inventory_on_hand')
    .where((q) => q.whereRaw('active IS NOT FALSE AND inventory_on_hand <= low_stock_threshold').orWhereRaw('id::text = ANY(?::text[])', [[...needed.keys()]]))
    .select('id', 'name', 'inventory_on_hand', 'inventory_unit', 'low_stock_threshold');
  const stillLow = (row) => {
    if (row.low_stock_threshold != null && Number(row.inventory_on_hand) <= Number(row.low_stock_threshold)) return true;
    const need = needed.get(String(row.id));
    return Boolean(need) && (need.inventoryUnit !== row.inventory_unit || Number(row.inventory_on_hand) < Number(need.committedDemand));
  };
  const low = rows.filter(stillLow);
  const company = low.map((row) => productItem(row, {
    templates: [(name) => `${name} is running low`],
    why: `${Number(row.inventory_on_hand)} ${String(row.inventory_unit || '').replace(/_/g, ' ')} left`.replace(/\s+/g, ' '),
    link: '/admin/inventory?tab=forecast', doneWhen: 'restocked',
  }));
  return [...company, ...await loadLowTrucks(new Set(low.map(({ id }) => id)))];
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

// A saved card was not charged because the bill's promo code could not be applied (promo-charge-bell.js rings it).
const PROMO_CHARGE_BLOCKED_PREFIX = 'promo-charge-blocked:';
const promoChargeBlockedItem = (row) => item({
  id: row.id, area: 'Billing', name: nameOf(row) || 'A customer',
  templates: [(who) => `${possessive(who)} card was not charged`, (who) => `${who}: card not charged`],
  why: `The promo code on ${row.invoice_number} did not apply, so charge it again or switch the code off in Discounts.`,
  link: `/admin/invoices?invoice=${row.id}`, subject: { type: 'invoice', id: String(row.id) },
  doneWhen: 'promo_code_settled', refs: { invoiceId: String(row.id) },
});

// Done once no code waits on the bill (applied, or cancelled as dead) or the bill itself is paid or closed.
async function promoChargesUnblocked(conn, ids) {
  const { isInvoiceCollectibleStatus } = require('./invoice-helpers');
  const waiting = await conn('invoice_promo_codes as p').join('invoices as i', 'i.id', 'p.invoice_id')
    .whereIn('i.id', ids).where('p.status', 'entered').whereNull('i.archived_at').select('i.id', 'i.status');
  const blocked = new Set(waiting.filter((row) => isInvoiceCollectibleStatus(row.status)).map((row) => String(row.id)));
  return new Map(ids.filter((id) => !blocked.has(id)).map((id) => [id, 'Promo code was settled, or the invoice was paid or closed']));
}

// An expired card still on Auto Pay is not done: it left the list above only because its month ended.
async function cardsDone(_conn, ids) {
  const { query } = await require('./dashboard-alerts').expiringCardsQuery(CARD_DAYS, { expiredToo: true });
  const waiting = new Set((await query.whereIn('payment_methods.id', ids).select('payment_methods.id')).map((row) => String(row.id)));
  return new Map(ids.filter((id) => !waiting.has(id)).map((id) => [id, 'Card was updated or is no longer used']));
}

// The bank withdrew its approval, which turned Auto Pay off (stripe-webhook.js handleMandateUpdated), and it is still off.
// Judged by the newest on/off record, so a customer whom staff or their own choice turned off later is not listed.
async function loadEndedBankApprovals() {
  const lastSwitch = db('autopay_log').distinctOn('customer_id').select('customer_id', 'event_type', 'details')
    .whereIn('event_type', ['autopay_enabled', 'autopay_disabled'])
    .orderBy([{ column: 'customer_id' }, { column: 'created_at', order: 'desc' }]).as('s');
  const rows = await db(lastSwitch).join('customers as c', 'c.id', 's.customer_id')
    .where({ 's.event_type': 'autopay_disabled', 'c.active': true, 'c.autopay_enabled': false }).whereNull('c.deleted_at')
    .whereRaw("s.details->>'source' = 'ach_mandate_revoked'")
    .select('c.id', 'c.first_name', 'c.last_name');
  return rows.filter((row) => !isTest(nameOf(row))).map((row) => item({
    id: row.id, area: 'Billing', name: nameOf(row) || 'A customer', templates: [(who) => `${possessive(who)} Auto Pay stopped`],
    why: 'Their bank approval ended, so Auto Pay stays off until they add a way to pay.',
    link: `/admin/customers?customerId=${row.id}`, subject: { type: 'customer', id: String(row.id) },
    doneWhen: 'autopay_back_on', customerId: row.id,
  }));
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
  { prefix: 'invoice-unsent:', category: 'billing', load: loadUnsentInvoices, backlog: true, done: 'Invoice was sent, scheduled again or closed',
    group: { area: 'Billing', action: (n) => `${plural(n, 'more invoice', 'more invoices')} did not send`, link: '/admin/invoices' } },
  { prefix: PROMO_CHARGE_BLOCKED_PREFIX, category: 'billing', raises: false, settled: promoChargesUnblocked },
  UNBILLED_VISIT_KIND,
  { prefix: 'visit-overdue:', category: 'schedule', load: loadOverdueVisits, backlog: true, done: 'Visit was closed or moved, or its stop has another alert',
    group: { area: 'Schedule', action: (n) => `${plural(n, 'more visit is', 'more visits are')} overdue`, link: '/admin/dispatch?tab=schedule&view=follow-ups' } },
  { prefix: 'stock-low:', category: 'inventory', load: loadLowStock, backlog: true, done: 'Back in stock',
    group: { area: 'Inventory', action: (n) => `${plural(n, 'more product is', 'more products are')} running low`, link: '/admin/inventory?tab=forecast' } },
  { prefix: 'stock-unit:', category: 'inventory', load: loadUnitMissing, backlog: true, done: 'Unit was set',
    group: { area: 'Inventory', action: (n) => `${plural(n, 'more product needs', 'more products need')} a unit`, link: '/admin/inventory?tab=unit-review' } },
  { prefix: 'may-cancel:', category: 'customer', load: loadMayCancel, backlog: true, done: 'No longer at risk',
    group: { area: 'Customers', action: (n) => `${plural(n, 'more customer', 'more customers')} may cancel`, link: '/admin/customers?healthRisk=at_risk' } },
  { prefix: 'card-expiring:', category: 'billing', load: loadExpiringCards, backlog: true, settled: cardsDone,
    group: { area: 'Billing', action: (n) => `${plural(n, 'more card is', 'more cards are')} expiring`, link: '/admin/customers' } },
  // Rare, and each one is money not being collected: always by name, so no backlog.
  { prefix: 'bank-approval-ended:', category: 'billing', load: loadEndedBankApprovals, done: 'Auto Pay was switched on or off since, or they are no longer a customer' },
  FAILING_CODE_KIND,
  SITEONE_READY_KIND,
  ORDER_LATE_KIND,
  PAYER_UNCONFIRMED_KIND,
  PAYER_NOT_TOLD_KIND,
  ...DISPATCH_ALERT_KINDS,
  ...DUPLICATE_KINDS,
  ...TRUCK_KINDS,
  ...STUCK_MESSAGE_KINDS,
  ...CHECK_KINDS,
];

// These also close once a person called, texted or emailed the customer back (admin-alert-relevance.js).
const CONTACT_CLOSES = [['estimate-viewed:', 'estimate'], ['estimate-declined:', 'estimate'], ['estimate-expiring:', 'estimate'], ['may-cancel:', 'customer']];

module.exports = { KINDS, CONTACT_CLOSES, WORK_THE_LIST, PROMO_CHARGE_BLOCKED_PREFIX, promoChargeBlockedItem, estimateItem, item };
