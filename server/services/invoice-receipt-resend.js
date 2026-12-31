/**
 * Operator-triggered receipt delivery for ONE paid invoice — the single writer
 * behind the Invoices page "Resend receipt" button (POST
 * /api/admin/invoices/:id/send-receipt) and the Intelligence Bar
 * `resend_receipt` tool. Returns `{ status, body }`: the HTTP shape the route
 * answers with, which the tool reads as its own outcome.
 *
 * Hits the branded email + the invoice_receipt SMS template, then stamps
 * invoices.receipt_sent_at so the UI can mark the service closed.
 * `via`: 'email' | 'sms' | 'both' (default 'both'); `memo` ≤400 chars.
 * `sawUnsent` (optional): the receipt state the caller's own card showed;
 * defaults to the live row's, as the route has always derived it.
 * `holdUnknownOutcome` (the IB tool; the route leaves it off): when a leg's
 * provider outcome is unknown and nothing was recorded delivered, the claimed
 * automatic receipt job is parked for reconciliation instead of handed back to
 * the drain, which would send again (see releaseOperatorReceiptClaim).
 * One operator send per invoice at a time: everything from the receipt-job claim to its
 * release runs under a Postgres advisory lock (receipt-send-lock.js, nothing persisted); a
 * second send meets 409 receipt_delivery_in_flight with no effects, and runs only after the
 * first has stamped receipt_sent_at and released.
 * `expect` (the IB tool; the route passes none): `{ approved, rederive }` — the
 * version the operator approved and a function that re-derives it. The writer
 * owns the final check: once it holds the claim (so no other operator send or
 * the drain can run on this invoice) and before the closeout or either leg, it
 * re-derives and refuses with 409 `receipt_approval_changed` on ANY difference
 * (receipt_sent_at, recipients, amount, linked visit, channels): no effect, the
 * claim handed back untouched. `rederive({ownClaimToken})` must ignore the
 * caller's own claim row. The closeout that follows resolves the linked visit
 * once more, so it is handed the visit that version names
 * (`approved.closeout_visit`), or 'none': a visit that became closable after
 * the check stays open for this run (runCloseout).
 * Besides `{status, body}` the result carries what the caller must not guess:
 * `lockLost` / `stampWritten` (the send lock's session ended mid-send: which step found it,
 * and whether the stamp was written),
 * `closeout` (what the visit closeout ahead of the legs reported), `delivery`
 * (per-leg certainty, see smsDelivery / emailDelivery) and `queue` (what became
 * of the automatic receipt job, from releaseOperatorReceiptClaim) — never part
 * of the route's body.
 */
const db = require('../models/db');
const logger = require('./logger');
const { withReceiptSendLock } = require('./receipt-send-lock');

// Per leg: 'sent' | 'not_sent' | 'unknown' | 'not_requested' — from the senders'
// own structured evidence, never from message text.
//  - Text: the messaging layer's deliveryOutcome (accepted / not_sent /
//    uncertain, originating in twilio.js and carried by sendCustomerMessage),
//    which InvoiceService.sendReceipt puts on a thrown error as providerOutcome.
//    classifyDeliveryCertainty is the shared reader (the IB send_sms tools, the
//    dunning and briefing senders all use it). A throw without providerOutcome
//    came from sendReceipt's own pre-dispatch work: nothing was handed to Twilio.
//  - Email: sendReceiptEmail tags a post-handoff failure deliveryOutcome
//    'uncertain' (SendGrid handoff started, no definite rejection); every
//    other failure is a definite non-send.
function smsDelivery(result, err) {
  if (result?.sent) return 'sent';
  if (!err?.providerOutcome) return 'not_sent';
  const { classifyDeliveryCertainty } = require('./messaging/send-customer-message');
  return classifyDeliveryCertainty(err.providerOutcome);
}
const emailDelivery = (result) => (result?.ok ? 'sent' : result?.deliveryOutcome === 'uncertain' ? 'unknown' : 'not_sent');

// Re-read, just before each delivery leg, the approved facts that leg depends
// on. The send lock excludes other receipt sends, not contact or payment edits,
// and the closeout and the email leg both take time. The full approved version
// is not compared here: those steps have legitimately moved the rest (linked
// visit, job state).
const LEG_DRIFT = 'recipient, amount or receipt opt-out changed after approval';
async function legStillApproved(expect, claim, id) {
  try {
    const current = await expect.rederive({ ownClaimToken: claim.token || null });
    return Boolean(current)
      && current.recipients_key === expect.approved.recipients_key
      && current.amount === expect.approved.amount
      && current.paid === expect.approved.paid
      // An opt-out set since the card: the manual email ignores receipt preferences, so the operator
      // must see it on a fresh card first (absent = not opted out).
      && Boolean(current.opted_out) === Boolean(expect.approved.opted_out);
  } catch (err) {
    logger.warn(`[invoice-receipt-resend] text-leg re-check failed for ${id}: ${err.message}`);
    return false;
  }
}

// One send's state, threaded through the lifecycle steps below (everything the
// result and the caller's reporting read).
function newSend(id, invoice, { memo, via, actorTechnicianId, sawUnsent, holdUnknownOutcome, expect }) {
  return {
    id,
    invoice,
    via,
    memo: typeof memo === 'string' ? memo.trim().slice(0, 400) : '',
    actorTechnicianId,
    sawUnsent,
    holdUnknownOutcome,
    expect,
    emailResult: { ok: false, skipped: true },
    smsResult: { ok: false, skipped: true },
    smsThrown: null,
    closeout: null,
    refused: null,
    queue: 'none',
    lockLost: null, // the first step that found the send lock's session gone
    stampWritten: null,
    stampBy: null, // 'send' (stampReceipt) or 'settlement' (the claim release's own stamp)
    delivery: { email: 'not_requested', sms: 'not_requested' },
  };
}

const IN_FLIGHT = 'receipt_delivery_in_flight';
const early409 = (error, code) => ({ early: { status: 409, body: { error, code } } });

// Acquire: the lock's own ownership, then the invoice's queued receipt job is claimed before
// anything else runs, so it cannot deliver a second receipt around this send. Returns
// { early } (a refusal with no effects) or { claim }.
async function acquireClaim(s, stillHeld) {
  const { claimReceiptJobForOperatorSend } = require('./receipt-delivery-queue');
  if (!stillHeld('before_claim')) {
    return early409('The send lock was lost before anything was sent — nothing was sent. Try again in a minute.', IN_FLIGHT);
  }
  // requirePaid: the paid check at the top of sendInvoiceReceipt can be overtaken by an Undo of the payment; the claim re-reads it under the claim lock.
  const claim = await claimReceiptJobForOperatorSend(s.id, { sawUnsent: s.sawUnsent ?? !s.invoice.receipt_sent_at, requirePaid: true });
  if (claim.notPaid) return early409('This invoice is no longer paid — nothing was sent.', 'invoice_not_paid');
  if (claim.inFlight) {
    return early409(claim.byOperator
      ? 'Another receipt send for this invoice is in progress — refresh in a minute before resending.'
      : 'The automatic receipt for this invoice is being delivered right now — refresh in a minute before resending.', IN_FLIGHT);
  }
  if (claim.alreadySent) return early409('This receipt was already sent — refresh the page.', 'receipt_already_sent');
  return { claim };
}

// Verify: the final check, under the claim and ahead of every effect.
async function verifyApproved(s, claim) {
  if (!s.expect) return;
  let current = null;
  try {
    current = await s.expect.rederive({ ownClaimToken: claim.token || null });
  } catch (err) {
    logger.warn(`[invoice-receipt-resend] approved-state re-check failed for ${s.id}: ${err.message}`);
  }
  if (!current || JSON.stringify(current) !== JSON.stringify(s.expect.approved)) {
    s.refused = {
      status: 409,
      body: {
        error: 'What this receipt would do changed after it was approved (or could not be re-checked) — nothing was sent.',
        code: 'receipt_approval_changed',
      },
    };
  }
}

// Invoice issued ⇒ visit completed (owner ruling 2026-09-07, dark behind
// GATE_INVOICE_ISSUED_CLOSES_VISIT): the operator's "resend receipt" is the reachable
// retry for a payment-triggered closeout that did not finish (pre-push P1). Runs once,
// ahead of BOTH legs, so an email-only resend retries too; a completed visit refuses quietly.
// GATE_REPORT_AFTER_PAY: a resend retries a close and records no hold (`recordHold: false`), so it
// does what its card's preview read: a visit the payment holds, or would hold, stays open today.
// A card-driven resend (`expect`) closes only the visit its card named (`closeout_visit`), or none. The
// closeout resolves the visit again, after verifyApproved, and what it finds can differ: a bill added in
// between ends a hold the card read, a technician arrives. The closeout is handed the card's target and
// leaves any other visit open (pre-push audit round 12 on #8239). The target limits this run only
// (`targetBindsRetries: false`): its refusal (`visit_not_on_card`) is read by no retry sweep, so each
// decides that visit as if this resend had not run. The Invoices route shows no card and names no target.
async function runCloseout(s, stillHeld) {
  if (!stillHeld('before_closeout')) return;
  const { closeOutVisitForIssuedInvoice } = require('./invoice-issued-closeout');
  s.closeout = await closeOutVisitForIssuedInvoice({
    invoiceId: s.id,
    trigger: 'paid',
    actorTechnicianId: s.actorTechnicianId,
    recordHold: false,
    ...(s.expect ? { approvedTarget: s.expect.approved.closeout_visit || 'none', targetBindsRetries: false } : {}),
  });
}

// Before each delivery leg: the approval re-check first (it awaits database reads), then lock
// ownership immediately before the sender is invoked. Returns the reason the leg must not run, or null.
async function legBlockedBy(s, claim, stillHeld, step) {
  if (s.expect && !(await legStillApproved(s.expect, claim, s.id))) return LEG_DRIFT;
  if (!stillHeld(step)) return 'send lock lost';
  return null;
}

// Where a provider request starts, keep what protects it alive for as long as it can be in flight: the
// send lock's lease is re-armed and the operator claim's locked_at is refreshed, for the provider
// client's own timeout plus a margin (receipt-handoff-window.js). Without it a request that starts near
// the end of the lease or of the claim's staleness window can still be running when the lock drops or
// stale recovery settles the claim, and another send then repeats a request the provider may have
// accepted. The refresh runs on the lock's own session, never the pool: the App path calls the guard
// while it holds a pooled transaction, and DB_POOL_MAX=2 leaves no slot to wait on. Returns the reason
// the request must not start, or null.
async function keepAliveAtHandoff(s, channel) {
  const { handoffWindowMs } = require('./receipt-handoff-window');
  const { heartbeatOperatorReceiptClaim } = require('./receipt-delivery-queue');
  if (!s.owner.extendLease(handoffWindowMs(channel))) return 'send lock lost';
  const beat = await heartbeatOperatorReceiptClaim(s.claim, s.owner.query).catch((err) => {
    logger.warn(`[invoice-receipt-resend] claim heartbeat failed for ${s.id}: ${err.message}`);
    return false;
  });
  return beat ? null : 'receipt claim lost';
}

// The provider-handoff guard, run by the sender at the point just before the provider request (a long
// pre-dispatch step — recipient and payment reads, short link, PDF — can outlive the lock's lease and let
// a contact or payment edit land). It makes no pooled database read: senders call it while holding their
// own pooled transaction (App delivery holds one per notification), so a pooled read here could exhaust a
// small pool. In order: lock ownership; then what the sender is about to deliver — the facts it reports,
// { channel, to, amount, paid } — bound to the approved recipient, amount and paid date (`expect.matches`,
// supplied by the tool; absent = no binding, as for the Invoices route); then the lock lease and the
// claim are kept alive for the request (keepAliveAtHandoff), and ownership is read once more. The database
// re-derivation stays in legBlockedBy, immediately before the sender. `abortedBy` records why.
function handoffGuard(s, stillHeld, step) {
  const guard = async (facts) => {
    const refuse = (reason) => { guard.abortedBy = reason; return false; };
    if (!stillHeld(step)) return refuse('send lock lost');
    if (s.expect?.matches && !(await s.expect.matches(facts, s.owner.query))) return refuse(LEG_DRIFT);
    let kept;
    try {
      kept = await keepAliveAtHandoff(s, facts?.channel);
    } catch (err) {
      logger.warn(`[invoice-receipt-resend] handoff keep-alive failed for ${s.id}: ${err.message}`);
      kept = 'send lock lost';
    }
    if (kept) return refuse(kept);
    return stillHeld(step) ? true : refuse('send lock lost');
  };
  guard.abortedBy = null;
  return guard;
}

async function runEmailLeg(s, claim, stillHeld) {
  const { recordOperatorReceiptDelivered } = require('./receipt-delivery-queue');
  const blocked = await legBlockedBy(s, claim, stillHeld, 'before_email');
  if (blocked) {
    s.emailResult = { ok: false, error: blocked };
    s.delivery.email = 'not_sent';
    return;
  }
  const { sendReceiptEmail } = require('./invoice-email');
  const guard = handoffGuard(s, stillHeld, 'before_email');
  s.emailResult = await sendReceiptEmail(s.id, { memo: s.memo, beforeProviderHandoff: guard }).catch((err) => ({ ok: false, error: err.message }));
  s.delivery.email = emailDelivery(s.emailResult);
  // Vetoed at the provider boundary: the guard's own reason, only when the sender confirms a
  // definite non-send. Accepted or uncertain evidence is never overridden by a guard refusal.
  if (guard.abortedBy && s.delivery.email === 'not_sent') s.emailResult = { ok: false, error: guard.abortedBy };
  if (s.emailResult.ok) await recordOperatorReceiptDelivered(claim, 'email');
}

async function runTextLeg(s, claim, stillHeld) {
  const { recordOperatorReceiptDelivered } = require('./receipt-delivery-queue');
  const blocked = await legBlockedBy(s, claim, stillHeld, 'before_text');
  if (blocked) {
    s.smsResult = { ok: false, error: blocked };
    s.delivery.sms = 'not_sent';
    return;
  }
  const InvoiceService = require('./invoice');
  const guard = handoffGuard(s, stillHeld, 'before_text');
  // Manual operator resend — pass force:true to override the auto-send idempotency guard
  // (otherwise re-clicking SEND RECEIPT would no-op for invoices already auto-receipted by the
  // Stripe webhook). recordActivity:false because the activity_log row is written once, below,
  // with the memo and channel mix.
  try {
    const r = await InvoiceService.sendReceipt(s.id, {
      force: true, recordActivity: false, hasEmailLeg: s.via === 'both', operatorInitiated: true, beforeProviderHandoff: guard,
    });
    s.smsResult = r?.sent ? { ok: true } : { ok: false, error: r?.reason || r?.code || 'not-sent' };
  } catch (err) {
    s.smsResult = { ok: false, error: err.message };
    s.smsThrown = err;
  }
  s.delivery.sms = smsDelivery(s.smsResult.ok ? { sent: true } : null, s.smsThrown);
  // Vetoed at the provider boundary: the guard's own reason, only when the sender confirms a
  // definite non-send. The text leg can reach several App devices and the guard runs per device:
  // one accepted before a later refusal is a delivered receipt, never reported as not sent.
  if (guard.abortedBy && s.delivery.sms === 'not_sent') s.smsResult = { ok: false, error: guard.abortedBy };
  // A throw AFTER the provider accepted the text (its bookkeeping failed) is a delivered
  // receipt: record, stamp and release as sent, or the "failure" invites a duplicate resend.
  if (s.delivery.sms === 'sent') s.smsResult = { ok: true };
  if (s.smsResult.ok) await recordOperatorReceiptDelivered(claim, 'sms');
}

// Stamp receipt metadata whenever at least one channel succeeded. If both failed, leave
// receipt_sent_at NULL so the operator can retry.
async function stampReceipt(s, stillHeld) {
  if (!(s.emailResult.ok || s.smsResult.ok)) return;
  if (!stillHeld('before_stamp')) {
    s.stampWritten = false;
    return;
  }
  await db('invoices').where({ id: s.id }).update({ receipt_sent_at: db.fn.now(), receipt_memo: s.memo || null });
  s.stampWritten = true;
  s.stampBy = 'send';
}

// Deliver: closeout, then the requested legs, then the stamp.
async function deliver(s, claim, stillHeld) {
  await runCloseout(s, stillHeld);
  if (s.via === 'email' || s.via === 'both') await runEmailLeg(s, claim, stillHeld);
  if (s.via === 'sms' || s.via === 'both') await runTextLeg(s, claim, stillHeld);
  await stampReceipt(s, stillHeld);
}

// Settle: hand the claimed job back (or close it) and record what became of it.
async function settleClaim(s, claim) {
  const { releaseOperatorReceiptClaim } = require('./receipt-delivery-queue');
  const holdForReconciliation = s.holdUnknownOutcome && s.emailResult.ok !== true
    && (s.delivery.email === 'unknown' || s.delivery.sms === 'unknown');
  const report = {};
  s.queue = await releaseOperatorReceiptClaim(claim, {
    emailDelivered: s.emailResult.ok === true,
    smsDelivered: s.smsResult.ok === true,
    smsResult: s.smsResult,
    emailResult: s.emailResult,
    report,
    ...(holdForReconciliation ? { holdForReconciliation } : {}),
  });
  // A delivered leg makes the release stamp an unstamped invoice itself (claimed jobs only). When the
  // send's own stamp was skipped (lock lost), the stamp may still have been recorded here: say which.
  if (s.stampWritten === false && report.stamped === true) {
    s.stampWritten = true;
    s.stampBy = 'settlement';
  }
}

// Everything from the claim to its release, under the send lock. Ownership is checked
// before each effect: once the lock's session is gone another send may hold the lock, so
// nothing further starts (the release is cleanup of our own claim, not a new effect).
async function lockedSend(s, owner) {
  const stillHeld = (step) => {
    if (owner.lost()) {
      s.lockLost = s.lockLost || step;
      return false;
    }
    return true;
  };
  const acquired = await acquireClaim(s, stillHeld);
  if (acquired.early) return acquired;
  const { claim } = acquired;
  s.owner = owner;
  s.claim = claim;
  try {
    await verifyApproved(s, claim);
    if (!s.refused) await deliver(s, claim, stillHeld);
  } finally {
    await settleClaim(s, claim);
  }
  return {};
}

const lockRefusal = (lock) => ({
  status: 409,
  body: {
    error: lock.reason === 'unavailable'
      ? 'A receipt send could not start (the send lock is busy or unavailable) — nothing was sent; try again in a minute.'
      : 'Another receipt send for this invoice is in progress — refresh in a minute before resending.',
    code: IN_FLIGHT,
  },
});

async function recordActivity(s) {
  if (!(s.emailResult.ok || s.smsResult.ok)) return;
  await db('activity_log').insert({
    customer_id: s.invoice.customer_id,
    action: 'invoice_receipt_sent',
    description: `Receipt sent for invoice ${s.invoice.invoice_number}`
      + ` (${[s.emailResult.ok && 'email', s.smsResult.ok && 'sms'].filter(Boolean).join(' + ')})`
      + (s.memo ? ` — memo: ${s.memo.slice(0, 80)}${s.memo.length > 80 ? '…' : ''}` : ''),
  }).catch((err) => logger.warn(`[admin-invoices] activity_log insert failed: ${err.message}`));
}

async function sendInvoiceReceipt(invoiceId, { memo, via = 'both', actorTechnicianId = null, sawUnsent, holdUnknownOutcome = false, expect = null } = {}) {
  if (!['email', 'sms', 'both'].includes(via)) {
    return { status: 400, body: { error: "via must be 'email', 'sms', or 'both'" } };
  }
  const invoice = await db('invoices').where({ id: invoiceId }).first();
  if (!invoice) return { status: 404, body: { error: 'Invoice not found' } };
  if (invoice.status !== 'paid') {
    return { status: 400, body: { error: 'Invoice is not paid — receipt can only be sent for paid invoices' } };
  }

  const s = newSend(invoiceId, invoice, { memo, via, actorTechnicianId, sawUnsent, holdUnknownOutcome, expect });
  // One operator send per invoice at a time (a Postgres advisory lock held on its own
  // connection for the whole send — see receipt-send-lock.js): claim, the re-check, the
  // closeout, both legs, the receipt_sent_at stamp and the claim release all run under it,
  // so a second send starts only after the first has stamped and released.
  const lock = await withReceiptSendLock(invoiceId, (owner) => lockedSend(s, owner));
  if (!lock.acquired) return lockRefusal(lock);
  if (lock.value.early) return lock.value.early;
  if (s.refused) return { ...s.refused, queue: s.queue };

  await recordActivity(s);
  const updated = await db('invoices').where({ id: invoiceId }).first();
  return {
    status: 200,
    body: { ok: s.emailResult.ok || s.smsResult.ok, email: s.emailResult, sms: s.smsResult, invoice: updated },
    closeout: s.closeout,
    delivery: s.delivery,
    queue: s.queue,
    // The first step that found the send lock lost (its remaining steps were not started), and whether
    // the receipt_sent_at stamp was written — by the send, or by the claim release's own stamp (stampBy) — (false:
    // not recorded; null: nothing to stamp).
    lockLost: s.lockLost,
    stampWritten: s.stampWritten,
    stampBy: s.stampBy,
  };
}

module.exports = { sendInvoiceReceipt, smsDelivery };
