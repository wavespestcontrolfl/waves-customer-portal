/**
 * Statement-level dunning engine (Phase 2 — P4).
 *
 * The statement mirror of invoice-followups.js: when an unpaid NET-terms
 * statement passes its `due_date`, fire a terms-aware reminder chain
 * (due+0 / +15 / +30) to the payer's AP inbox — NEVER the homeowner. Email-only
 * (the statement bills AP; there is no homeowner contact in this lane).
 *
 * Eligibility is driven off the STATEMENT, not the followup row: a statement is
 * dunnable while `status IN (sent, viewed)` (delivered + owed, not yet paid and
 * not a payment-in-flight `processing`). `paid`/`void`/`processing` are excluded
 * by the status filter, so settling a statement stops its dunning even without an
 * explicit stop. `payer_statement_followups` is the per-step ledger + admin
 * pause/stop control; `runPending` self-heals (creates the row on first dun) so a
 * send that never armed a row can't silently skip dunning.
 *
 * `viewed` does NOT stop dunning — AP opening the pay link without paying is
 * exactly when we keep nudging (mirrors the invoice followups). Only paid / void /
 * processing pause it.
 *
 * Gated behind GATE_PAYER_STATEMENTS — `runPending` no-ops when off.
 * Config: server/config/payer-statement-followups.js. Design:
 * docs/design/payer-net-statements-plan.md (Dunning).
 */

const db = require('../models/db');
const logger = require('./logger');
const config = require('../config/payer-statement-followups');
const { isEnabled } = require('../config/feature-gates');
const EmailTemplateLibrary = require('./email-template-library');
const sendgrid = require('./sendgrid-mail');
const { resolveApRecipient, forcedRetryKey } = require('./payer-statement-email');
const { publicPortalUrl } = require('../utils/portal-url');
const { etParts, etDateString } = require('../utils/datetime-et');
const { dateOnlyString, formatDateOnly } = require('../utils/date-only');

// Delivered + owed + not a payment-in-flight: a reminder may be sent. `finalized`
// (closed, not yet delivered to AP) is intentionally excluded — dun only what AP
// has actually received. `processing`/`paid`/`void` stop dunning.
const DUNNABLE_STATEMENT_STATUSES = ['sent', 'viewed'];
const TERM_LABEL = { net15: 'Net 15', net30: 'Net 30', net60: 'Net 60', due_on_receipt: 'Due on receipt' };

function currency(n) {
  return `$${Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

// Days between two 'YYYY-MM-DD' strings via UTC-midnight math (no DST drift).
function daysBetweenYmd(fromYmd, toYmd) {
  const [fy, fm, fd] = String(fromYmd).split('-').map(Number);
  const [ty, tm, td] = String(toYmd).split('-').map(Number);
  return Math.round((Date.UTC(ty, tm - 1, td) - Date.UTC(fy, fm - 1, fd)) / 86400000);
}

/**
 * The Date representing {hour}:00 America/New_York on the calendar day that is
 * {daysAfter} days past the 'YYYY-MM-DD' due date (measured in NY local time).
 * DST-safe — probes EDT/EST on the target day (mirrors invoice-followups).
 */
function anchorToHourET(ymd, daysAfter, hour) {
  const [y, m, d] = String(ymd).split('-').map(Number);
  const base = new Date(Date.UTC(y, m - 1, d));
  base.setUTCDate(base.getUTCDate() + daysAfter);
  const yy = base.getUTCFullYear(), mm = base.getUTCMonth(), dd = base.getUTCDate();
  const probe = new Date(Date.UTC(yy, mm, dd, 12));
  const tzName = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', timeZoneName: 'short',
  }).format(probe).slice(-3); // "EDT" or "EST"
  const offsetHours = tzName === 'EDT' ? 4 : 5;
  return new Date(Date.UTC(yy, mm, dd, hour + offsetHours));
}

function nextTouchAtFor(dueDate, stepIndex) {
  const step = config.steps[stepIndex];
  if (!step) return null;
  return anchorToHourET(dateOnlyString(dueDate), step.daysAfterDue, config.sendWindow.hour);
}

/**
 * Get (or create) the one sequence row for a statement. Idempotent — the
 * UNIQUE(statement_id) index resolves a concurrent-create race.
 */
async function getOrCreateSequence(statementId, payerId = null, { database = db } = {}) {
  const existing = await database('payer_statement_followups').where({ statement_id: statementId }).first();
  if (existing) return existing;
  try {
    const [row] = await database('payer_statement_followups')
      .insert({ statement_id: statementId, payer_id: payerId || null, status: 'active', step_index: 0 })
      .returning('*');
    return row;
  } catch (err) {
    const raced = await database('payer_statement_followups').where({ statement_id: statementId }).first();
    if (raced) return raced;
    throw err;
  }
}

async function markCompleted(seqId) {
  await db('payer_statement_followups').where({ id: seqId })
    .update({ status: 'completed', next_touch_at: null, updated_at: db.fn.now() });
}

/**
 * Render + send ONE dunning touch for a statement. Idempotency is per
 * (statement, step) so a step never double-mails even across overlapping ticks.
 *
 * Result contract (consumed by fireStep):
 *  - `{ ok: true }`               — delivered (or the in-flight-race winner is).
 *  - `{ ok: true, deduped: true }`— already delivered under this key (don't
 *                                   re-count touches_sent).
 *  - `{ ok: false, blocked }`     — suppressed/blocked. NOT `deduped`, so
 *                                   fireStep PAUSES rather than advancing. A
 *                                   terminal-blocked dedupe lands here too (it is
 *                                   NOT a delivery), which is why a blocked step
 *                                   never silently advances.
 *  - `{ ok: false, retryable }`   — the send failed (outage, refused request): the
 *                                   next run tries again, up to maxFailedAttempts.
 *
 * `failedAttempts` is how many earlier runs failed on this step. A send whose outcome
 * the provider never confirmed is held by the email library under its key, so each
 * later run may use one more key. The earlier keys are asked first: a delivery that
 * was confirmed since then dedupes there and nothing is sent again.
 *
 * `forceRetry` (the explicit operator path) walks past terminally-blocked
 * generations to a FRESH key (`forcedRetryKey`) so a reminder whose key was once
 * suppressed can actually reach AP after the suppression is cleared — instead of
 * deduping against the dead blocked row forever.
 */
async function sendFollowupEmail(stmt, step, { forceRetry = false, failedAttempts = 0 } = {}) {
  const { apEmail, company } = await resolveApRecipient(stmt, db);
  if (!apEmail) return { ok: false, reason: 'no_ap_email' };
  if (!sendgrid.isConfigured()) return { ok: false, reason: 'email_not_configured' };

  const statementNumber = `S-${stmt.id}`;
  const amount = currency(stmt.total);
  const dueYmd = dateOnlyString(stmt.due_date);
  const daysPastDue = Math.max(0, daysBetweenYmd(dueYmd, etDateString()));
  // P5b: the public statement-pay page (/pay/statement/:token) now exists, so the
  // reminder carries an actionable online-pay CTA.
  const payUrl = `${publicPortalUrl()}/pay/statement/${stmt.token}`;
  const reminderLine = String(step.reminderLine || '')
    .replace(/\{\{statement_number\}\}/g, statementNumber)
    .replace(/\{\{amount_due\}\}/g, amount)
    .replace(/\{\{days_past_due\}\}/g, String(daysPastDue));

  const baseKey = `payer_statement_followup:${stmt.id}:${step.id}`;
  const send = {
    templateKey: 'payer.statement.followup',
    to: apEmail,
    payload: {
      company_name: company || 'Accounts Payable',
      statement_number: statementNumber,
      amount_due: amount,
      due_date: formatDateOnly(stmt.due_date, { fallback: '' }),
      days_past_due: String(daysPastDue),
      reminder_line: reminderLine,
      pay_url: payUrl,
      terms: TERM_LABEL[stmt.terms_snapshot] || stmt.terms_snapshot || '',
    },
    recipientType: 'payer',
    recipientId: stmt.payer_id || null,
    triggerEventId: baseKey,
    categories: ['payer_statement_followup', step.id],
    suppressionGroupKey: 'transactional_required',
  };
  const keyToUse = async (key) => (forceRetry ? forcedRetryKey(key, db) : key);
  let result = await sendUnderKey(send, await keyToUse(baseKey));
  for (let n = 1; n <= failedAttempts && result.unconfirmed; n += 1) {
    result = await sendUnderKey(send, await keyToUse(`${baseKey}:t${n}`));
  }
  return result;
}

// The email library's holds on an earlier attempt that the provider neither confirmed nor refused.
const UNCONFIRMED_HOLDS = ['provider_retry_ambiguous', 'provider_retry_exhausted'];

async function sendUnderKey(send, idempotencyKey) {
  try {
    const result = await EmailTemplateLibrary.sendTemplate({ ...send, idempotencyKey });
    // A dedupe is benign ONLY if the keyed delivery actually went out — otherwise
    // it's a terminal block masquerading as "already handled". Treat the blocked
    // dedupe as a failure so fireStep pauses (and an explicit forceRetry escapes
    // it via a fresh generation key) rather than silently advancing the step.
    if (result?.deduped) {
      if (result.sent) return { ok: true, deduped: true };
      return { ok: false, blocked: !!result.blocked, reason: result.reason || 'blocked' };
    }
    // `aborted`: refused before the provider was asked (its own guard could not run).
    if (result?.sent === false) return { ok: false, blocked: !!result.blocked, retryable: !!result.aborted, reason: result.reason || 'suppressed' };
    return { ok: true };
  } catch (err) {
    // Lost the idempotency race — a concurrent send for this exact step holds an
    // in-flight (only `queued`, not yet delivered) row. Do NOT advance and do NOT
    // pause: the winner owns the outcome (it may still fail and auto-retry under
    // the same key). Signal `inFlight` so fireStep re-evaluates next tick rather
    // than skipping the reminder. The email library's own retry worker counts as one too.
    if (err.code === 'EMAIL_SEND_IN_PROGRESS') return { ok: false, inFlight: true };
    const unconfirmed = UNCONFIRMED_HOLDS.includes(err.reason);
    if (err.code === 'EMAIL_PROVIDER_RETRY_HELD' && !unconfirmed) return { ok: false, inFlight: true };
    logger.error(`[payer-statement-followups] email ${idempotencyKey} failed: ${err.message}`);
    return { ok: false, retryable: true, unconfirmed, error: err.message };
  }
}

// Try again on the next run, or pause the reminders with the reason. Only while still active: a stop,
// a pause or a settled statement that landed during the send stays as it is.
async function recordFailedSend(stmt, seq, result, { forceRetry }) {
  const reason = result.reason || result.error || 'delivery_failed';
  // An office send counts too: its own unconfirmed key must not hold up the next one.
  const failedAttempts = (seq.failed_attempts || 0) + (result.retryable ? 1 : 0);
  const tryAgain = result.retryable && !forceRetry && failedAttempts % config.maxFailedAttempts !== 0;
  await db('payer_statement_followups').where({ id: seq.id, status: 'active' }).update({
    failed_attempts: failedAttempts,
    updated_at: db.fn.now(),
    ...(tryAgain ? {} : { status: 'paused', paused_reason: reason, next_touch_at: null }),
  });
  logger.warn(`[payer-statement-followups] S-${stmt.id} reminder not sent, ${tryAgain ? 'the next run tries again' : 'paused'} — ${reason}`);
  return { fired: false, reason };
}

/**
 * Fire the `stepIndex` touch for one statement, authoritatively re-reading state
 * (TOCTOU vs a settle/void between the sweep and now). Advances the sequence on
 * success; pauses it on a blocked address, or each time maxFailedAttempts runs in a
 * row could not send (the count is kept, so a resumed chain gets that many more). An operator send (`forceRetry`) that fails pauses at once: the
 * person who pressed it is looking at the reason.
 */
async function fireStep(statementId, stepIndex, { forceRetry = false } = {}) {
  const stmt = await db('payer_statements').where({ id: statementId }).first();
  if (!stmt || !DUNNABLE_STATEMENT_STATUSES.includes(stmt.status)) {
    // Settled / voided / went `processing` since the sweep — don't dun.
    return { fired: false, reason: 'not_dunnable' };
  }
  const seq = await getOrCreateSequence(stmt.id, stmt.payer_id);
  if (['paused', 'stopped', 'completed'].includes(seq.status)) return { fired: false, reason: seq.status };
  // A concurrent run already advanced past this step — don't re-fire it.
  if (seq.step_index !== stepIndex) return { fired: false, reason: 'step_advanced' };

  const step = config.steps[stepIndex];
  if (!step) { await markCompleted(seq.id); return { fired: false, reason: 'chain_exhausted' }; }

  const result = await sendFollowupEmail(stmt, step, { forceRetry, failedAttempts: seq.failed_attempts });
  // A concurrent send for this exact step is in flight (race). Don't advance and
  // don't pause — the winner owns the outcome; re-evaluate on the next tick so a
  // winner that later fails isn't skipped past.
  if (result.inFlight) return { fired: false, reason: 'in_flight' };
  if (!result.ok) return recordFailedSend(stmt, seq, result, { forceRetry });

  const nextIndex = stepIndex + 1;
  const nextAt = nextTouchAtFor(stmt.due_date, nextIndex);
  const touch = {
    step_index: nextIndex,
    touches_sent: seq.touches_sent + (result.deduped ? 0 : 1),
    last_touch_at: db.fn.now(),
    failed_attempts: 0,
    updated_at: db.fn.now(),
  };
  // The office may have paused or stopped the reminders, or the statement settled, while the email was going out.
  // The email still counts, but the status and next date set meanwhile stay.
  const stillActive = await db('payer_statement_followups').where({ id: seq.id, status: 'active' })
    .update({ ...touch, next_touch_at: nextAt, status: nextAt ? 'active' : 'completed' });
  if (!stillActive) await db('payer_statement_followups').where({ id: seq.id }).update(touch);
  logger.info(`[payer-statement-followups] S-${stmt.id} ${step.id} ${result.deduped ? 'deduped' : 'sent'} → step ${nextIndex}${nextAt ? '' : ' (chain complete)'}`);
  return { fired: !result.deduped, step: step.id };
}

/**
 * Cron entry point — fire every due touch. Driven off statements (self-healing):
 * any sent/viewed unpaid statement past its due date is considered, the sequence
 * row created on demand. One touch per statement per run (next tick fires the
 * next step), mirroring the invoice followups.
 */
async function runPending({ now = new Date() } = {}) {
  if (!isEnabled('payerStatements')) return { sent: 0, skipped: 0, skippedGate: true };

  // Double-guard the send window in ET (the cron schedule already enforces it).
  const dow = etParts(now).dayOfWeek;
  if (!config.sendWindow.daysOfWeek.includes(dow)) {
    logger.info('[payer-statement-followups] outside send window (day); skipping');
    return { sent: 0, skipped: 0 };
  }

  const today = etDateString(now);
  const rows = await db('payer_statements as s')
    .leftJoin('payer_statement_followups as f', 'f.statement_id', 's.id')
    .whereIn('s.status', DUNNABLE_STATEMENT_STATUSES)
    .whereNotNull('s.due_date')
    .where('s.due_date', '<=', today) // past due+0 (step 0 anchor)
    .select('s.id', 's.due_date', 'f.status as f_status', 'f.step_index as f_step_index', 'f.paused_until as f_paused_until');

  let sent = 0, skipped = 0;
  for (const row of rows) {
    // Timed pauses auto-resume once paused_until elapses (B-55), atomically
    // so an admin stop or pause-extension racing in skips this row.
    if (row.f_status === 'paused' && row.f_paused_until && new Date(row.f_paused_until) <= now) {
      const resumed = await db('payer_statement_followups')
        .where({ statement_id: row.id, status: 'paused' })
        .whereNotNull('paused_until')
        .where('paused_until', '<=', now)
        .update({ status: 'active', paused_until: null, updated_at: db.fn.now() });
      if (!resumed) {
        skipped++;
        continue;
      }
    } else if (['paused', 'stopped', 'completed'].includes(row.f_status)) {
      skipped++;
      continue;
    }
    const stepIndex = row.f_status ? row.f_step_index : 0;
    const step = config.steps[stepIndex];
    if (!step) { skipped++; continue; } // chain exhausted; fireStep would mark completed, but nothing to send

    // Is this step due yet? (query gives due+0; later steps gate on their offset.)
    const touchAt = anchorToHourET(dateOnlyString(row.due_date), step.daysAfterDue, config.sendWindow.hour);
    if (touchAt > now) { skipped++; continue; }

    try {
      const r = await fireStep(row.id, stepIndex);
      if (r.fired) sent++; else skipped++;
    } catch (err) {
      logger.error(`[payer-statement-followups] step fire failed for S-${row.id}: ${err.message}`);
      skipped++;
    }
  }
  logger.info(`[payer-statement-followups] runPending: ${sent} sent, ${skipped} skipped`);
  return { sent, skipped };
}

/**
 * Called when a statement settles (paid) or is voided. The runPending status
 * filter already prevents firing once a statement leaves sent/viewed; this just
 * tidies the row so it isn't left `active`. Best-effort — never let a dunning
 * side-effect break settlement. Tolerates a missing table (pre-deploy / mocks).
 */
async function stopOnStatementSettled(statementId, { database = db } = {}) {
  try {
    await database('payer_statement_followups')
      .where({ statement_id: statementId })
      .whereIn('status', ['active', 'paused'])
      .update({ status: 'completed', next_touch_at: null, updated_at: database.fn.now() });
  } catch (err) {
    logger.warn(`[payer-statement-followups] stopOnStatementSettled failed for S-${statementId}: ${err.message}`);
  }
}

// --- Admin controls (mirror invoice-followups) ------------------------------

async function getSequenceForStatement(statementId) {
  const seq = await db('payer_statement_followups').where({ statement_id: statementId }).first();
  if (!seq) return null;
  const nextStep = config.steps[seq.step_index] || null;
  return { ...seq, next_step_id: nextStep?.id || null, next_step_label: nextStep?.label || null, total_steps: config.steps.length };
}

async function pauseSequence(statementId, { reason, until, adminId } = {}) {
  const stmt = await db('payer_statements').where({ id: statementId }).first();
  const seq = await getOrCreateSequence(statementId, stmt?.payer_id);
  await db('payer_statement_followups').where({ id: seq.id }).update({
    status: 'paused',
    paused_reason: reason || null,
    paused_until: until || null,
    paused_by_admin_id: adminId || null,
    next_touch_at: null,
    updated_at: db.fn.now(),
  });
}

async function resumeSequence(statementId) {
  const seq = await db('payer_statement_followups').where({ statement_id: statementId }).first();
  if (!seq) return;
  const stmt = await db('payer_statements').where({ id: statementId }).first();
  if (!stmt || !DUNNABLE_STATEMENT_STATUSES.includes(stmt.status)) return;
  await db('payer_statement_followups').where({ id: seq.id }).update({
    status: 'active',
    paused_reason: null,
    paused_until: null,
    paused_by_admin_id: null,
    next_touch_at: nextTouchAtFor(stmt.due_date, seq.step_index),
    updated_at: db.fn.now(),
  });
}

async function stopSequence(statementId, { reason, adminId } = {}) {
  const stmt = await db('payer_statements').where({ id: statementId }).first();
  const seq = await getOrCreateSequence(statementId, stmt?.payer_id);
  await db('payer_statement_followups').where({ id: seq.id }).update({
    status: 'stopped',
    stopped_reason: reason || null,
    stopped_by_admin_id: adminId || null,
    next_touch_at: null,
    updated_at: db.fn.now(),
  });
}

/**
 * Fire the current step right now, even before it's due — the operator override
 * ("push them today"). Re-activates a paused sequence first.
 */
async function sendNextStepNow(statementId) {
  if (!isEnabled('payerStatements')) return { ok: false, error: 'gate_off' };
  const stmt = await db('payer_statements').where({ id: statementId }).first();
  if (!stmt) return { ok: false, error: 'statement_not_found' };
  if (!DUNNABLE_STATEMENT_STATUSES.includes(stmt.status)) return { ok: false, error: `Statement not dunnable from '${stmt.status}'` };

  const seq = await getOrCreateSequence(stmt.id, stmt.payer_id);
  if (['stopped', 'completed'].includes(seq.status)) return { ok: false, error: `Sequence is ${seq.status}` };
  if (!config.steps[seq.step_index]) return { ok: false, error: 'No further reminders to send' };

  if (seq.status !== 'active') {
    // From the status just read only: a stop that lands first wins, and fireStep then refuses.
    await db('payer_statement_followups').where({ id: seq.id, status: seq.status }).update({ status: 'active', updated_at: db.fn.now() });
  }
  // Explicit operator retry: walk past a terminally-blocked key to a fresh
  // generation so a reminder whose key was once suppressed actually reaches AP.
  const r = await fireStep(stmt.id, seq.step_index, { forceRetry: true });
  if (r.fired || r.reason === undefined) return { ok: true, step: r.step };
  return { ok: false, error: r.reason };
}

module.exports = {
  runPending,
  fireStep,
  stopOnStatementSettled,
  getSequenceForStatement,
  getOrCreateSequence,
  pauseSequence,
  resumeSequence,
  stopSequence,
  sendNextStepNow,
  nextTouchAtFor,
  DUNNABLE_STATEMENT_STATUSES,
};
