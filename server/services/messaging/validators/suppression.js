/**
 * Suppression validator. Checks whether a recipient is on the
 * messaging_suppression list for any of: HARD opt-out, wrong-number flag,
 * or per-customer DNC. Wrong-number records survive even when the phone
 * later gets reused — they're keyed on the (phone, recorded_at) pair
 * with an active flag.
 *
 * The table itself ships in commit 7's migration (alongside
 * message_audit_log). Until that migration runs, this validator no-ops
 * gracefully — load_suppression_state catches a missing-table error and
 * returns null, and validators interpret null as "no suppression record".
 *
 * Consent suppression is HARD across purposes, audiences, and channels,
 * with two carve-outs. non_mobile is an SMS-capability fact and does not
 * suppress Email or App. And a payment or billing EMAIL is stopped only by
 * a staff do-not-contact (or an unknown reason): a STOP text and a
 * wrong-number flag are facts about the phone, and payment emails cannot
 * be turned off (owner ruling 2026-09-27; texts still honor STOP).
 * A consent entry blocks until explicitly cleared. The only escape
 * hatch is a START keyword on the inbound channel, which is handled by
 * the twilio-webhook STOP/START flow and clears the suppression record.
 */

const db = require('../../../models/db');
const { lockSmsPhone } = require('../../../utils/customer-comms-lock');
const logger = require('../../logger');
const { toE164 } = require('../../../utils/phone');

// Shared decision point (codex r2 P1): SMS has an independent kill switch
// (sms_enabled on notification_prefs) ONLY when a loaded prefs row exists;
// recipients without a prefs row (leads, applicants, or no-row customers)
// have no independent backup and fail closed with a retryable hold on an
// unreadable suppression lookup. Push (App) and billing Email also have no
// independent phone-suppression signal and fail closed on an unknown read.
const SUPPRESSION_RETRY_MS = 5 * 60 * 1000;

function requiresVerifiedSuppression(channel) {
  return channel === 'push' || channel === 'email';
}

// The one rule for which phone suppressions stop a payment or billing email
// (owner ruling 2026-09-27): a staff do-not-contact and any reason not named
// here do; a STOP text (keyword, natural-language, or the carrier-reported
// 'opt_out' the Twilio callback and 21610 paths write), a wrong-number flag
// and a landline fact do not. The collections contact policy reads the same
// rule.
const PHONE_FACT_REASONS = new Set(['opt_out', 'opt_out_keyword', 'opt_out_natural_language', 'wrong_number', 'non_mobile']);

function suppressionBlocksPaymentEmail(reason) {
  return !PHONE_FACT_REASONS.has(reason);
}

function isBillingEmail(input) {
  if (input.channel !== 'email') return false;
  if (input.metadata?.billingDeliveryLeg) return true;
  return Boolean(require('../billing-channel-routing').billingDeliveryCategory(input));
}

// The refusal for suppression state that was not positively loaded, or null when the read is not required or succeeded.
// policy.requireVerifiedSuppression: a purpose with no independent opt-out backup (payer_payment_link reads no notification
// prefs for its recipient) must see the phone's suppression row POSITIVELY loaded, like push and billing email.
// Recipients with no notification_prefs row (leads, applicants, or no-row customers) likewise fail closed with a
// schedulable retry hold so callers like voicemail-lead-sms and missed-call-text-back wait and retry instead of sending.
function unverifiedSuppressionRefusal(input, policy, contactState) {
  const policyRequires = policy?.requireVerifiedSuppression === true;
  const noPrefsBackup = input?.channel === 'sms' && !contactState?.prefs && ['customer', 'lead', 'applicant'].includes(input?.audience);
  if (!(requiresVerifiedSuppression(input.channel) || policyRequires || noPrefsBackup) || contactState?.suppressionLoaded === true) return null;
  const schedulable = Boolean(input.metadata?.billingDeliveryLeg || noPrefsBackup);
  const unavailable = { ok: false, code: 'SUPPRESSION_LOOKUP_FAILED', reason: `Suppression state unavailable for ${input.channel} delivery`,
    ...((policyRequires || schedulable) ? { retryable: true, deliveryOutcome: 'not_sent' } : {}) };
  // An explicit billing leg or a no-prefs recipient is refused with a schedulable
  // retry hold so producers can queue or retry instead of permanently dropping.
  return schedulable ? {
    ...unavailable, retryable: true, deferred: true, deliveryOutcome: 'not_sent',
    nextAllowedAt: new Date(Date.now() + SUPPRESSION_RETRY_MS).toISOString(),
  } : unavailable;
}

/**
 * @param {import('../policy').SendCustomerMessageInput} input
 * @param {Object} policy
 * @param {Object} contactState - augmented by loadSuppressionState before this validator runs
 * @returns {Promise<{ ok: boolean, code?: string, reason?: string }>}
 */
async function checkSuppression(input, policy, contactState) {
  const unverified = unverifiedSuppressionRefusal(input, policy, contactState);
  if (unverified) return unverified;
  const suppression = contactState && contactState.suppression;
  if (!suppression) return { ok: true };
  if (isBillingEmail(input) && !suppressionBlocksPaymentEmail(suppression.reason)) return { ok: true };

  if (suppression.reason === 'opt_out_keyword' || suppression.reason === 'opt_out_natural_language') {
    return {
      ok: false,
      code: 'SUPPRESSED_OPT_OUT',
      reason: `Recipient is suppressed (reason: ${suppression.reason}, since ${suppression.created_at})`,
    };
  }
  if (suppression.reason === 'wrong_number') {
    return {
      ok: false,
      code: 'SUPPRESSED_WRONG_NUMBER',
      reason: `Recipient is on the wrong-number suppression list (since ${suppression.created_at})`,
    };
  }
  if (suppression.reason === 'manual_dnc') {
    return {
      ok: false,
      code: 'SUPPRESSED_MANUAL_DNC',
      reason: 'Recipient was manually added to the do-not-contact list by an operator',
    };
  }
  if (suppression.reason === 'non_mobile') {
    if (input.channel === 'email' || input.channel === 'push') return { ok: true };
    return {
      ok: false,
      code: 'SUPPRESSED_NON_MOBILE',
      reason: `Recipient's number is a landline / non-SMS-capable line (learned from a carrier delivery failure, since ${suppression.created_at})`,
    };
  }

  return {
    ok: false,
    code: 'SUPPRESSED_OTHER',
    reason: `Recipient is suppressed (reason: ${suppression.reason || 'unknown'})`,
  };
}

/**
 * Load the active suppression record (if any) for the recipient phone.
 * Augments contactState in-place.
 *
 * Schema (lands in commit 7 migration):
 *   messaging_suppression
 *     phone           text    primary key
 *     reason          text    'opt_out_keyword'|'opt_out_natural_language'|'wrong_number'|'manual_dnc'|'other'
 *     active          bool    default true
 *     source          text    e.g. 'twilio_webhook_STOP'
 *     captured_body   text    the inbound text that triggered it
 *     created_at      timestamptz
 *     cleared_at      timestamptz nullable — when START or admin clears it
 */
async function loadSuppressionState(input, contactState, dbh = db) {
  if (!input || !input.to) return contactState;
  try {
    // Suppression rows written by the Twilio webhook carry the canonical
    // E.164 sender value, but input.to can arrive formatted (e.g.
    // '+44 20 7946 0958' survives normalizeRecipient). Query both forms —
    // an exact-only match would miss an ACTIVE STOP while the (equally
    // canonicalized) inbound-history evidence matches, and the consent
    // validator's no-prefs exception would send to an opted-out number
    // (Codex P1 on PR #3057, 2396f5557).
    const candidates = [...new Set([input.to, toE164(input.to)].filter(Boolean))];
    const row = await dbh('messaging_suppression')
      .whereIn('phone', candidates)
      .where({ active: true })
      .first();
    if (row) {
      contactState.suppression = row;
    }
    // Positive-load marker: the query SUCCEEDED (row or clean no-row).
    // The consent validator's no-prefs conversational exception requires
    // this — transient errors and the missing-table state both leave it
    // unset, so unknown suppression state can never authorize that
    // exception even though legacy paths below stay fail-open.
    contactState.suppressionLoaded = true;
  } catch (err) {
    if (dbh.isTransaction) throw err;
    // ONLY the undefined-relation error (Postgres 42P01) means "migration
    // not yet applied" and may fail open. Matching any error that merely
    // mentions the table name (e.g. "permission denied for table
    // messaging_suppression") would skip the failure flag below and let
    // the consent validator's no-prefs exception send to a possibly
    // suppressed number (Codex P1 on 5fbf59c8b).
    if (err && (err.code === '42P01' || /relation .* does not exist/i.test(err.message || ''))) {
      // Migration not yet applied. Fail open for the legacy paths — the
      // consent validator's sms_enabled=false path still catches the most
      // common opt-out case (which the existing twilio-webhook STOP handler
      // already writes). suppressionLoaded stays unset though: in this state
      // a pre-customer STOP may exist ONLY as an inbound sms_log row
      // (recordSuppression had no table to write to), which the no-prefs
      // exception would read as positive reply evidence — so that exception
      // must treat missing-table as unknown, not clean (Codex P2 on
      // 2396f5557).
      return contactState;
    }
    logger.warn(`[messaging:suppression] lookup failed: ${err.message}`);
    // Transient failure: suppression state is UNKNOWN, not empty.
    // checkSuppression keeps failing open here (recipients with a prefs
    // row still have the sms_enabled gate), but the consent validator's
    // no-prefs conversational exception requires positively loaded
    // suppression state and turns this flag into the retryable
    // CONSENT_LOOKUP_FAILED (Codex P1 on PR #3057, 92cb96ae4).
    contactState.suppressionLookupFailed = true;
  }
  return contactState;
}

/**
 * Insert / upsert a suppression record. Called by the inbound webhook
 * the moment STOP / wrong-number is detected, before any outbound queue
 * fires. Idempotent — repeated calls just re-stamp the row.
 */
async function recordSuppression({ phone, reason, source, capturedBody, dbh = db }) {
  if (!phone) throw new Error('recordSuppression: phone is required');
  if (!reason) throw new Error('recordSuppression: reason is required');
  try {
    phone = toE164(phone);
    if (!dbh.isTransaction) {
      return await dbh.transaction(trx => recordSuppression({ phone, reason, source, capturedBody, dbh: trx }));
    }
    await lockSmsPhone(dbh, phone);
    await dbh('messaging_suppression')
      .insert({
        phone,
        reason,
        source: source || null,
        captured_body: capturedBody ? String(capturedBody).slice(0, 1000) : null,
        active: true,
        created_at: dbh.fn.now(),
      })
      .onConflict('phone')
      .merge({
        reason,
        source: source || null,
        captured_body: capturedBody ? String(capturedBody).slice(0, 1000) : null,
        active: true,
        cleared_at: null,
      })
      // A standing staff do-not-contact is never replaced: it is the one
      // suppression that also stops payment emails (owner ruling
      // 2026-09-27), and a later STOP, wrong-number reply or carrier opt-out
      // only restates that the phone is blocked.
      .whereRaw("NOT (messaging_suppression.active AND messaging_suppression.reason = 'manual_dnc')");
    return { ok: true };
  } catch (err) {
    logger.warn(`[messaging:suppression] recordSuppression failed: ${err.message}`);
    return { ok: false, error: err.message };
  }
}

/**
 * Record a non-mobile (landline) suppression learned from a carrier delivery
 * failure, WITHOUT clobbering any pre-existing suppression record.
 *
 * Unlike recordSuppression (which upserts/merges on conflict — correct for an
 * explicit STOP/wrong-number signal), this is an automatic signal inferred from
 * a single bounce, so it must never overwrite a stronger, intentional record
 * (opt_out, wrong_number, manual_dnc) nor resurrect an admin-cleared row. We
 * therefore insert-if-absent: a conflict on the phone PK is silently ignored,
 * leaving any existing row (active or cleared, any reason) exactly as it was.
 *
 * Returns { ok, recorded } — recorded=true only when a brand-new row was written.
 */
async function recordNonMobileSuppression({ phone, source, supersedeClearedBefore = null, dbh = db }) {
  if (!phone) throw new Error('recordNonMobileSuppression: phone is required');
  try {
    phone = toE164(phone);
    if (!dbh.isTransaction) {
      return await dbh.transaction(trx => recordNonMobileSuppression({ phone, source, supersedeClearedBefore, dbh: trx }));
    }
    await lockSmsPhone(dbh, phone);
    const q = dbh('messaging_suppression')
      .insert({
        phone,
        reason: 'non_mobile',
        source: source || 'twilio_status_callback',
        active: true,
        created_at: dbh.fn.now(),
      })
      .onConflict('phone')
      // insert-if-absent, with ONE carve-out: a pure clearance TOMBSTONE
      // (reason='cleared' — written by clearSuppression when a START
      // arrived for a phone with no standing row) is supersedable by a
      // genuine landline verdict, or generic SMS keeps burning sends at a
      // known non-mobile number forever (codex #3495). Every other
      // existing row — active anything, or an inactive row that kept its
      // original reason (admin-cleared opt_out etc.) — stays untouched,
      // preserving the never-clobber contract above.
      .merge({
        reason: 'non_mobile',
        source: source || 'twilio_status_callback',
        active: true,
        cleared_at: null,
      })
      // Supersedable rows (codex r7 P1): the pure clearance TOMBSTONE
      // (reason='cleared') AND a previously-suppressed non_mobile row a
      // START cleared — clearSuppression keeps the original reason, so
      // without the second arm a known landline that once STARTed could
      // never be re-suppressed by a genuinely newer bounce (every later
      // send burns forever). A RECIPIENT-cleared opt_out is supersedable
      // too (hook #3495 r17): after opt_out → explicit START, a genuinely
      // NEWER 30006 is fresh carrier evidence the line cannot take SMS,
      // and without this arm every later send burns forever — the
      // recipient clear is identified by its cleared_by:twilio_* source
      // (webhook START / late-callback undo / sync undo are the only
      // writers of it). ADMIN-cleared opt_out (any other source) and
      // wrong_number/manual_dnc stay untouchable.
      .where('messaging_suppression.active', false)
      .where(function supersedableReason() {
        this.whereIn('messaging_suppression.reason', ['cleared', 'non_mobile'])
          .orWhere(function recipientClearedOptOut() {
            this.where('messaging_suppression.reason', 'opt_out')
              .whereRaw("messaging_suppression.source LIKE 'cleared_by:twilio\\_%' ESCAPE '\\'");
          });
      });
    // A tombstone is only superseded when its clearance PREDATES the send
    // that bounced (codex #3495): a START received after that send proves
    // the number takes SMS — a delayed 30006 for an older message is stale
    // evidence and must not resurrect suppression. Callers that cannot
    // date the send never supersede (whereRaw false ⇒ insert-if-absent).
    if (supersedeClearedBefore) q.where('messaging_suppression.cleared_at', '<', supersedeClearedBefore);
    else q.whereRaw('false');
    // RETURNING makes recorded trustworthy on Postgres (codex r6 P2): without
    // it the resolved value doesn't reliably distinguish an applied
    // insert/merge from a conflict the WHERE guards rejected — and callers
    // now gate the customers.line_type cache write on this flag, so a false
    // negative would starve the cache while the store suppresses.
    const inserted = await q.returning('phone');
    // Non-empty = the insert landed or the guarded merge ran; [] = the
    // conflict was rejected by the tombstone guards (stale/standing row).
    const recorded = Array.isArray(inserted) ? inserted.length > 0 : !!inserted;
    return { ok: true, recorded };
  } catch (err) {
    logger.warn(`[messaging:suppression] recordNonMobileSuppression failed: ${err.message}`);
    return { ok: false, recorded: false, error: err.message };
  }
}

/**
 * Clear a suppression record (e.g. on inbound START keyword).
 */
async function clearSuppression({ phone, source, dbh = db }) {
  if (!phone) throw new Error('clearSuppression: phone is required');
  try {
    phone = toE164(phone);
    if (!dbh.isTransaction) {
      return await dbh.transaction(trx => clearSuppression({ phone, source, dbh: trx }));
    }
    await lockSmsPhone(dbh, phone);
    // UPSERT, not update: a clearance against a phone with NO standing row
    // must still persist an inactive tombstone (codex #3495) — otherwise a
    // late provider opt-out callback arriving after this clear finds
    // neither a clearance to defer to nor a row to overwrite, and
    // re-suppresses a recipient who explicitly opted in. Inactive rows are
    // inert to every send-path read (they filter active = true).
    await dbh('messaging_suppression')
      .insert({
        phone,
        reason: 'cleared',
        source: source ? `cleared_by:${source}` : null,
        active: false,
        created_at: dbh.fn.now(),
        cleared_at: dbh.fn.now(),
      })
      .onConflict('phone')
      .merge({
        active: false,
        cleared_at: dbh.fn.now(),
        source: source ? `cleared_by:${source}` : null,
      });
    // Also drop the cached line-types so a START/admin clear fully
    // un-blocks the number — phone_line_types (the gated proactive guard)
    // and the LEGACY customers.line_type primary-phone cache (hook #3495
    // P1: the appointment reader treats it as authoritative after the
    // phone_line_types miss, so without this an explicit START
    // un-suppresses the number but appointment SMS stays blocked forever).
    // The inbound text itself proves the number can SMS; clearing makes
    // the next send re-evaluate fresh via Lookup. UNIQUE primary-phone
    // ownership only for the legacy cache (same rule as the prefs flip):
    // a shared number must not clear a sibling's verdict. Best-effort on
    // the GLOBAL connection: errors are swallowed, and inside a caller's
    // transaction a swallowed failure would still ABORT it, silently
    // rolling back the clearance above (codex #3495).
    // Cleanup runs in its OWN short transaction that reacquires the
    // per-phone lock and re-verifies the clearance still owns the row
    // (hook #3495 r16): by post-commit time the caller's lock is released,
    // so a NEWER 30006/line-type verdict can have recorded and cached in
    // between — an unguarded delete would wipe that newer cache. Under the
    // lock, a standing ACTIVE row means someone newer owns the phone:
    // leave their caches alone. The brief window where a post-START send
    // reads the not-yet-cleared cache is self-healing (the next send
    // re-evaluates fresh) — correctness only needs the ownership check.
    const runCacheCleanup = async () => {
      try {
        await db.transaction(async (ctrx) => {
          await ctrx.raw("SELECT pg_advisory_xact_lock(hashtext('twilio_21610'), hashtext(?::text))", [phone]);
          const standing = await ctrx('messaging_suppression').where({ phone }).first('active');
          if (standing && standing.active === true) return; // newer verdict owns the phone
          try {
            // SAVEPOINT (nested trx), not a bare try/catch: the table may
            // not exist yet, and a swallowed error would leave this trx
            // ABORTED — the legacy clear below must still run (try/catch
            // in a trx ≠ fail-open; rolling back to the savepoint keeps
            // the outer transaction healthy).
            await ctrx.transaction(async (sp) => {
              await sp('phone_line_types').where({ phone }).del();
            });
          } catch (cacheErr) {
            if (!/relation .* does not exist|phone_line_types/i.test(cacheErr.message)) {
              logger.warn(`[messaging:suppression] line-type cache clear failed: ${cacheErr.message}`);
            }
          }
          const digits = String(phone).replace(/\D/g, '').slice(-10);
          if (digits.length === 10) {
            const holders = await ctrx('customers')
              .whereRaw("regexp_replace(COALESCE(phone, ''), '[^0-9]', '', 'g') LIKE ?", [`%${digits}`])
              .whereNull('deleted_at')
              .whereNotNull('line_type')
              .select('id');
            if (holders.length === 1) {
              await ctrx('customers').where({ id: holders[0].id }).update({ line_type: null });
            }
          }
        });
      } catch (cleanupErr) {
        logger.warn(`[messaging:suppression] cache cleanup skipped: ${cleanupErr.message}`);
      }
    };
    if (dbh.isTransaction && dbh.executionPromise) {
      // POST-COMMIT when called inside a transaction (hook #3495 r16):
      // awaiting the global connection while the trx holds its own can
      // deadlock the pool under a START/21610 burst (every trx waits for
      // one more connection), and the writes would escape rollback — a
      // rolled-back clear must not have already wiped the caches. Fires
      // only after the trx commits; a rollback skips it. Same pattern as
      // the repo's other executionPromise post-commit hooks.
      dbh.executionPromise.then(runCacheCleanup).catch(() => {});
    } else {
      await runCacheCleanup();
    }
    return { ok: true };
  } catch (err) {
    logger.warn(`[messaging:suppression] clearSuppression failed: ${err.message}`);
    return { ok: false, error: err.message };
  }
}

module.exports = {
  checkSuppression,
  loadSuppressionState,
  recordSuppression,
  recordNonMobileSuppression,
  clearSuppression,
  requiresVerifiedSuppression,
  suppressionBlocksPaymentEmail,
};
