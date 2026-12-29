'use strict';

/**
 * The self-clearing bells about a message that was cut off (owner 2026-12-28). Entries for attention-bell-kinds.js, in
 * its format. These senders mark a message as taken before they send it, so a restart in between leaves the mark and no
 * message, and nothing sends it again by itself. A person looks at what the customer got and decides.
 *
 * Read-only: nothing here sends, calls or clears a mark. A mark younger than IN_PROGRESS_MS is a send still running. A
 * mark older than LOOKBACK_DAYS never rings; a bell already standing stays until its record is settled. The customer
 * may have the message (the restart can land right after the hand-off), so the words never say that it was not sent.
 */

const db = require('../models/db');
const { fitAction, fullName } = require('./admin-alert-names');
const { INTERNAL_TEST_CUSTOMERS } = require('./internal-test-customers');
const { etDateString } = require('../utils/datetime-et');

const IN_PROGRESS_MS = 30 * 60 * 1000;
const LOOKBACK_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;
const LIVE_VISITS = ['pending', 'confirmed'];
const CLOSED_INVOICES = ['paid', 'prepaid', 'void', 'processing', 'refunded', 'canceled', 'cancelled'];
const EMAILED = ['sent', 'delivered', 'opened', 'clicked', 'spam_report', 'unsubscribed'];

const WHY = 'The send was cut off, so check what they already got before you send it again.';
const possessive = (who) => `${who}${/s$/i.test(who) ? "'" : "'s"}`;
const isTest = (name) => INTERNAL_TEST_CUSTOMERS.includes(name.toLowerCase());
const customerLink = (row) => `/admin/customers?customerId=${row.customer_id}&tab=comms`;
const customerSubject = (row) => ({ type: 'customer', id: String(row.customer_id) });

// A text the provider took from this sender since the mark was made. `record` ties it to this very record: a customer can
// have two visits or two documents, and a text about one says nothing about the other.
const noTextSince = (query, sender, mark, record) => query.whereNotExists(function accepted() {
  this.select(1).from('messaging_audit_log as a').where('a.entry_point', sender).whereNotNull('a.sent_at')
    .whereRaw('a.customer_id = c.id').whereRaw(record).whereRaw('a.created_at >= ??', [mark]);
});

// An email the provider took: `match` ties the row to the record. With a mark, only one sent since then counts.
const noEmail = (query, match, mark) => query.whereNotExists(function emailed() {
  this.select(1).from('email_messages as m').whereRaw(match).whereIn('m.status', EMAILED);
  if (mark) this.whereRaw('COALESCE(m.sent_at, m.created_at) >= ??', [mark]);
});

const withCustomer = (query, owner) => query.join('customers as c', 'c.id', owner).whereNull('c.deleted_at')
  .select('c.id as customer_id', 'c.first_name', 'c.last_name');

/*
 * One entry per sender. `mark` is when the message was taken; `rows(conn)` are the records whose message was taken and
 * never finished, for work that still matters; `needed(conn, row)` is the part of that another module decides.
 */
const SENDERS = [
  {
    prefix: 'stuck-invoice-reminder:', category: 'billing', area: 'Billing', what: 'bill reminder', id: 's.id', mark: 's.touch_claimed_at',
    rows: (conn) => noEmail(withCustomer(conn('invoice_followup_sequences as s').join('invoices as i', 'i.id', 's.invoice_id'), 's.customer_id'),
      "starts_with(m.idempotency_key, 'invoice_followup_email:' || i.id::text || ':')", 's.touch_claimed_at')
      .whereNotIn('i.status', CLOSED_INVOICES).whereNull('i.archived_at').where('s.status', '<>', 'stopped')
      .whereNotExists(function accepted() {
        this.select(1).from('messaging_audit_log as a').where('a.entry_point', 'invoice_followup_sequence').whereNotNull('a.sent_at')
          .whereRaw('a.invoice_id = i.id::text').whereRaw('a.created_at >= s.touch_claimed_at');
      }).select('i.id as invoice_id'),
    link: (row) => `/admin/invoices?invoice=${row.invoice_id}`, subject: (row) => ({ type: 'invoice', id: String(row.invoice_id) }),
  },
  {
    // appointment-card-request.js stamps the request's sent_at once a text left, may have left or is queued for the morning.
    prefix: 'stuck-card-request:', category: 'billing', area: 'Billing', what: 'card request', id: 'v.id', mark: 'v.card_link_sent_at',
    rows: (conn) => withCustomer(conn('scheduled_services as v'), 'v.customer_id')
      .whereIn('v.status', LIVE_VISITS).where('v.scheduled_date', '>=', etDateString())
      .whereNotExists(function finished() {
        this.select(1).from('appointment_card_requests as r').whereRaw('r.scheduled_service_id = v.id')
          .where((q) => q.whereNotNull('r.sent_at').orWhere('r.status', '<>', 'pending'));
      }),
    needed: async (conn, row) => !(await require('./payment-method-consents').findConsentedChargeableCard(row.customer_id, { dbh: conn })),
  },
  {
    prefix: 'stuck-balance-reminder:', category: 'billing', area: 'Billing', what: 'balance reminder', id: 'v.id', mark: 'v.balance_reminder_sent_at',
    rows: (conn) => noEmail(noTextSince(withCustomer(conn('scheduled_services as v'), 'v.customer_id'), 'previsit_balance_reminder', 'v.balance_reminder_sent_at',
      "a.metadata->>'scheduled_service_id' = v.id::text"),
      "m.idempotency_key = 'billing.previsit_balance:' || v.id::text")
      .whereIn('v.status', LIVE_VISITS).where('v.scheduled_date', '>=', etDateString())
      // An earlier try can have delivered it: the ledger keeps that on its own row.
      .whereNotExists(function delivered() {
        this.select(1).from('collections_contact_ledger as l').whereRaw('l.customer_id = v.customer_id').where('l.source', 'previsit_balance_reminder')
          .whereRaw("l.metadata->>'scheduled_service_id' = v.id::text").whereRaw("l.metadata->>'delivered' = 'true'");
      }),
    needed: (conn, row) => require('./previsit-balance-reminder').previsitBalanceOwed(row.customer_id, conn),
  },
  {
    prefix: 'stuck-review-reminder:', category: 'customer', area: 'Customers', what: 'review reminder', id: 'r.id', mark: 'r.followup_reserved_at',
    rows: (conn) => noTextSince(withCustomer(conn('review_requests as r'), 'r.customer_id'), 'review_request_followup', 'r.followup_reserved_at',
      "a.metadata->>'review_request_id' = r.id::text")
      .whereNull('r.followup_delivered_at').whereNull('r.rated_at').whereRaw('c.has_left_google_review IS NOT TRUE'),
  },
  {
    prefix: 'stuck-moving-text:', category: 'customer', area: 'Customers', what: 'moving text', id: 'm.id', mark: 'm.pause_reminder_at',
    rows: (conn) => noTextSince(withCustomer(conn('customer_moves as m'), 'm.customer_id'), 'moving_address_reminder', 'm.pause_reminder_at',
      "a.metadata->>'move_id' = m.id::text")
      // The text asks for the new address: once it is in, or the move is over, nobody has to ask again.
      .where('m.status', 'submitted').whereNull('m.normalized_address').whereNull('m.pause_reminder_sent').whereNull('m.closed_at').whereNull('m.paused_at').where('m.move_out_date', '>=', etDateString()),
  },
  {
    prefix: 'stuck-estimate-email:', category: 'estimate', area: 'Estimates', what: 'follow-up email', id: 'k.id', mark: 'k.updated_at',
    rows: (conn) => noEmail(conn('estimate_second_look_sends as k').join('estimates as e', 'e.id', 'k.estimate_id').where('k.status', 'claimed'),
      "m.idempotency_key = 'estimate_second_look:' || k.batch_key || ':' || e.id::text")
      .whereNull('e.accepted_at').whereNull('e.archived_at').whereIn('e.status', ['sent', 'viewed'])
      .whereRaw('(e.expires_at IS NULL OR e.expires_at > now())')
      .select('e.id as estimate_id', 'e.customer_name as first_name'),
    link: (row) => `/admin/estimates?estimateId=${row.estimate_id}`, subject: (row) => ({ type: 'estimate', id: String(row.estimate_id) }),
  },
  {
    // lifecycle-email-sweeps.js holds a copy that may have gone out. One the office was already told about does not ring.
    prefix: 'stuck-accepted-copy:', category: 'estimate', area: 'Estimates', what: 'acceptance email', id: 'k.id', mark: 'k.queued_at',
    rows: (conn) => noEmail(conn('estimate_acceptances as a').join('estimates as e', 'e.id', 'a.estimate_id')
      .joinRaw("JOIN email_messages k ON starts_with(k.idempotency_key, 'estimate.accepted_onboarding:' || e.id::text || ':acc:' || a.id::text)"),
    "starts_with(m.idempotency_key, 'estimate.accepted_onboarding:' || e.id::text || ':acc:' || a.id::text)")
      .whereIn('k.status', ['queued', 'failed']).whereNull('a.copy_emailed_at').whereNull('a.copy_escalated_at')
      .select('k.status', 'k.queued_at', 'k.error_message', 'k.send_attempt_token', 'k.provider_handoff_phase', 'k.provider_handoff_attempt_token',
        'k.provider_retry_count', 'k.provider_retry_next_at', 'k.provider_retry_exhausted_at', 'e.id as estimate_id', 'e.customer_name as first_name'),
    needed: (conn, row) => require('./lifecycle-email-sweeps').heldCopySend([row])?.retryable === false,
    link: (row) => `/admin/estimates?estimateId=${row.estimate_id}`, subject: (row) => ({ type: 'estimate', id: String(row.estimate_id) }),
  },
  {
    prefix: 'stuck-lead-email:', category: 'lead', area: 'Leads', what: 'follow-up email', id: 'k.id', mark: 'k.updated_at',
    rows: (conn) => noEmail(conn('lead_followup_winback_sends as k').join('leads as l', 'l.id', 'k.lead_id').where('k.status', 'claimed'),
      "m.idempotency_key = 'lead_followup_winback:' || k.batch_key || ':' || l.id::text")
      .whereNull('l.deleted_at').whereNull('l.converted_at').whereIn('l.status', ['unresponsive', 'new', 'contacted'])
      .whereRaw("COALESCE(l.lost_reason, 'no_response') = 'no_response'").select('l.id as lead_id', 'l.first_name', 'l.last_name'),
    link: (row) => `/admin/leads?lead=${row.lead_id}`, subject: (row) => ({ type: 'lead', id: String(row.lead_id) }),
  },
  {
    prefix: 'stuck-payment-call:', category: 'billing', area: 'Billing', what: 'late payment call', id: 'k.id', mark: 'k.updated_at',
    rows: (conn) => withCustomer(conn('collection_cases as k'), 'k.customer_id').where('k.current_state', 'dialing')
      // Every bill the call was about is settled: nobody has to be called again.
      .whereRaw(`(k.eligible_invoice_ids IS NULL OR EXISTS (SELECT 1 FROM invoices i WHERE k.eligible_invoice_ids @> to_jsonb(i.id::text)
        AND i.customer_id = k.customer_id AND NOT (i.status = ANY(?::text[]))))`, [CLOSED_INVOICES]),
    action: (who) => `${possessive(who)} late payment call did not finish`,
    why: 'It was cut off, so check if they were reached before anyone calls again.',
  },
  {
    // The link is made right before the send, so a claim with a link and no "sent" event is the one never taken again.
    prefix: 'stuck-document-reminder:', category: 'customer', area: 'Customers', what: 'document reminder', id: 'k.id', mark: 'k.created_at',
    rows: (conn) => noEmail(noTextSince(withCustomer(conn('customer_contract_events as k').join('customer_contracts as d', 'd.id', 'k.contract_id'), 'd.customer_id'),
      'document_request_manual_reminder', 'k.created_at', "a.metadata->>'contractId' = d.id::text"), "m.trigger_event_id = 'customer_contract:' || d.id::text", 'k.created_at')
      .where('k.event_type', 'reminder_claimed').whereIn('d.status', ['sent', 'viewed'])
      .whereRaw('(d.share_token_expires_at IS NULL OR d.share_token_expires_at > now())')
      .whereExists(function linked() {
        this.select(1).from('customer_contract_events as x').whereRaw('x.contract_id = k.contract_id').where('x.event_type', 'share_link_created')
          .whereRaw("x.metadata->>'action' = 'reminder'").whereRaw('x.created_at >= k.created_at');
      })
      .whereNotExists(function finished() {
        this.select(1).from('customer_contract_events as x').whereRaw('x.contract_id = k.contract_id').whereRaw('x.created_at >= k.created_at')
          .whereIn('x.event_type', ['reminder_sent', 'email_sent', 'sms_sent']);
      }),
  },
  {
    // billing-text-leg-dedupe.js: the text claim of the notice that a termite renewal card was declined.
    prefix: 'stuck-renewal-text:', category: 'billing', area: 'Billing', what: 'renewal card text', id: 'k.id', mark: 'k.created_at',
    rows: (conn) => withCustomer(conn('sms_log as k'), 'k.customer_id').where('k.status', 'sending')
      .whereRaw("k.metadata->>'billing_text_leg_claim' = 'true'").whereRaw("k.metadata->>'release_pending' IS DISTINCT FROM 'true'")
      .whereRaw("k.metadata->>'acceptedProviderMessageId' IS NULL")
      .whereRaw("starts_with(k.metadata->>'notificationEventKey', 'termite_annual_renewal_charge_failed:')")
      // Paid, or the renewal is no longer waiting for a payment: the text about it is moot.
      .whereNotExists(function settledTerm() {
        this.select(1).from('annual_prepay_terms as t').leftJoin('invoices as i', 'i.id', 't.prepay_invoice_id')
          .whereRaw("k.metadata->>'notificationEventKey' = 'termite_annual_renewal_charge_failed:' || t.id::text")
          .where((q) => q.where('t.status', '<>', 'payment_pending').orWhereIn('i.status', CLOSED_INVOICES));
      }).select(conn.raw("k.metadata->>'notificationEventKey' as event_key")),
    needed: async (conn, row) => !(await require('./messaging/billing-text-leg-dedupe').findAcceptedBillingTextLeg(conn, row.customer_id, row.event_key)),
  },
];

const stuck = (sender, conn) => sender.rows(conn).select(`${sender.id} as id`)
  .where(sender.mark, '<', new Date(Date.now() - IN_PROGRESS_MS));

// The rows of a query that still need a person.
async function stillNeeded(sender, conn, query) {
  const rows = await query;
  if (!sender.needed) return rows;
  const kept = [];
  for (const row of rows) if (await sender.needed(conn, row)) kept.push(row);
  return kept;
}

function itemFor(sender, row) {
  const templates = [sender.action || ((who) => `${possessive(who)} ${sender.what} may not have sent`), (who) => `check ${possessive(who)} ${sender.what}`];
  const spec = {
    area: sender.area, severity: 'needs-you', who: 'person', action: fitAction(sender.area, fullName(row) || 'A customer', templates),
    why: sender.why || WHY, link: (sender.link || customerLink)(row), subject: (sender.subject || customerSubject)(row), doneWhen: 'message_settled',
  };
  return { id: String(row.id), spec, metadata: row.customer_id ? { customerId: row.customer_id } : {} };
}

const kindOf = (sender) => ({
  prefix: sender.prefix,
  category: sender.category,
  load: async () => {
    const rows = await stillNeeded(sender, db, stuck(sender, db).where(sender.mark, '>=', new Date(Date.now() - LOOKBACK_DAYS * DAY_MS)));
    return rows.filter((row) => !isTest(fullName(row) || '')).map((row) => itemFor(sender, row));
  },
  settled: async (conn, ids) => {
    const rows = await stillNeeded(sender, conn, stuck(sender, conn).whereRaw('??::text = ANY(?::text[])', [sender.id, ids]));
    const waiting = new Set(rows.map((row) => String(row.id)));
    return new Map(ids.filter((id) => !waiting.has(id)).map((id) => [id, 'The message was sent, or is no longer needed']));
  },
});

module.exports = { STUCK_MESSAGE_KINDS: SENDERS.map(kindOf) };
