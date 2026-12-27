/**
 * Zelle payment reconciler — one decision table, one money path (the email-notice
 * route was dropped by the owner 2026-09-27 and its code removed 2026-11-26).
 *
 *   - The Plaid bank feed (GATE_ZELLE_BANK_RECONCILE): the hourly Plaid sync
 *     stages the account's posted transactions, then reconcileZelleBankFeed()
 *     reads each new Zelle credit on a bank account ("Zelle money received
 *     from <payer>", services/zelle-notice.js parseZelleBankPayer). The feed is
 *     the trust — the row came from the bank through Plaid — and a bank line
 *     carries no memo, so only the amount + name rule can auto-apply.
 *
 * Money never rides an LLM verdict. Decision order — hands-off rule
 * (CLAUDE.md 14): the one exact, corroborated match auto-applies silently with
 * a full audit trail; every exception parks for a human with the candidates
 * it found.
 *
 *   1. gate off                         → the bank feed is not scanned
 *   2. not a notice (marker text)       → false
 *      initial-sync history (backfill)  → false (old notices are never a live
 *                                         money signal against today's invoices)
 *      bank feed: only credits dated in the last 14 days and no earlier than
 *      2 days before the account was linked are read, so the first sync's
 *      history never becomes a notice
 *   3. untrusted sender (email only)    → parked `sender_unverified`, return FALSE
 *                                         (normal classification / spam handling still runs)
 *   4. template not parseable           → parked `parse_failed` (bank feed: the line
 *                                         names no payer; the amount still lists candidates)
 *   5. same payer + amount applied <14d → parked `possible_duplicate`
 *      (re-checked right before settlement; one invoice takes one notice —
 *      partial UNIQUE index — so two copies of one transfer never both settle,
 *      whichever source each copy came from);
 *      the matched customer already has a Zelle-paid invoice at these cents
 *      <14d (the operator recorded the transfer by hand before the sync saw
 *      it)                         → parked `possible_duplicate`
 *      too old when first decided (email: received more than 48h ago — a sync
 *      outage, an expired Gmail history cursor; bank feed: posted on a day
 *      that began more than 72h ago — the feed carries the posting DAY, and
 *      Plaid can deliver a day or more late) → parked `stale_notice` — never
 *      auto-settled against today's invoices
 *   6. exact-cent open self-pay invoices (services/open-balance.js):
 *        memo carries exactly one of them → apply (memo_invoice_number)
 *        memo carries several of them     → parked `multiple_matches` (never
 *                                           falls through to name matching)
 *        exactly one whose customer name corroborates the payer → apply (amount_name)
 *        none exact                         → parked `no_match`
 *        exact but none corroborate         → parked `name_mismatch`
 *        several corroborate                → parked `multiple_matches`
 *   7. apply = recordManualPayment(..., { method: 'zelle', sendReceipt: true,
 *      via: 'both' }) — the operator's Add-payment path, receipt included
 *      (owner ruling 2026-09-02, recorded on the gate). A refusal (PI in
 *      flight, lost race, …) parks `apply_failed` with the reason.
 *   8. after the pass, a parked bank credit whose invoice staff already marked
 *      paid by Zelle is linked to that invoice — no payment, no receipt
 *      (services/zelle-recorded-link.js).
 *
 * At-most-once: the inbound_payment_notices row is claimed FIRST (email_id or
 * plaid_transaction_id UNIQUE, status 'processing', a fresh claim_token) and
 * only the claimant decides; a second sync of the same message or transaction
 * can never apply twice. A bank row whose claim insert failed has no notice,
 * so the next hourly pass reads it again; a claim left `processing` is
 * parked by the stale sweep. Every settle / close / park update requires the
 * claim_token, so a worker whose claim was swept and RECLAIMED by the
 * operator can never consume the new claim. The notice row + (email) the
 * emails.auto_action stamp + the payments ledger row from recordManualPayment
 * are the audit trail.
 *
 * Alerts (docs/admin-notifications.md): a parked notice is a needs-you Billing
 * row, one per notice, closed by the Invoices-page Apply / Ignore. A bank-feed
 * notice with no candidate invoice at all is FYI: a mixed personal account's
 * transfers would otherwise ring every time; it waits on the Invoices page
 * card. An auto-applied notice is good news — FYI, no row; the notice, the
 * invoice and the payments ledger are the record — unless its receipt
 * outcome is unknown, which is a needs-you row.
 */
const { randomUUID } = require('crypto');
const db = require('../models/db');
const logger = require('./logger');
const {
  memoInvoiceNumbers,
  isZelleBankCredit, parseBareNameAccounts, parseBankZellePayer,
} = require('./zelle-notice');
const { normalizeNamePart, normalizeNameFolded, payerNameCorroborates, payerLastNameMatches, isSimpleWholeSurname, samePayerIdentity } = require('../utils/name-match');
const { openSelfPayInvoicesByAmountDue, rowIsSelfPayDue, MAX_AMOUNT_CANDIDATES } = require('./open-balance');
const { invoiceAmountDue } = require('./invoice-helpers');
const { raiseAdminAlert } = require('./admin-alert-compose');
const { fitAction } = require('./admin-alert-names');
const { parseETDateTime, etDateString, addETDays } = require('../utils/datetime-et');

const RECORDED_BY = 'zelle-notice-reconciler';
const BANK_SOURCE = 'plaid_zelle';
const DUPLICATE_WINDOW_DAYS = 14;
const STALE_NOTICE_MS = 48 * 60 * 60 * 1000;
const NEAR_AMOUNT_TOLERANCE_CENTS = 500;
const BANK_STALE_MS = 72 * 60 * 60 * 1000;
const BANK_LOOKBACK_DAYS = 14;
const BANK_LINK_GRACE_DAYS = 2;
const LAST_NAME_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const MISMATCH_CHECK_WINDOW_DAYS = 30;
const DEFAULT_LAST_NAME_DENY = Object.freeze(['benetti']);
// Rows one hourly page reads (Zelle credits in the 14-day window); keyset
// pagination advances past rejected non-person credits up to MAX_SCAN_PAGES.
const BANK_SCAN_LIMIT = 500;
const MAX_SCAN_PAGES = 20;
const BANK_CHANGED_ERROR = 'The bank changed or withdrew this transaction, or Bank Import set it aside, after it was read — check the bank account before applying it';
// No bank change pending (plaidModified / plaidRemoved) or dismissed (plaidDismissed) on bank_transactions as bt.
const BANK_CHANGE_NONE_SQL = "bt.suggestion->'plaidModified' IS NULL AND bt.suggestion->'plaidRemoved' IS NULL AND bt.suggestion->'plaidDismissed' IS NULL";

function isZelleBankReconcileEnabled(env = process.env) {
  return require('../config/feature-gates').zelleBankReconcileLive(env);
}

function isZelleLastNameMatchEnabled(env = process.env) {
  return require('../config/feature-gates').zelleLastNameMatchLive(env);
}

function deniedLastNamesFromEnv(env = process.env) {
  const set = new Set(DEFAULT_LAST_NAME_DENY);
  const extra = String(env.ZELLE_LAST_NAME_DENY_SURNAMES || '').split(',');
  for (const raw of extra) {
    const norm = normalizeNameFolded(raw);
    if (norm) set.add(norm);
  }
  return set;
}

function bareNameAccountsFromEnv(env = process.env) {
  return parseBareNameAccounts(env.ZELLE_BARE_NAME_ACCOUNTS);
}

function customerName(row) {
  return [row.customer_first_name, row.customer_last_name].filter(Boolean).join(' ');
}

function candidateEntry(row, { exactAmount, nameMatch, lastNameMatch = false }) {
  return {
    invoice_id: row.id,
    invoice_number: row.invoice_number,
    customer_id: row.customer_id,
    customer_name: customerName(row),
    amount_due_cents: Math.round(invoiceAmountDue(row) * 100),
    status: row.status,
    service_date: row.service_date || null,
    created_at: row.created_at || null,
    exact_amount: exactAmount,
    name_match: nameMatch,
    last_name_match: Boolean(lastNameMatch),
  };
}

function candidateRank(c) {
  if (c.exact_amount && c.name_match) return 0;
  if (c.exact_amount && c.last_name_match) return 1;
  if (c.exact_amount) return 2;
  if (c.name_match) return 3;
  if (c.last_name_match) return 4;
  return 5;
}

function candidateRecencyKey(c, refMs) {
  const raw = c.service_date || c.created_at;
  const ts = raw ? new Date(raw).getTime() : NaN;
  if (!Number.isFinite(ts)) return Number.MAX_SAFE_INTEGER;
  return Number.isFinite(refMs) ? Math.abs(refMs - ts) : -ts;
}

async function extraExactCandidateRows(amountCents, initialRows) {
  const extra = [];
  let after = nextOpenInvoiceCursor(initialRows);
  for (let page = 1; after && page < MAX_SCAN_PAGES; page += 1) {
    const batch = await openSelfPayInvoicesByAmountDue(amountCents, { after });
    for (const r of batch) {
      if (await rowIsSelfPayDue(r.customer_id, r)) extra.push(r);
    }
    after = nextOpenInvoiceCursor(batch);
  }
  return extra;
}

async function buildCandidates(parsed, exactRows, { receivedAt = null, fallbackMs = null, rawExactPage = null } = {}) {
  const receivedAtMs = receivedAt ? new Date(receivedAt).getTime() : fallbackMs;
  const allExact = rawExactPage && rawExactPage.length >= MAX_AMOUNT_CANDIDATES
    ? [...exactRows, ...(await extraExactCandidateRows(parsed.amountCents, rawExactPage))] : exactRows;
  const seen = new Set(allExact.map((r) => r.id));
  const toEntry = (r, exactAmount) => {
    const cust = { first_name: r.customer_first_name, last_name: r.customer_last_name };
    return candidateEntry(r, { exactAmount, nameMatch: payerNameCorroborates(parsed.payerName, cust), lastNameMatch: payerLastNameMatches(parsed.payerName, cust) });
  };
  const exact = allExact.map((r) => toEntry(r, true));
  const near = [];
  for (const r of await openSelfPayInvoicesByAmountDue(parsed.amountCents, { toleranceCents: NEAR_AMOUNT_TOLERANCE_CENTS })) {
    if (!seen.has(r.id) && await rowIsSelfPayDue(r.customer_id, r)) near.push(toEntry(r, false));
  }
  return [...exact, ...near]
    .map((entry, idx) => ({ entry, idx }))
    .sort((a, b) => candidateRank(a.entry) - candidateRank(b.entry) || candidateRecencyKey(a.entry, receivedAtMs) - candidateRecencyKey(b.entry, receivedAtMs) || a.idx - b.idx)
    .slice(0, MAX_AMOUNT_CANDIDATES)
    .map(({ entry }) => entry);
}

// A bank-feed notice has no email row — nothing to stamp.
async function stampEmail(emailId, autoAction) {
  if (!emailId) return;
  await db('emails').where({ id: emailId }).update({
    auto_action: autoAction,
    classification: 'other',
    updated_at: new Date(),
  }).catch((err) => logger.warn(`[zelle-notice] auto_action stamp failed for ${emailId}: ${err.message}`));
}

// ── Admin alerts (docs/admin-notifications.md) ─────────────────────────────

const usd = (cents) => `$${(cents / 100).toFixed(2)}`;
const noticeAmount = (notice) => (notice.amount_cents != null ? usd(notice.amount_cents) : null);
// One alert per notice; the Apply / Ignore routes close it by this key.
const noticeAlertKey = (noticeId) => `zelle-notice:${noticeId}`;

// "review Pat Doe's $117.00 Zelle": the payer and the amount lead the
// headline; fitAction shortens a long payer name (never the amount) to keep
// it inside the 60 characters.
function zelleAction(notice, verb) {
  const amount = noticeAmount(notice);
  if (!notice.payer_name) return amount ? `${verb} a ${amount} Zelle payment` : `${verb} a Zelle payment`;
  return fitAction('Billing', notice.payer_name, [amount ? (name) => `${verb} ${name}'s ${amount} Zelle` : (name) => `${verb} ${name}'s Zelle`]);
}

const PARK_WHY = {
  no_match: (amount) => `No open invoice is ${amount}, so the portal did not record it.`,
  multiple_matches: (amount) => `More than one open invoice could be ${amount}, so the portal did not pick one.`,
  name_mismatch: (amount) => `An open invoice is ${amount}, but its customer name does not match the payer.`,
  possible_duplicate: (amount) => `A Zelle for ${amount} from this payer was already recorded in the last 14 days.`,
  sender_unverified: () => 'The email did not prove it came from Capital One.',
  parse_failed: (amount, notice) => (notice.source === BANK_SOURCE
    ? 'The bank line does not say who sent it.'
    : 'The portal could not read the payer and the amount in the email.'),
  apply_failed: () => 'Recording it on the invoice failed, and the Invoices page shows why.',
  stale_notice: () => 'It reached the portal too late to be recorded on its own.',
};

// Pure: the alert for a parked notice, or null when it is FYI (a bank-feed
// transfer with no open invoice anywhere near its amount is most likely not a
// customer payment — it waits on the Invoices page card without ringing).
function parkedAlert(notice, reason, { candidates = null, applyError = null, why = null } = {}) {
  const bank = notice.source === BANK_SOURCE;
  if (bank && !(candidates && candidates.length) && (reason === 'no_match' || reason === 'parse_failed')) return null;
  return {
    spec: {
      area: 'Billing',
      action: zelleAction(notice, 'review'),
      why: why || (PARK_WHY[reason] || PARK_WHY.apply_failed)(noticeAmount(notice) || 'this amount', notice),
      severity: 'needs-you',
      link: '/admin/invoices',
      subject: { type: 'check', id: String(notice.id) },
      doneWhen: 'zelle_notice_resolved',
      who: 'person',
    },
    opts: {
      dedupeKey: noticeAlertKey(notice.id),
      // A parked notice is an exception the owner must act on: it rings under
      // the admin bell policy unless the owner's saved 'payment' override
      // silences it.
      bellDefault: true,
      metadata: { noticeId: notice.id },
      detail: [applyError && `Reason: ${applyError}`, bank ? 'Source: the bank feed.' : 'Source: a Capital One email.'].filter(Boolean).join(' '),
    },
  };
}

// Pure: settled, but whether the receipt went out is unknown.
function receiptCheckAlert(notice, invoice) {
  return {
    spec: {
      area: 'Billing',
      action: zelleAction(notice, 'check the receipt for'),
      why: `It was recorded on ${invoice.invoice_number || 'the invoice'}, but the portal could not confirm the receipt went out.`,
      severity: 'needs-you',
      link: `/admin/invoices?invoice=${invoice.id}`,
      subject: { type: 'invoice', id: String(invoice.id) },
      doneWhen: 'receipt_checked',
      who: 'person',
    },
    opts: { dedupeKey: `${noticeAlertKey(notice.id)}:receipt`, bellDefault: true, metadata: { noticeId: notice.id, invoiceId: invoice.id } },
  };
}

// Pure: a late settlement landed after the operator reclaimed the notice.
function lateSettlementAlert(notice, invoice) {
  return {
    spec: {
      area: 'Billing',
      action: zelleAction(notice, 'check'),
      why: `It was recorded on ${invoice.invoice_number || 'an invoice'} after someone reopened it, so check it was not recorded twice.`,
      severity: 'needs-you',
      link: `/admin/invoices?invoice=${invoice.id}`,
      subject: { type: 'invoice', id: String(invoice.id) },
      doneWhen: 'double_record_checked',
      who: 'person',
    },
    opts: { dedupeKey: `${noticeAlertKey(notice.id)}:late`, bellDefault: true, metadata: { noticeId: notice.id, invoiceId: invoice.id } },
  };
}

// Pure: the bank changed or withdrew a payment after it was recorded.
function bankChangedAlert(notice) {
  const invoiceId = notice.matched_invoice_id || null;
  return {
    spec: {
      area: 'Billing',
      action: zelleAction(notice, 'check the bank change on'),
      why: 'The bank changed or withdrew this Zelle after the portal recorded it on the invoice.',
      severity: 'needs-you',
      link: invoiceId ? `/admin/invoices?invoice=${invoiceId}` : '/admin/invoices',
      subject: invoiceId ? { type: 'invoice', id: String(invoiceId) } : { type: 'check', id: String(notice.id) },
      doneWhen: 'bank_change_checked',
      who: 'person',
    },
    opts: {
      dedupeKey: `${noticeAlertKey(notice.id)}:bank-changed`,
      bellDefault: true,
      metadata: { noticeId: notice.id, invoiceId },
      detail: 'The change waits on the bank row in Taxes, Bank Import. If the money was withdrawn, the invoice is not paid.',
    },
  };
}

// Pure: a manual apply credited an unrelated customer while an exact-amount
// invoice for the payer's own surname is still sitting open.
function crossAppliedMismatchAlert(notice, openMatch) {
  const invoiceId = notice.matched_invoice_id || null;
  const creditedNum = notice.matched_invoice_number || 'an invoice';
  const openNum = openMatch.invoice_number || 'another invoice';
  const creditedName = [notice.matched_first_name, notice.matched_last_name].filter(Boolean).join(' ') || 'another customer';
  const openName = customerName(openMatch) || 'another customer';
  return {
    spec: {
      area: 'Billing',
      action: zelleAction(notice, 'check'),
      why: `Recorded on ${creditedNum}, while ${openNum} is still open for the same amount and last name.`,
      severity: 'needs-you',
      link: invoiceId ? `/admin/invoices?invoice=${invoiceId}` : '/admin/invoices',
      subject: invoiceId ? { type: 'invoice', id: String(invoiceId) } : { type: 'check', id: String(notice.id) },
      doneWhen: 'zelle_mismatch_checked',
      who: 'person',
    },
    opts: {
      dedupeKey: `${noticeAlertKey(notice.id)}:mismatch`,
      bellDefault: true,
      metadata: {
        noticeId: notice.id,
        invoiceId,
        openInvoiceId: openMatch.id,
        openInvoiceNumber: openMatch.invoice_number,
      },
      detail: `Credited ${creditedName} (${creditedNum}) while ${openName} (${openNum}) stayed open. Check whether this Zelle was applied to the wrong customer.`,
    },
  };
}

// An alert must never break the money path it reports on.
async function raise(alert, noticeId) {
  if (!alert) return;
  try {
    await raiseAdminAlert('payment', alert.spec, alert.opts);
  } catch (err) {
    logger.warn(`[zelle-notice] owner alert failed for ${noticeId}: ${err.message}`);
  }
}

async function finishParked(notice, email, reason, { candidates = null, applyError = null, matchedInvoice = null, why = null } = {}) {
  const moved = await db('inbound_payment_notices').where({ id: notice.id, status: 'processing', claim_token: notice.claim_token }).update({
    status: 'parked',
    park_reason: reason,
    candidates: candidates ? JSON.stringify(candidates) : null,
    apply_error: applyError,
    matched_invoice_id: null,
    matched_customer_id: matchedInvoice?.customer_id || null,
    applied_by: null,
    updated_at: new Date(),
  });
  if (!moved) {
    // Our claim is gone (swept, or reclaimed and decided by someone else):
    // the row's current owner wrote the outcome — never overwrite their
    // email stamp or raise a false review alert.
    logger.warn(`[zelle-notice] notice ${notice.id}: park (${reason}) skipped — the claim is no longer ours`);
    return { status: 'lost_claim', reason };
  }
  await stampEmail(email?.id, `zelle_notice_parked:${reason}`);
  const alert = parkedAlert(notice, reason, { candidates, applyError, why });
  if (!alert) logger.info(`[zelle-notice] notice ${notice.id} parked ${reason} with no candidate invoice — listed on the Invoices page, no alert`);
  await raise(alert, notice.id);
  return { status: 'parked', reason };
}

async function finishApplied(notice, email, invoice, matchMethod, receipt) {
  // The payment has COMMITTED — the notice must say so whatever happened to
  // the claim meanwhile (a stale-claim sweep could have parked it during a
  // settlement slower than STALE_CLAIM_MS). CAS on `processing`; a
  // non-processing row is overwritten and logged, never left contradicting
  // the ledger.
  const moved = await db('inbound_payment_notices').where({ id: notice.id, status: 'processing', claim_token: notice.claim_token }).update({
    status: 'auto_applied',
    park_reason: null,
    match_method: matchMethod,
    matched_invoice_id: invoice.id,
    matched_customer_id: invoice.customer_id,
    applied_at: new Date(),
    applied_by: RECORDED_BY,
    updated_at: new Date(),
  });
  if (!moved) {
    // Either the sweep parked OUR claim (token unchanged — force the row to
    // match the ledger) or an operator RECLAIMED the notice after the sweep
    // (new token — their claim is theirs; never consume it). The reclaim
    // case is surfaced loudly: the transfer settled this invoice while the
    // operator may be applying it elsewhere.
    const current = await db('inbound_payment_notices').where({ id: notice.id }).first('claim_token', 'status');
    if (current && current.claim_token === notice.claim_token) {
      logger.error(`[zelle-notice] notice ${notice.id} was ${current.status} after ${invoice.invoice_number} settled — forcing auto_applied to match the ledger`);
      await db('inbound_payment_notices').where({ id: notice.id, claim_token: notice.claim_token }).update({
        status: 'auto_applied', park_reason: null, apply_error: null, match_method: matchMethod,
        matched_invoice_id: invoice.id, matched_customer_id: invoice.customer_id,
        applied_at: new Date(), applied_by: RECORDED_BY, updated_at: new Date(),
      });
    } else {
      logger.error(`[zelle-notice] notice ${notice.id} was RECLAIMED (${current?.status || 'gone'}) before ${invoice.invoice_number}'s late settlement closed — leaving the new claim alone`);
      await stampEmail(email?.id, `zelle_notice_applied:${invoice.invoice_number}`);
      await raise(lateSettlementAlert(notice, invoice), notice.id);
      return { status: 'auto_applied', invoiceNumber: invoice.invoice_number, reclaimed: true };
    }
  }
  await stampEmail(email?.id, `zelle_notice_applied:${invoice.invoice_number}`);
  if (receipt === null) {
    await raise(receiptCheckAlert(notice, invoice), notice.id);
  } else {
    const legs = receipt?.queued ? 'queued on the receipt queue' : ([receipt?.email?.ok && 'email', receipt?.sms?.ok && 'sms'].filter(Boolean).join(' + ') || 'no receipt delivered');
    logger.info(`[zelle-notice] notice ${notice.id} → ${invoice.invoice_number} (${matchMethod}; receipt: ${legs})`);
  }
  await require('./agent-control/auto-run-recorder').recordAutonomousRun({
    workflowId: 'zelle_bank_reconcile',
    sourceRunId: `zelle:${notice.id}`,
    idempotencyKey: `zelle:${notice.id}`,
    summary: `Auto-applied Zelle notice to ${invoice.invoice_number} (${matchMethod})`,
    link: `/admin/invoices?invoice=${invoice.id}`,
    disposition: 'applied',
  });
  return { status: 'auto_applied', invoiceNumber: invoice.invoice_number };
}

// A claim the sync never finished (process exit, DB blip after the insert)
// would otherwise sit in `processing` forever: neither the stored email nor
// the bank row (it now has a notice) re-enters the decision. Park anything
// older than the window as apply_failed for the operator — never re-run the
// money path blind. An in-flight settlement is protected by AGE, not a lock
// (no transaction is held across recordManualPayment): a claim is re-stamped
// (updated_at) right before settling, so only a settlement slower than the
// window can be swept — and then closeIfSettled / finishApplied's forced
// close still make the row match the ledger.
const STALE_CLAIM_MS = 10 * 60 * 1000;
async function recoverStaleClaims() {
  const cutoff = new Date(Date.now() - STALE_CLAIM_MS);
  const stale = await db('inbound_payment_notices')
    .where({ status: 'processing' })
    .where('updated_at', '<', cutoff)
    .select('id', 'email_id', 'source', 'payer_name', 'amount_cents', 'matched_invoice_id', 'applied_by', 'claim_token');
  for (const row of stale) {
    if (await closeIfSettled(row)) continue;
    const took = await db('inbound_payment_notices')
      .where({ id: row.id, status: 'processing', claim_token: row.claim_token })
      .where('updated_at', '<', cutoff)
      .update({
        status: 'parked',
        park_reason: 'apply_failed',
        apply_error: 'The sync was interrupted before this notice was settled — check the invoice, then apply or ignore.',
        matched_invoice_id: null,
        applied_by: null,
        updated_at: new Date(),
      });
    if (!took) continue;
    logger.warn(`[zelle-notice] recovered a stale processing claim ${row.id} (${row.email_id ? `email ${row.email_id}` : 'bank feed'}) → parked`);
    await stampEmail(row.email_id, 'zelle_notice_parked:apply_failed');
    await raise(parkedAlert(row, 'apply_failed', { why: 'The portal stopped before it finished recording it, so check the invoice before you apply it.' }), row.id);
  }
  return stale.length;
}

// The settlement is two commits: recordManualPayment's ledger transaction on
// its own connection, then the notice close. Both settling paths COMMIT the
// match on the claim first (matched_invoice_id + applied_by = the recorder
// the settlement will write onto the invoice, status still processing), so a
// close lost between the two commits leaves a claim that says exactly what
// to look for. The invoice was verified OPEN right before the stamp, so
// "paid, by Zelle, recorded by that recorder" can only be this settlement:
// close the notice to match the ledger instead of parking committed money
// as failed. False otherwise (the caller parks).
async function closeIfSettled(row) {
  if (!row.matched_invoice_id || !row.applied_by) return false;
  const inv = await settledInvoiceFor(row.matched_invoice_id, { recordedBy: row.applied_by, reference: zelleReference(row.payer_name) });
  if (!inv) return false;
  const moved = await db('inbound_payment_notices').where({ id: row.id, status: 'processing', claim_token: row.claim_token }).update({
    status: row.applied_by === RECORDED_BY ? 'auto_applied' : 'applied',
    park_reason: null,
    apply_error: null,
    matched_customer_id: inv.customer_id,
    applied_at: new Date(),
    updated_at: new Date(),
  });
  if (!moved) return true; // closed by its own path meanwhile — nothing to park
  logger.error(`[zelle-notice] claim ${row.id} had settled ${inv.invoice_number} but never closed — closed to match the ledger (receipt unknown)`);
  await stampEmail(row.email_id, `zelle_notice_applied:${inv.invoice_number}`);
  await raise(receiptCheckAlert(row, inv), row.id);
  return true;
}

// Cadence entry point for the email sync (every run), cheap (one indexed
// read when nothing is stale). Stale-claim RECOVERY: a kill must never strand
// a processing claim (Apply / Ignore require `parked`, and a committed
// settlement must still close).
async function sweepStaleClaims() {
  const recovered = await recoverStaleClaims();
  const retired = await retireMarkedEmails().catch((err) => { logger.warn(`[zelle-notice] marked-email retirement failed: ${err.message}`); return 0; });
  return recovered + retired;
}

// Legacy rows from the removed email path; prod had 0 on 2026-11-26. An email still marked
// auto_action = 'zelle_notice_retry' was a Zelle notice whose first pass was cut off before any notice row
// existed, and nothing re-offers it now. Surface each one for manual reconciliation exactly like a parked
// notice (a parked review row on the Invoices page plus the review alert), which also overwrites the
// mark. Idempotent: the notice row is unique per email, so a second pass finds no mark left; a mark
// whose notice row already exists is simply cleared. Oldest first, small batch (indexed read).
const RETIRE_BATCH = 25;
const RETIRED_WARNING = 'The sender was never verified as Capital One. Confirm the credit in the bank account before recording it.';
async function retireMarkedEmails() {
  const rows = await db('emails')
    .where({ auto_action: 'zelle_notice_retry' })
    .orderBy('received_at', 'asc')
    .limit(RETIRE_BATCH)
    .select('id', 'received_at');
  let retired = 0;
  for (const email of rows) {
    try {
      // Inserted directly as parked (never `processing`), so the bank-check warning survives a crash between steps.
      const [notice] = await db('inbound_payment_notices')
        .insert({
          email_id: email.id, source: 'capitalone_zelle', received_at: email.received_at || new Date(),
          status: 'parked', park_reason: 'parse_failed', apply_error: RETIRED_WARNING,
          claim_token: randomUUID(), candidates: null,
        })
        .onConflict('email_id').ignore().returning('*');
      if (notice) {
        await stampEmail(email.id, 'zelle_notice_parked:parse_failed'); // overwrites the retry mark
        await raise(parkedAlert(notice, 'parse_failed', {
          applyError: RETIRED_WARNING,
          why: 'This Zelle email was left unprocessed, so check the bank first.',
        }), notice.id);
      } else {
        await db('emails').where({ id: email.id, auto_action: 'zelle_notice_retry' }).update({ auto_action: null, updated_at: new Date() });
      }
      retired += 1;
    } catch (err) {
      logger.error(`[zelle-notice] retiring marked email ${email.id} failed: ${err.message}`);
    }
  }
  return retired;
}

// The window starts when the MONEY WAS RECORDED (applied_at — both the
// reconciler and the operator's Apply stamp it), never the email's receipt
// time: a notice applied late would otherwise fall out of the window by its
// old timestamp and let a delayed duplicate settle a second invoice.
async function recentlyApplied(parsed, database = db) {
  const since = new Date(Date.now() - DUPLICATE_WINDOW_DAYS * 24 * 60 * 60 * 1000);
  const dup = await database('inbound_payment_notices')
    .where({ payer_name_norm: normalizeNamePart(parsed.payerName), amount_cents: parsed.amountCents })
    .whereIn('status', ['auto_applied', 'applied'])
    .where('applied_at', '>', since)
    .first('id');
  return !!dup;
}

// The operator's own Add-payment tap leaves no notice row: a Zelle-paid
// invoice for the SAME customer at these exact cents inside the window is
// that transfer already recorded by hand — with recurring same-amount
// invoices, auto-applying the notice to the next open one would settle one
// transfer twice.
async function directZelleRecentlyRecorded(match, amountCents) {
  const since = new Date(Date.now() - DUPLICATE_WINDOW_DAYS * 24 * 60 * 60 * 1000);
  const row = await db('invoices')
    .where({ customer_id: match.customer_id, status: 'paid', payment_method: 'zelle' })
    .where('paid_at', '>', since)
    .whereRaw('ROUND((total - COALESCE(credit_applied, 0)) * 100) = ?', [amountCents])
    .first('id');
  return !!row;
}

function isRefusal(err) {
  return [400, 404, 409].includes(err?.statusCode);
}
// The payment_reference both settling paths hand recordManualPayment (it
// trims to 200) — part of the settlement's fingerprint below.
function zelleReference(payerName) {
  return String(payerName || 'Zelle').trim().slice(0, 200);
}

// THE ONE predicate for "did this notice's settlement commit?" — used by the
// in-flight recovery of both settling paths and by the stale sweep. A paid
// invoice alone is not enough: the recorder string is not unique (two admins
// with one display name, the same admin recording a check meanwhile), so the
// tender must be Zelle and the ledger's payment_reference must be the
// notice's payer — the fingerprint recordManualPayment wrote FROM this notice.
// Returns the invoice row or null.
async function settledInvoiceFor(invoiceId, { recordedBy, reference }) {
  const row = await db('invoices').where({ id: invoiceId }).first();
  if (!row || row.status !== 'paid' || row.payment_method !== 'zelle') return null;
  if (row.payment_recorded_by !== recordedBy || (row.payment_reference || '') !== reference) return null;
  return row;
}

// { rows, truncated, resolveFailed }: the exact-cent query is bounded, and any
// live payer lookup failure leaves the exact candidate set incomplete — either
// condition parks instead of auto-applying on a partial view.
async function exactOpenInvoices(parsed) {
  const rows = await openSelfPayInvoicesByAmountDue(parsed.amountCents, { limit: MAX_AMOUNT_CANDIDATES });
  const truncated = rows.length >= MAX_AMOUNT_CANDIDATES;
  let resolveFailed = false;
  const onResolveFailure = () => { resolveFailed = true; };
  const out = [];
  for (const row of rows) {
    if (await rowIsSelfPayDue(row.customer_id, row, { onResolveFailure })) out.push(row);
  }
  return { rows: out, rawRows: rows, truncated, resolveFailed };
}

// Step 6 of the decision table: the one invoice to settle and how it was
// found ({ match, matchMethod }), or the reason to park ({ park }).
function pickMatch(parsed, exact, { truncated, resolveFailed = false }) {
  // A full candidate page or failed payer lookup means invoices may be missing:
  // "exactly one corroborates" cannot be decided on a partial view.
  if (truncated || resolveFailed) {
    logger.warn(`[zelle-notice] exact candidate set incomplete at ${parsed.amountCents} cents (${resolveFailed ? 'payer resolve failed' : 'candidate page full'}) — parking as ambiguous`);
    return { park: 'multiple_matches' };
  }
  const memoNumbers = new Set(memoInvoiceNumbers(parsed.memo));
  const byMemo = exact.filter((r) => memoNumbers.has(String(r.invoice_number).toUpperCase()));
  // The memo names several open invoices at this amount: explicit, ambiguous
  // identity — never fall through to name matching.
  if (byMemo.length > 1) return { park: 'multiple_matches' };
  if (byMemo.length === 1) return { match: byMemo[0], matchMethod: 'memo_invoice_number' };
  const byName = exact.filter((r) => payerNameCorroborates(parsed.payerName, { first_name: r.customer_first_name, last_name: r.customer_last_name }));
  if (byName.length === 1) return { match: byName[0], matchMethod: 'amount_name' };
  if (exact.length === 0) return { park: 'no_match' };
  return { park: byName.length === 0 ? 'name_mismatch' : 'multiple_matches' };
}

async function hasUniqueCustomerSurname(rawLastName, expectedCustomerId, database = db) {
  const target = normalizeNameFolded(rawLastName);
  if (!target) return false;
  const rows = await database('customers').select('id', 'last_name');
  const matches = rows.filter((r) => normalizeNameFolded(r.last_name) === target);
  return matches.length === 1 && String(matches[0].id) === String(expectedCustomerId);
}

async function payerHadPriorPersonalCredit(payerName, noticeId, { bareNameAccounts = bareNameAccountsFromEnv(), database = db } = {}) {
  if (!normalizeNameFolded(payerName)) return true;
  const priorNotices = await database('inbound_payment_notices as pn')
    .whereNot({ 'pn.id': noticeId }).whereNotNull('pn.payer_name')
    .where((q) => { q.where({ 'pn.status': 'ignored' }).orWhere({ 'pn.status': 'parked', 'pn.park_reason': 'no_match' }); })
    .select('pn.id', 'pn.payer_name');
  if (priorNotices.some((r) => samePayerIdentity(r.payer_name, payerName))) return true;
  const ignoredCredits = await database('bank_transactions as ib')
    .where({ 'ib.status': 'ignored', 'ib.direction': 'credit' })
    .select('ib.id', 'ib.account_label', 'ib.description', 'ib.original_description');
  return ignoredCredits.some((row) => {
    const parsedPayer = parseBankZellePayer(row, { bareNameAccounts });
    return Boolean(parsedPayer && samePayerIdentity(parsedPayer, payerName));
  });
}

async function lastNameFenceHolds(conn, locked, match, parsed, noticeId) {
  const ownerId = locked ? locked.customer_id : match.customer_id;
  if (String(ownerId) !== String(match.customer_id)) return false;
  const cust = await conn('customers').where({ id: match.customer_id }).first('id', 'last_name');
  if (!cust || !isSimpleWholeSurname(parsed.payerName, cust.last_name)) return false;
  const surnameNorm = normalizeNameFolded(cust.last_name);
  if (!surnameNorm || deniedLastNamesFromEnv().has(surnameNorm)) return false;
  if (!(await hasUniqueCustomerSurname(cust.last_name, cust.id, conn))) return false;
  return !(await payerHadPriorPersonalCredit(parsed.payerName, noticeId, { database: conn }));
}

function buildSettlementFence(notice, match, matchMethod, parsed) {
  return async (conn, locked) => Boolean(await conn('inbound_payment_notices')
    .where({ id: notice.id, status: 'processing', claim_token: notice.claim_token }).forUpdate().first('id'))
    && await bankEvidenceHolds(conn, notice, { lock: !!locked })
    && (matchMethod !== 'amount_last_name' || await lastNameFenceHolds(conn, locked, match, parsed, notice.id));
}

async function resolveLastNameAutoMatch(parsed, exact, exactAll, { cutoffMs, noticeId }) {
  if (!isZelleLastNameMatchEnabled() || !parsed?.payerName) return null;
  const allByLast = exactAll.filter((r) => payerLastNameMatches(parsed.payerName, { first_name: r.customer_first_name, last_name: r.customer_last_name }));
  if (allByLast.length !== 1) return null;
  const match = allByLast[0];
  if (!exact.some((r) => String(r.id) === String(match.id)) || !isSimpleWholeSurname(parsed.payerName, match.customer_last_name)) return null;
  const createdMs = match.created_at == null ? NaN : new Date(match.created_at).getTime();
  if (!Number.isFinite(createdMs) || cutoffMs < createdMs || (cutoffMs - createdMs) > LAST_NAME_MAX_AGE_MS) return null;
  const surnameNorm = normalizeNameFolded(match.customer_last_name);
  if (!surnameNorm || deniedLastNamesFromEnv().has(surnameNorm)) return null;
  if (!(await hasUniqueCustomerSurname(match.customer_last_name, match.customer_id))) return null;
  if (await payerHadPriorPersonalCredit(parsed.payerName, noticeId)) return null;
  return { match, matchMethod: 'amount_last_name' };
}

async function resolveMatchDecision(parsed, exact, exactAll, { truncated, resolveFailed, cutoffMs, noticeId }) {
  const pick = pickMatch(parsed, exact, { truncated, resolveFailed });
  if (pick.park !== 'name_mismatch' || truncated || resolveFailed) return pick;
  return (await resolveLastNameAutoMatch(parsed, exact, exactAll, { cutoffMs, noticeId })) || pick;
}

// The decision both sources share once a notice is claimed and parsed
// ({ payerName, amountCents, memo }): match, then settle or park. `email` is
// the source email (null for a bank-feed notice); `cutoffMs` the latest
// moment the money can have arrived; `stale` whether the notice is too old
// to auto-settle. Always returns true (the notice is handled).
async function settleOrPark(notice, email, parsed, { cutoffMs, stale, ageMs, ref }) {
  const { rows: exactAll, rawRows, truncated, resolveFailed } = await exactOpenInvoices(parsed);
  const candidates = await buildCandidates(parsed, exactAll, { receivedAt: notice.received_at, fallbackMs: cutoffMs, rawExactPage: rawRows });
  const exact = exactAll.filter((r) => {
    const createdAt = r.created_at == null ? NaN : new Date(r.created_at).getTime();
    return Number.isFinite(createdAt) && createdAt <= cutoffMs;
  });
  if (exact.length !== exactAll.length) {
    logger.warn(`[zelle-notice] ${ref}: ${exactAll.length - exact.length} exact-amount invoice(s) created after the payment — excluded from auto-match`);
  }
  if (await recentlyApplied(parsed)) {
    await finishParked(notice, email, 'possible_duplicate', { candidates });
    return true;
  }
  if (stale) {
    logger.warn(`[zelle-notice] ${ref} is ${Math.round(ageMs / 3600000)}h old at first decision — parking as stale_notice`);
    await finishParked(notice, email, 'stale_notice', { candidates });
    return true;
  }
  const pick = await resolveMatchDecision(parsed, exact, exactAll, { truncated, resolveFailed, cutoffMs, noticeId: notice.id });
  if (pick.park) {
    await finishParked(notice, email, pick.park, { candidates });
    return true;
  }
  const { match, matchMethod } = pick;

  // COMMIT the match on the claim before settling (see closeIfSettled): a
  // close lost after the ledger commits is then recoverable by the sweep. The
  // partial UNIQUE index on matched_invoice_id also has the DATABASE refuse
  // two notices settling one invoice — a violation here means another copy
  // of this transfer is already on it.
  let stamped;
  try {
    stamped = await db('inbound_payment_notices').where({ id: notice.id, status: 'processing', claim_token: notice.claim_token }).update({
      matched_invoice_id: match.id,
      matched_customer_id: match.customer_id,
      match_method: matchMethod,
      applied_by: RECORDED_BY,
      updated_at: new Date(),
    });
  } catch (err) {
    if (err.code !== '23505') throw err;
    await finishParked(notice, email, 'possible_duplicate', { candidates });
    return true;
  }
  if (!stamped) {
    logger.warn(`[zelle-notice] notice ${notice.id} was no longer processing at settlement time — not settling`);
    return true;
  }

  // The stamp above returned 0 rows when the claim is no longer processing
  // (the stale sweep parked it) — nothing to settle.
  // NO outer transaction across the settlement: recordManualPayment opens
  // its own, and holding a notice transaction around it would let two
  // concurrent settlements (a sync + an operator Apply) each take one of the
  // two pool connections and wait forever for the inner one. The committed
  // claim IS the serialization: the sweep leaves a fresh processing claim
  // alone for STALE_CLAIM_MS, Apply / Ignore require `parked`, one invoice
  // takes one notice (partial UNIQUE index), and the close below is a CAS
  // on `processing` with a lost close recovered by closeIfSettled.
  //
  // Duplicate re-check right before settling: two copies of one transfer
  // that both matched can only have matched the SAME single invoice, which
  // the index refused above; this catches the copy whose first check ran
  // before the other's close committed.
  if (await recentlyApplied(parsed) || await directZelleRecentlyRecorded(match, parsed.amountCents)) {
    logger.warn(`[zelle-notice] notice ${notice.id}: same transfer already recorded (a copy applied meanwhile, or the operator recorded it by hand) — parking as possible_duplicate`);
    await finishParked(notice, email, 'possible_duplicate', { candidates });
    return true;
  }
  let settled;
  try {
    const { recordManualPayment } = require('./invoice-manual-payment');
    settled = await recordManualPayment(match.id, {
      method: 'zelle',
      reference: zelleReference(parsed.payerName),
      note: parsed.memo ? `Zelle memo: ${parsed.memo}` : '',
      recordedBy: RECORDED_BY,
      sendReceipt: true,
      via: 'both',
      // Fenced under the invoice lock: the ledger records exactly the
      // notice's amount or nothing.
      expectedAmountCents: parsed.amountCents,
      // Re-checks payer / statement / live payer resolution on the locked
      // invoice — a reassignment after exactOpenInvoices() refuses.
      requireSelfPay: true,
      // Nobody is tapping a button: the receipt rides the automatic receipt
      // queue (opt-outs, send window, retries).
      automated: true,
      // Pre-lock (before the Stripe retire) and under the invoice lock on
      // the payment connection, where FOR UPDATE holds our claim row
      // through the paid flip: a swept-and-reclaimed claim never commits.
      // A bank-feed notice also needs the bank row unchanged (the first,
      // pre-lock call is the check before anything is retired), held FOR
      // SHARE under the lock (`locked` = the locked invoice, second call);
      // a refusal parks apply_failed below.
      settlementFence: buildSettlementFence(notice, match, matchMethod, parsed),
    });
  } catch (err) {
    // A statusCode-shaped refusal settled nothing. Anything else may have
    // thrown AFTER the ledger committed (a post-commit side effect, the
    // final re-read) — ask the invoice, never label committed money as
    // failed.
    const paid = isRefusal(err) ? null : await settledInvoiceFor(match.id, { recordedBy: RECORDED_BY, reference: zelleReference(parsed.payerName) });
    if (paid) {
      logger.error(`[zelle-notice] ${match.invoice_number} settled but a later step threw (${err.message}) — recording as applied, receipt unknown`);
      await finishApplied(notice, email, paid, matchMethod, null);
      return true;
    }
    logger.error(`[zelle-notice] apply failed for ${match.invoice_number} (${ref}): ${err.message}`);
    await finishParked(notice, email, 'apply_failed', {
      candidates,
      applyError: isRefusal(err) ? err.message : `Settlement outcome uncertain (${err.message}) — check the invoice before applying`,
      matchedInvoice: match,
    });
    return true;
  }
  await finishApplied(notice, email, settled.invoice || match, matchMethod, settled.receipt);
  return true;
}

// ── Plaid bank feed (GATE_ZELLE_BANK_RECONCILE) ────────────────────────────

// Integer cents from a numeric(12,2) amount as pg returns it ("117.00") —
// never a float.
function amountCentsOf(amount) {
  const m = String(amount ?? '').trim().match(/^(\d+)(?:\.(\d{1,2}))?$/);
  if (!m) return null;
  const dollars = Number(m[1]);
  if (!Number.isSafeInteger(dollars)) return null;
  const cents = dollars * 100 + Number((m[2] || '').padEnd(2, '0'));
  return cents > 0 ? cents : null;
}

// The bank row as a notice reads it: posting day, cents, the payer the
// bank's wording names, and whether it still stands as a customer payment —
// a credit still open in Bank Import (`unmatched`: not ignored as personal,
// not linked as something else) with no bank change pending or dismissed (a
// dismissal keeps the row's old values while the bank reports otherwise).
const BANK_EVIDENCE_COLUMNS = ['account_label', 'amount', 'direction', 'status', 'description', 'original_description', 'suggestion'];
function bankEvidenceOf(row, opts = { bareNameAccounts: bareNameAccountsFromEnv() }) {
  const { hasUnresolvedBankChange } = require('./bank-import');
  return {
    day: String(row.txn_date || '').slice(0, 10),
    cents: amountCentsOf(row.amount),
    payer: parseBankZellePayer(row, opts),
    // what the bank reports: a Zelle payment credit (an accepted correction
    // to "Zelle money returned…" keeps cents, day and an unnamed payer), no
    // change pending or dismissed
    reported: row.direction === 'credit' && isZelleBankCredit(row, opts)
      && !hasUnresolvedBankChange(row) && !row.suggestion?.plaidDismissed,
    open: row.status === 'unmatched',
  };
}

// The bank still reports exactly the credit the notice recorded (cents,
// posting day, payer). Bank Import's own filing of the row (its status) is
// not part of it: that matters before settling, not after. Historical notices
// preserve their bare-name provenance when a payer was recorded so changing
// ZELLE_BARE_NAME_ACCOUNTS later never invalidates past settlements.
function bankReportsNotice(row, notice) {
  if (!row) return false;
  const now = bankEvidenceOf(row, { allowBareName: Boolean(notice?.payer_name) });
  return now.reported && now.cents === notice.amount_cents && (now.payer || null) === (notice.payer_name || null)
    && etDayStartMs(now.day) === new Date(notice.received_at).getTime();
}

// The bank still lists the credit exactly as the notice recorded it. Once a
// notice exists, plaid-sync never rewrites or deletes its row (a change parks
// on it), so a correction or withdrawal shows as a pending change here. An
// email notice has no bank row and always passes. Both settling paths ask it
// before claiming or settling and again inside the settlement fence, where
// `lock` holds the bank row (FOR SHARE) through the paid flip.
async function bankEvidenceHolds(conn, notice, { lock = false } = {}) {
  if (!notice.plaid_transaction_id) return true;
  const q = conn('bank_transactions').where({ plaid_transaction_id: notice.plaid_transaction_id });
  if (lock) q.forShare();
  const row = await q.first(conn.raw('txn_date::text as txn_date'), ...BANK_EVIDENCE_COLUMNS);
  return bankReportsNotice(row, notice) && row.status === 'unmatched';
}

const etDayStartMs = (day) => parseETDateTime(`${day}T00:00`).getTime();
function nextDay(day) {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
}

// The Zelle credits a pass decides: Plaid rows on a bank account that read
// "zelle" (the precise test is isZelleBankCredit), or on accounts opted into
// bare person-name matching, not ignored, with no notice yet, dated inside
// the lookback window and no earlier than LINK_GRACE days before the account
// was linked (the first sync's history is not live money).
function bankRowsToDecide(nowMs, { after = null, limit = BANK_SCAN_LIMIT } = {}) {
  const floor = etDateString(addETDays(new Date(nowMs), -BANK_LOOKBACK_DAYS));
  const bareLabels = [...bareNameAccountsFromEnv()];
  const query = db('bank_transactions as bt')
    .join('plaid_accounts as pa', 'pa.account_id', 'bt.plaid_account_id')
    .where('bt.source', 'plaid')
    .where('bt.direction', 'credit')
    .where('bt.account_type', 'bank')
    // Still open in Bank Import, with no bank change pending or dismissed
    // (bankEvidenceOf): such a row still shows values the bank no longer reports.
    .where('bt.status', 'unmatched')
    .whereRaw(BANK_CHANGE_NONE_SQL)
    .whereNotNull('bt.plaid_transaction_id')
    .where((q) => {
      q.where('bt.original_description', 'ilike', '%zelle%').orWhere('bt.description', 'ilike', '%zelle%');
      if (bareLabels.length) q.orWhereIn(db.raw('lower(bt.account_label)'), bareLabels);
    })
    .where('bt.txn_date', '>=', floor)
    .whereRaw("bt.txn_date >= (timezone('America/New_York', pa.created_at))::date - ?::int", [BANK_LINK_GRACE_DAYS])
    .whereNotExists(function noNoticeYet() {
      this.select(db.raw('1')).from('inbound_payment_notices as n').whereRaw('n.plaid_transaction_id = bt.plaid_transaction_id');
    });
  if (after) {
    query.whereRaw('(bt.txn_date, bt.created_at, bt.id) > (?::date, ?::timestamptz, ?::uuid)', [
      after.txn_date, after.created_at, after.id,
    ]);
  }
  return query
    .orderBy([{ column: 'bt.txn_date', order: 'asc' }, { column: 'bt.created_at', order: 'asc' }, { column: 'bt.id', order: 'asc' }])
    .limit(limit)
    .select('bt.id', 'bt.plaid_transaction_id', 'bt.account_label', db.raw('bt.txn_date::text as txn_date'), 'bt.amount', 'bt.description', 'bt.original_description', 'bt.created_at', db.raw('bt.created_at::text as cursor_created_at'));
}

// Claim the notice row for this transaction, under the bank row's lock:
// plaid-sync takes the same lock before it replaces or deletes a row and only
// then looks for notices, so once this claim commits the row is frozen
// evidence; a sync that ran first left the bank's latest values, which must
// still be what this pass read. Returns null when another pass owns the
// transaction (plaid_transaction_id UNIQUE) or the bank changed it since the
// scan (the next pass reads it again).
async function claimBankNotice(row, { payerName, amountCents }) {
  return db.transaction(async (trx) => {
    const current = await trx('bank_transactions').where({ plaid_transaction_id: row.plaid_transaction_id }).forUpdate()
      .first(trx.raw('txn_date::text as txn_date'), ...BANK_EVIDENCE_COLUMNS);
    const read = bankEvidenceOf({ ...row, direction: 'credit', suggestion: null });
    const now = current && bankEvidenceOf(current);
    if (!now || !now.reported || !now.open || now.day !== read.day || now.cents !== read.cents || now.payer !== read.payer) return null;
    const [notice] = await trx('inbound_payment_notices')
      .insert({
      plaid_transaction_id: row.plaid_transaction_id,
      source: BANK_SOURCE,
      payer_name: payerName,
      payer_name_norm: payerName ? normalizeNamePart(payerName) : null,
      amount_cents: amountCents,
      memo: null,
      // The posting day (the feed has no time): what the Invoices card shows.
      received_at: new Date(etDayStartMs(row.txn_date)),
      status: 'processing',
      claim_token: randomUUID(),
      candidates: null,
    })
      .onConflict('plaid_transaction_id')
      .ignore()
      .returning('*');
    return notice || null;
  });
}

// A recorded bank-feed payment the bank no longer reports as recorded: a
// change parked or dismissed on its row (plaid-sync holds notice-backed rows),
// a correction accepted in Bank Import, or the row gone. The invoice still
// says paid. One alert per notice (its dedupe key holds it to one ring); a
// person checks the invoice. Payments recorded in the last 180 days.
const CHANGED_SETTLEMENT_WINDOW_DAYS = 180;
async function alertChangedSettlements() {
  const since = new Date(Date.now() - CHANGED_SETTLEMENT_WINDOW_DAYS * 24 * 60 * 60 * 1000);
  const rows = await db('inbound_payment_notices as n')
    .leftJoin('bank_transactions as bt', 'bt.plaid_transaction_id', 'n.plaid_transaction_id')
    .whereNotNull('n.plaid_transaction_id')
    .whereIn('n.status', ['auto_applied', 'applied'])
    .where('n.applied_at', '>', since)
    .select('n.id', 'n.source', 'n.payer_name', 'n.amount_cents', 'n.received_at', 'n.matched_invoice_id', 'bt.id as bank_row_id',
      'bt.account_label', db.raw('bt.txn_date::text as txn_date'), 'bt.amount', 'bt.direction', 'bt.description', 'bt.original_description', 'bt.suggestion');
  const changed = rows.filter((r) => !bankReportsNotice(r.bank_row_id ? r : null, r));
  for (const notice of changed) await raise(bankChangedAlert(notice), notice.id);
  return changed.length;
}

function candidateCreatedAfterApplied(cand, appliedMs) {
  if (!Number.isFinite(appliedMs) || !cand.created_at) return false;
  const createdMs = new Date(cand.created_at).getTime();
  return Number.isFinite(createdMs) && createdMs > appliedMs;
}

function nextOpenInvoiceCursor(openRows) {
  if (openRows.length < MAX_AMOUNT_CANDIDATES) return null;
  const last = openRows[openRows.length - 1];
  const createdAt = last?.cursor_created_at || (last?.created_at ? new Date(last.created_at).toISOString() : null);
  return createdAt && last?.id ? { created_at: createdAt, id: last.id } : null;
}

async function findOpenSurnameMatch(row) {
  const appliedMs = row.applied_at ? new Date(row.applied_at).getTime() : NaN;
  let after = null;
  for (let page = 0; page < MAX_SCAN_PAGES; page += 1) {
    const openRows = await openSelfPayInvoicesByAmountDue(row.amount_cents, after ? { after } : undefined);
    for (const cand of openRows) {
      if (candidateCreatedAfterApplied(cand, appliedMs)) return null;
      if (String(cand.id) === String(row.matched_invoice_id)) continue;
      if (!payerLastNameMatches(row.payer_name, { first_name: cand.customer_first_name, last_name: cand.customer_last_name })) continue;
      if (await rowIsSelfPayDue(cand.customer_id, cand)) return cand;
    }
    after = nextOpenInvoiceCursor(openRows);
    if (!after) break;
  }
  return null;
}

// Read-only lesson check: catches a manual Zelle Apply credited to an unrelated
// customer while an exact-amount open invoice matching the payer's surname still
// sits unpaid (e.g. a household payer credited to an unrelated invoice while the
// matching surname invoice stayed open). Distinct table alias (`mn`) keeps mock isolation clean.
async function alertCrossAppliedMismatches({ now = Date.now() } = {}) {
  const since = new Date(now - MISMATCH_CHECK_WINDOW_DAYS * 24 * 60 * 60 * 1000);
  const rows = await db('inbound_payment_notices as mn')
    .join('invoices as mi', 'mi.id', 'mn.matched_invoice_id')
    .join('customers as mc', 'mc.id', 'mi.customer_id')
    .where({ 'mn.status': 'applied', 'mn.match_method': 'manual' })
    .whereNotNull('mn.payer_name')
    .whereNotNull('mn.amount_cents')
    .where('mn.applied_at', '>', since)
    .select(
      'mn.id', 'mn.source', 'mn.payer_name', 'mn.amount_cents', 'mn.matched_invoice_id', 'mn.applied_at',
      'mi.invoice_number as matched_invoice_number',
      'mc.first_name as matched_first_name', 'mc.last_name as matched_last_name',
    );
  let raised = 0;
  for (const row of rows) {
    const credited = { first_name: row.matched_first_name, last_name: row.matched_last_name };
    if (payerNameCorroborates(row.payer_name, credited) || payerLastNameMatches(row.payer_name, credited)) continue;
    const openMatch = await findOpenSurnameMatch(row);
    if (!openMatch) continue;
    await raise(crossAppliedMismatchAlert(row, openMatch), row.id);
    raised += 1;
  }
  return raised;
}

async function decideBankRow(row, nowMs, opts = { bareNameAccounts: bareNameAccountsFromEnv() }) {
  const amountCents = amountCentsOf(row.amount);
  if (!amountCents) return 'skipped';
  const payerName = parseBankZellePayer(row, opts);
  const notice = await claimBankNotice(row, { payerName, amountCents });
  if (!notice) return 'owned';
  if (!payerName) {
    const parsed = { payerName: null, amountCents, memo: null };
    const { rows, rawRows } = await exactOpenInvoices(parsed);
    await finishParked(notice, null, 'parse_failed', { candidates: await buildCandidates(parsed, rows, { rawExactPage: rawRows }) });
    return 'decided';
  }
  const dayStart = etDayStartMs(row.txn_date);
  const stagedAt = new Date(row.created_at).getTime();
  const dayEnd = etDayStartMs(nextDay(row.txn_date));
  const ageMs = nowMs - dayStart;
  await settleOrPark(notice, null, { payerName, amountCents, memo: null }, {
    // The money arrived on its posting day and before the sync staged it.
    cutoffMs: Number.isFinite(stagedAt) ? Math.min(dayEnd, stagedAt) : dayEnd,
    stale: ageMs > BANK_STALE_MS,
    ageMs,
    ref: `bank transaction ${row.plaid_transaction_id}`,
  });
  return 'decided';
}

async function processBankFeedPage(rows, now, opts, counts) {
  for (const row of rows) {
    if (!isZelleBankCredit(row, opts)) { counts.skipped += 1; continue; }
    try {
      counts[await decideBankRow(row, now, opts)] += 1;
    } catch (err) {
      counts.failed += 1;
      logger.error(`[zelle-notice] bank transaction ${row.plaid_transaction_id} failed: ${err.message}`);
    }
  }
}

function nextScanCursor(rows, pageSize) {
  if (rows.length < pageSize) return null;
  const last = rows[rows.length - 1];
  const createdAt = last?.cursor_created_at || last?.created_at;
  if (!last?.id || !last?.txn_date || !createdAt) return null;
  return { txn_date: last.txn_date, created_at: createdAt, id: last.id };
}

// Hourly entry point, after the Plaid sync stages the hour's rows
// (services/scheduler.js). Stale-claim recovery runs even with the gate off,
// as in sweepStaleClaims. One row's failure never stops the next: a row whose
// claim never landed is read again next hour; a claim left `processing` is
// parked by the sweep. Keyset pagination advances past rejected non-person
// credits so they cannot starve eligible payments.
async function reconcileZelleBankFeed({ now = Date.now(), pageSize = BANK_SCAN_LIMIT } = {}) {
  await recoverStaleClaims().catch((err) => logger.warn(`[zelle-notice] stale-claim recovery failed: ${err.message}`));
  // Money already recorded is checked against the bank whatever the gate says.
  await alertChangedSettlements().catch((err) => logger.warn(`[zelle-notice] changed-settlement check failed: ${err.message}`));
  await alertCrossAppliedMismatches({ now }).catch((err) => logger.warn(`[zelle-notice] cross-applied mismatch check failed: ${err.message}`));
  if (!isZelleBankReconcileEnabled()) return { skipped: 'gate_off' };
  const opts = { bareNameAccounts: bareNameAccountsFromEnv() };
  const counts = { read: 0, decided: 0, owned: 0, skipped: 0, failed: 0 };
  let after = null;
  for (let page = 0; page < MAX_SCAN_PAGES && counts.decided < BANK_SCAN_LIMIT; page += 1) {
    const rows = await bankRowsToDecide(now, { after, limit: pageSize });
    counts.read += rows.length;
    await processBankFeedPage(rows, now, opts, counts);
    after = nextScanCursor(rows, pageSize);
    if (!after) break;
  }
  await require('./zelle-recorded-link').linkRecordedTransfers()
    .catch((err) => logger.error(`[zelle-notice] linking recorded payments failed: ${err.message}`));
  if (counts.decided || counts.failed) logger.info(`[zelle-notice] bank feed pass: ${JSON.stringify(counts)}`);
  return counts;
}

module.exports = {
  RECORDED_BY,
  BANK_SOURCE,
  STALE_CLAIM_MS,
  recoverStaleClaims,
  retireMarkedEmails,
  sweepStaleClaims,
  closeIfSettled,
  directZelleRecentlyRecorded,
  settledInvoiceFor,
  zelleReference,
  noticeAlertKey,
  DUPLICATE_WINDOW_DAYS,
  STALE_NOTICE_MS,
  BANK_STALE_MS,
  BANK_LOOKBACK_DAYS,
  BANK_LINK_GRACE_DAYS,
  NEAR_AMOUNT_TOLERANCE_CENTS,
  isZelleBankReconcileEnabled,
  isZelleLastNameMatchEnabled,
  reconcileZelleBankFeed,
  buildCandidates,
  amountCentsOf,
  bankEvidenceHolds,
  BANK_CHANGED_ERROR,
  _private: {
    settleOrPark, parkedAlert, receiptCheckAlert, lateSettlementAlert, bankChangedAlert, crossAppliedMismatchAlert,
    bankRowsToDecide, claimBankNotice, alertChangedSettlements, alertCrossAppliedMismatches, resolveLastNameAutoMatch,
  },
};
