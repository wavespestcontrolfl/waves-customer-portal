/**
 * createLeadFromExtraction — shared lead writer for AI-captured inbound calls.
 *
 * Used by the bilingual voice-agent webhook (routes/webhooks-voice-agent.js).
 * It mirrors the lead insert / empty-only enrich / ai-triage activity shape of
 * the voicemail pipeline in call-recording-processor.js (processRecording), so
 * an agent-captured lead is indistinguishable from a transcribed-voicemail lead
 * in the Leads UI. Only columns that the voicemail path already writes are
 * touched here (plus preferred_language, added by migration
 * 20260626000000) — no schema guessing.
 *
 * Self-contained on purpose: the voicemail path's customer-creation and lead
 * logic is left byte-for-byte untouched (the #1 requirement is not to
 * destabilize the live call path), so this module re-implements only the small
 * phone-match lookup it needs rather than importing internals. It links an
 * existing customer when one unambiguously matches but never creates a
 * customer — the lead is the capture artifact; conversion stays a human step.
 *
 * CONTACT PREFERENCE / CONSENT (Phase E): a caller who says "stop texting me",
 * "call my husband, not me", or "email only" mid-call has stated something that
 * must not evaporate. Those three fields ride `extracted_data` (and the
 * ai_triage activity metadata) so a human sees them on the lead:
 *   - contact_preference        — the caller's own words, verbatim
 *   - preferred_contact_method  — 'phone' | 'sms' | 'email' | 'unspecified'
 *   - do_not_contact_request    — boolean
 * The key names and the enum deliberately MIRROR the call-extraction schemas'
 * existing shape (caller.preferred_contact_method, consent.do_not_contact_request
 * in server/schemas/call-extraction.{model-output,persisted}.schema.json) so the
 * two capture surfaces speak the same vocabulary. This module does NOT extend
 * those JSON schemas: they describe the RECORDED-CALL extraction contract, no
 * relay field flows through them, and any key added there bumps
 * validate-extraction.SCHEMA_VERSION + the prompt contract hash and re-cohorts
 * the promotion-readiness gate.
 *
 * CAPTURED, NEVER ACTED ON. Nothing here (or anywhere in the voice agent)
 * writes an opt-out, a messaging preference, or a suppression from a stated
 * preference — a human actions it. The only customer-row write in this module
 * remains the empty-only preferred_language hint.
 *
 * Core lead writes PROPAGATE on failure (the caller — the agent webhook —
 * returns 5xx so ElevenLabs retries). Unlike the voicemail path there is no
 * persisted recording/transcript to replay, so a swallowed DB error would
 * silently lose the only copy of the lead. Secondary writes (customer language
 * hint, activity log) stay best-effort.
 */
const db = require('../models/db');
const logger = require('./logger');
const { mergeLeadExtractedData, shouldRefreshLeadSummary } = require('../utils/lead-extracted-data-merge');
const { properCase } = require('../utils/name-case');
const { composeServiceInterest } = require('../utils/lead-service-interest');
const { heardAboutFillIfEmpty, heardAboutFromCallReferral } = require('./heard-about');
const { leadContactCompleteness, leadQualification } = require('../utils/lead-contact-completeness');

const isEmpty = (v) => v === null || v === undefined || v === '';

/** jsonb column → plain object ({} for null / string-encoded / array / garbage). */
function parseJsonObject(value) {
  try {
    const parsed = typeof value === 'string' ? JSON.parse(value) : value;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

// Mirrors caller.preferred_contact_method in the call-extraction schemas.
const CONTACT_METHODS = new Set(['phone', 'sms', 'email', 'unspecified']);

/**
 * The stated contact preference / consent instruction, normalized for storage.
 * Returns null when the caller said nothing about it, so a later payload with
 * no preference can never blank one already recorded.
 */
function contactPreferenceFields(extracted = {}) {
  // ⭐ THE PAN SCRUB RUNS AT THE SOURCE, before the verbatim note fans out to
  // every durable copy (lead JSON, activity metadata, the admin notification,
  // the call-log recovery marker, recordSuppression's capturedBody). A caller
  // who volunteers a card number mid-instruction must not leave it in any of
  // them. Fail CLOSED: if the scrub cannot run, the note is dropped — the
  // structured method/DNC flags still carry the instruction.
  let rawNote = extracted.contact_preference == null ? '' : String(extracted.contact_preference);
  if (rawNote) {
    try {
      const { scrubPans } = require('../utils/pan-scrub');
      rawNote = scrubPans(rawNote);
    } catch {
      rawNote = '';
    }
  }
  const note = rawNote.trim().slice(0, 300);
  const method = String(extracted.preferred_contact_method || '').trim().toLowerCase();
  const dnc = extracted.do_not_contact_request === true;
  if (!note && !CONTACT_METHODS.has(method) && !dnc) return null;
  return {
    contact_preference: note || null,
    preferred_contact_method: CONTACT_METHODS.has(method) ? method : null,
    do_not_contact_request: dnc,
  };
}

/**
 * A stated contact instruction from a caller who is an EXISTING lifecycle
 * customer — the one case with no lead row to record it on.
 *
 * Nothing here writes consent, suppression or messaging-preference state (the
 * voice agent never does — that stays a human decision). This only makes sure
 * the instruction REACHES a human: the same internal admin notification feed
 * the re-service lane files to, on the customer's own deep link. Internal-only
 * and fail-open by contract — the caller is on the line and a notification
 * hiccup can never surface to them.
 */
async function surfaceContactInstructionForCustomer(customer, extracted = {}, opts = {}) {
  const instruction = contactPreferenceFields(extracted);
  if (!customer || !customer.id || !instruction) return false;
  const dnc = instruction.do_not_contact_request === true;
  // ⭐ THE OBLIGATION IS ESTABLISHED BEFORE THE DELIVERY ATTEMPT — the
  // hot-alert doctrine. This feed row is the ONLY structured artifact for a
  // lifecycle customer's stated instruction; stamping the recovery marker
  // only AFTER a failed notifyAdmin left a gap where a stall or process exit
  // mid-attempt lost the instruction with neither a notification nor a marker
  // for the hourly sweep to find. The marker lands first (fail-soft) and is
  // cleared only on a PROVEN outcome: persisted, or the internal-test
  // suppression gate's deliberate zero-artifact decision. The sweep's own
  // retries never re-stamp (the marker is already there).
  let stamped = false;
  if (!opts.sweepRetry && opts.callSid) {
    try {
      // ⭐ ZERO ROWS IS NOT A STAMP. An update whose CallSid matches no
      // call_log row writes nothing — treating it as durable meant a failed
      // delivery below left NO recovery marker for the hourly sweep, and the
      // stated instruction (possibly a do-not-contact) was silently lost.
      const updated = await db('call_log')
        .where({ twilio_call_sid: opts.callSid })
        .update({
          metadata: db.raw(
            "COALESCE(metadata, '{}'::jsonb) || ?::jsonb",
            [JSON.stringify({
              relay_contact_instruction_needed: 'true',
              relay_contact_instruction: {
                customerId: customer.id,
                smsSuppressionApplied: opts.smsSuppressionApplied === true,
                ...instruction,
              },
            })],
          ),
        });
      stamped = Number(updated) > 0;
      if (!stamped) {
        logger.error(`[voice-agent-lead] contact-instruction obligation pre-stamp matched NO call_log row callSid=${opts.callSid} — no sweep recovery exists for this instruction`);
      }
    } catch (stampErr) {
      logger.error(`[voice-agent-lead] contact-instruction obligation pre-stamp failed callSid=${opts.callSid}: ${stampErr.message}`);
    }
  }
  const result = await fileContactInstructionNotification(customer, instruction, opts, dnc);
  // ⭐ NO MARKER + NO DELIVERY = the instruction has NO durable artifact.
  // Say so at error level — this is the one path with nothing left to retry.
  if (!stamped && !opts.sweepRetry && !result.persisted && !result.suppressed) {
    logger.error(`[voice-agent-lead] contact instruction for customer ${customer.id} has NO durable artifact (unstamped + undelivered) callSid=${opts.callSid || 'n/a'}`);
  }
  const surfaced = result.persisted;
  if (stamped && (surfaced || result.suppressed)) {
    await db('call_log')
      .where({ twilio_call_sid: opts.callSid })
      .update({
        metadata: db.raw("metadata - 'relay_contact_instruction_needed' - 'relay_contact_instruction' - 'relay_contact_instruction_attempts'"),
      })
      .catch((e) => logger.warn(`[voice-agent-lead] contact-instruction marker clear failed callSid=${opts.callSid}: ${e.message}`));
  }
  return surfaced;
}

async function fileContactInstructionNotification(customer, instruction, opts, dnc) {
  try {
    // ⭐ THE FEED ROW IS THE DELIVERY EVIDENCE — probe before re-notifying
    // (the reservice lane's rule). A notification that persisted while the
    // marker clear failed (or the process died between them) left the
    // obligation standing; without this probe every hourly sweep re-inserted
    // the same admin card. A probe failure proceeds to notify — a duplicate
    // card beats a lost do-not-contact.
    // The dedupe key is the NORMALIZED INSTRUCTION, not the call alone: a
    // second capture_lead on the same call can carry an UPDATED preference or
    // a new DNC, and matching by CallSid+title would clear the fresh
    // obligation against the stale row. Old rows without the key simply never
    // match (one duplicate card beats a lost instruction).
    const instructionKey = require('crypto').createHash('sha256')
      .update(JSON.stringify({
        customerId: customer.id,
        contact_preference: instruction.contact_preference || null,
        preferred_contact_method: instruction.preferred_contact_method || null,
        do_not_contact_request: instruction.do_not_contact_request === true,
        // The notification BODY states whether the SMS opt-out already landed
        // — a "suppression failed" card is not delivery evidence for a later
        // capture where it succeeded (staff would keep the wrong compliance
        // state).
        smsSuppressionApplied: opts.smsSuppressionApplied === true,
      }))
      .digest('hex').slice(0, 16);
    if (opts.callSid) {
      // ⭐ SERIALIZED, NOT JUST PROBED. A pre-insert SELECT alone is not
      // cross-pod idempotency: the live delivery and the hourly sweep (or two
      // scheduler pods) can both read "no row" and both notify. The advisory
      // xact lock — keyed by (callSid, instructionKey) — makes probe→notify a
      // critical section; the lock releases at commit, after the winner's
      // notification exists for the loser's probe to find. A lock/transaction
      // failure falls through to the unserialized path: a duplicate card
      // beats a lost do-not-contact.
      let serialized = null;
      if (typeof db.transaction === 'function') {
        try {
          serialized = await db.transaction(async (trx) => {
            await trx.raw(
              'SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))',
              ['voice-contact-instruction', `${String(opts.callSid)}:${instructionKey}`],
            );
            const existing = await trx('notifications')
              .whereRaw("metadata->>'callSid' = ?", [String(opts.callSid)])
              .whereRaw("metadata->>'source' = ?", ['voice_agent'])
              .whereRaw("metadata->>'instructionKey' = ?", [instructionKey])
              .first('id');
            if (existing) return { deduped: true, id: existing.id };
            const NotificationServiceLocked = require('./notification-service');
            // The insert rides the SAME locked transaction (connection: trx) —
            // a second pool connection per lock-holder could otherwise occupy
            // the pool with waiting transactions and stall every compliance
            // notification.
            const lockedNotif = await notifyContactInstruction(NotificationServiceLocked, customer, instruction, opts, dnc, instructionKey, trx);
            return { deduped: false, notif: lockedNotif };
          });
        } catch (err) {
          logger.warn(`[voice-agent-lead] contact-instruction serialization failed (${err.message}) — proceeding unserialized`);
          serialized = null;
        }
      }
      if (serialized && serialized.deduped) {
        logger.info(`[voice-agent-lead] contact instruction for customer ${customer.id} already persisted (notification ${serialized.id}) — not re-notifying`);
        return { persisted: true, suppressed: false };
      }
      if (serialized && !serialized.deduped) {
        return finishContactInstructionResult(serialized.notif, customer, dnc);
      }
    }
    // Unserialized fallback (no callSid, or the lock/transaction failed):
    // still probe best-effort — non-atomic, but a repaired marker beats an
    // hourly duplicate, and a probe failure proceeds to notify.
    if (opts.callSid) {
      const existing = await db('notifications')
        .whereRaw("metadata->>'callSid' = ?", [String(opts.callSid)])
        .whereRaw("metadata->>'source' = ?", ['voice_agent'])
        .whereRaw("metadata->>'instructionKey' = ?", [instructionKey])
        .first('id')
        .catch(() => null);
      if (existing) {
        logger.info(`[voice-agent-lead] contact instruction for customer ${customer.id} already persisted (notification ${existing.id}) — not re-notifying`);
        return { persisted: true, suppressed: false };
      }
    }
    const NotificationService = require('./notification-service');
    const notif = await notifyContactInstruction(NotificationService, customer, instruction, opts, dnc, instructionKey);
    return finishContactInstructionResult(notif, customer, dnc);
  } catch (err) {
    logger.error(`[voice-agent-lead] contact instruction surfacing FAILED for customer ${customer.id}: ${err.message}`);
    return { persisted: false, suppressed: false };
  }
}

// The single notifyAdmin composition — shared by the serialized (advisory-
// locked) path and the unserialized fallback, so the card is identical
// whichever rail delivered it.
function notifyContactInstruction(NotificationService, customer, instruction, opts, dnc, instructionKey, connection = null) {
  return NotificationService.notifyAdmin(
    'service',
    `${dnc ? '🚫 DO-NOT-CONTACT request' : '📞 Contact preference'} stated on a phone call`,
    [
      // ⭐ THE ALERT TELLS THE TRUTH ABOUT WHAT ALREADY HAPPENED. The voice
      // agent applies an explicit, verified SMS opt-out itself (the one write
      // it makes — relay-tools, via recordSuppression); telling staff
      // "nothing was changed" over a suppression that already landed reports
      // a false compliance state in the exact place they check it. Everything
      // BEYOND that write (email, broader preferences) is still theirs.
      dnc && opts.smsSuppressionApplied
        ? 'The caller asked NOT to be contacted. Automated TEXTS to their number are ALREADY STOPPED '
          + '(the voice agent applied the SMS opt-out). Any email or broader preference still needs a human — review and action the rest.'
        : null,
      dnc && !opts.smsSuppressionApplied
        ? 'The caller asked NOT to be contacted. Nothing was changed automatically — review and action it.'
        : null,
      instruction.preferred_contact_method ? `Preferred method: ${instruction.preferred_contact_method}.` : null,
      instruction.contact_preference ? `In their words: "${instruction.contact_preference}"` : null,
    ].filter(Boolean).join('\n'),
    {
      icon: dnc ? '🚫' : '📞',
      link: `/admin/customers?customerId=${encodeURIComponent(customer.id)}`,
      // ⭐ THIS ROW IS THE ONLY ARTIFACT. A lifecycle customer gets no lead, so
      // a stated contact instruction lives nowhere but this feed row — and the
      // admin bell policy silences the whole 'service' category by default
      // when it is on, which would have made a caller's "email only" (or the
      // DNC's paper trail) vanish without a sound. `bell: true` is the
      // policy's own site-level tag for "this specific notification must
      // ring": a consent instruction is compliance, not FYI noise.
      bell: true,
      // Inside the advisory-locked path the insert uses the LOCKED
      // transaction's connection — never a second pool checkout.
      ...(connection ? { connection } : {}),
      metadata: {
        customerId: customer.id,
        source: 'voice_agent',
        callSid: opts.callSid || null,
        instructionKey, // the sweep-retry dedupe key (normalized instruction)
        ...instruction,
      },
    },
  );
}

/**
 * ESTIMATE REQUESTED on a call by an EXISTING customer (codex #3569): a
 * lifecycle customer deliberately gets no lead, so when Sandy could not give a
 * number and promised a written estimate, this feed row is the ONLY artifact
 * that can fulfil the promise. It is the SAME lane as the post-call
 * "quote promised" bell (call-recording-processor): category 'lead', title
 * "Quote promised on call — send it", metadata { callSid, quote_promised:true,
 * no_lead:true } — so quotePromisedAlreadyNotified() recognises it (no second
 * bell when the recording is processed) and the estimator engine can upgrade
 * this row in place with the draft. Same doctrine as the contact instruction
 * above: `bell: true` so the policy cannot silence it, suppressed ≠ persisted,
 * and relay-tools reads the boolean to decide whether the promise may be
 * spoken at all. Dedupe: one card per call (notifyAdmin dedupeKey).
 * @returns {Promise<{persisted:boolean, suppressed:boolean}>}
 */
const ESTIMATE_FIELD_WORDS = { first_name: 'first name', last_name: 'last name', email: 'email', address_line1: 'street address' };
// A later capture on the same call REWRITES the card: it is the obligation,
// so it must never keep an email or address the caller has since replaced.
// `opts.stillMissing` — a later capture changed the details and left the
// request undeliverable: revise the standing card only (never file a "send
// it" card for a request that was never complete).
async function surfaceEstimateRequestForCustomer(customerId, extracted = {}, opts = {}) {
  if (!customerId) return { persisted: false, suppressed: false };
  try {
    const NotificationService = require('./notification-service');
    const fromAccount = Array.isArray(opts.accountDetailsConfirmed) ? opts.accountDetailsConfirmed : [];
    const dedupeKey = opts.callSid ? `relay-estimate-request:${opts.callSid}` : null;
    const stillMissing = Array.isArray(opts.stillMissing) ? opts.stillMissing.filter(Boolean) : [];
    // ⭐ FENCED LIKE EVERY OTHER RELAY WRITE. Because the card is rewritten in
    // place, a stalled capture from a superseded socket must not land over
    // the replacement session's corrected email or address: ownership is
    // re-proven under the call row's lock in the SAME transaction as the
    // write (claimOwnedElsewhere).
    if (opts.callSid && opts.sessionKey && !opts.trx) {
      let superseded = false;
      const fenced = await db.transaction(async (trx) => {
        if (await require('./voice-agent/relay-context').claimOwnedElsewhere(trx, opts.callSid, opts.sessionKey)) {
          superseded = true;
          return null;
        }
        return surfaceEstimateRequestForCustomer(customerId, extracted, { ...opts, trx, throwOnError: true });
      });
      if (superseded) {
        logger.warn(`[voice-agent-lead] estimate request for customer ${customerId} NOT written: another session owns the call`);
        return { persisted: false, suppressed: false, superseded: true };
      }
      return fenced;
    }
    if (stillMissing.length) {
      const standing = dedupeKey
        ? await (opts.trx || db)('notifications').where({ recipient_type: 'admin' }).whereRaw("metadata->>'dedupeKey' = ?", [dedupeKey]).first('id')
        : null;
      if (!standing) return { persisted: false, suppressed: false };
    }
    const location = [extracted.address_line1, extracted.city, extracted.zip].filter(Boolean).join(', ');
    const who = [extracted.first_name, extracted.last_name].filter(Boolean).map((v) => properCase(String(v).trim())).join(' ') || 'an existing customer';
    const service = extracted.requested_service || extracted.matched_service || null;
    const notif = await NotificationService.notifyAdmin(
      'lead',
      'Quote promised on call — send it',
      [
        `${who}: the voice agent could not give a number and promised a written estimate (${service || 'service discussed on the call'}).`,
        opts.spokenExpectation === 'about_15_minutes'
          ? '⚠ The caller was told it usually goes out in about 15 minutes — send it NOW.'
          : (opts.spokenExpectation === 'when_office_opens'
            ? 'The caller was told it goes out when the office opens — send it first thing.'
            : 'The caller was told it will be sent as soon as possible.'),
        'Existing customer — no lead is tracking this promise; this card is the obligation.',
        // The details collected ON THIS CALL are the fulfilment details (hook
        // P1): the account's email/address may be stale or a different
        // property. Nothing here mutates the customer — staff decide.
        stillMissing.length
          ? `⚠ The caller then changed the details and the call did not collect everything (still missing: ${stillMissing.map((k) => ESTIMATE_FIELD_WORDS[k] || k).join(', ')}). Confirm with them before sending.`
          : null,
        // A detail the caller did not say but CONFIRMED ("send it to the ones
        // on my account") is labelled as that, never as given on the call.
        extracted.email
          ? (fromAccount.includes('email') ? `Email on the account (the caller confirmed it on the call): ${extracted.email}` : `Email given on the call: ${extracted.email}`)
          : null,
        extracted.address_line1
          ? `${fromAccount.includes('address') ? 'Service address on the account (the caller confirmed it on the call)' : 'Service address given on the call'}: ${location}`
          : (stillMissing.length && location ? `Location given on the call: ${location}` : null),
        opts.phone ? `Callback number: ${opts.phone}` : null,
        extracted.call_summary ? `Call summary: ${String(extracted.call_summary).slice(0, 400)}` : null,
      ].filter(Boolean).join('\n'),
      {
        icon: '📝',
        link: `/admin/customers?customerId=${encodeURIComponent(customerId)}`,
        bell: true,
        // notifyAdmin's own dedupe (advisory lock + metadata dedupeKey):
        // one card per call, replays return the existing row.
        ...(dedupeKey ? { dedupeKey } : {}),
        ...(opts.trx && dedupeKey ? { trx: opts.trx } : {}),
        // A later capture on the same call rewrites the card in place. It
        // rings again only when what the office must act on changed (where
        // the estimate goes, what it is for, the number to call) — a ringing
        // refresh also reopens a card already marked done. A longer summary
        // stays quiet, and the same details again are not new work.
        refreshOnDedupe: true,
        ringOnRefresh: (existing, existingMeta) => Object.entries({
            email: extracted.email || null, address_line1: extracted.address_line1 || null, city: extracted.city || null,
            zip: extracted.zip || null, requested_service: service, phone: opts.phone || null,
          }).some(([k, v]) => ((existingMeta || {})[k] ?? null) !== v)
          || JSON.stringify((existingMeta || {}).still_missing || []) !== JSON.stringify(stillMissing),
        metadata: { area: 'Estimates', severity: 'needs-you', who: 'person',
          // Canonical promised-quote markers (call-recording-processor reads
          // callSid + quote_promised; no_lead = the no-lead lane).
          customerId,
          callSid: opts.callSid || null,
          quote_promised: true,
          no_lead: true,
          property_count: 1,
          source: 'voice_agent',
          kind: 'estimate_request',
          spoken_expectation: opts.spokenExpectation || 'as_soon_as_possible',
          urgent: opts.spokenExpectation === 'about_15_minutes',
          requested_service: service,
          // fulfilment details as captured (never applied to the customer here)
          first_name: extracted.first_name || null,
          last_name: extracted.last_name || null,
          email: extracted.email || null,
          address_line1: extracted.address_line1 || null,
          city: extracted.city || null,
          zip: extracted.zip || null,
          phone: opts.phone || null,
          // which of the details are the account's own, confirmed by the caller
          details_from_account: fromAccount,
          still_missing: stillMissing,
        },
      },
    );
    if (!notif || notif.suppressed || !notif.id) {
      logger.error(`[voice-agent-lead] estimate request for customer ${customerId} did NOT persist to the admin feed${notif && notif.suppressed ? ` (suppressed:${notif.reason || 'internal_test'})` : ''}`);
      return { persisted: false, suppressed: !!(notif && notif.suppressed) };
    }
    logger.info(`[voice-agent-lead] estimate request surfaced for existing customer ${customerId}`);
    return { persisted: true, suppressed: false };
  } catch (err) {
    // Inside the fence's transaction a swallowed error would leave it aborted.
    if (opts.throwOnError) throw err;
    // The code only: a failed card UPDATE's message can carry its bindings
    // (the caller's name, email and street address).
    logger.error(`[voice-agent-lead] estimate request surfacing FAILED for customer ${customerId}: ${err.code || err.name || 'error'}`);
    return { persisted: false, suppressed: false };
  }
}

// ⭐ SUPPRESSED IS NOT PERSISTED. notifyAdmin's suppression sentinel is truthy
// on purpose (`{ id: null, suppressed: true }`), so a bare truthiness check
// read "no row was written" as success. With `bell: true` the policy can no
// longer silence this site, so a suppressed return means the internal-test-
// customer gate — deliberate, but still zero artifact, and this must never
// claim otherwise.
function finishContactInstructionResult(notif, customer, dnc) {
  if (!notif || notif.suppressed) {
    logger.error(`[voice-agent-lead] contact instruction for customer ${customer.id} did NOT persist to the admin feed (dnc=${dnc}${notif && notif.suppressed ? `, suppressed:${notif.reason || 'internal_test'}` : ''})`);
    return { persisted: false, suppressed: !!(notif && notif.suppressed) };
  }
  logger.info(`[voice-agent-lead] contact instruction surfaced for existing customer ${customer.id} (dnc=${dnc})`);
  return { persisted: true, suppressed: false };
}

const phoneDigits = (v) => String(v || '').replace(/\D/g, '');
const nameCase = (v) => (v && String(v).trim() ? properCase(String(v).trim()) : null);

// Mirror call-recording-processor's lead-creation guard: only these lifecycle
// stages may be (re)opened as a lead from a call. Active/won/churned customers
// are NOT reopened as fresh leads from an ordinary support call.
const LEAD_PIPELINE_STAGES = new Set([
  'new_lead', 'contacted', 'qualified', 'estimate_needed', 'estimate_draft',
  'estimate_sent', 'estimate_viewed', 'follow_up', 'negotiating',
]);
const isLeadStage = (stage) => LEAD_PIPELINE_STAGES.has(String(stage || '').toLowerCase());

const normName = (v) => String(v || '').toLowerCase().replace(/[^a-z0-9]/g, '');
// True only when BOTH a captured first name and the customer's first name are
// present AND they differ — i.e. likely a different person on a shared line, so
// we shouldn't link the call/lead to that customer.
function nameConflicts(extracted, customer) {
  const ex = normName(extracted && extracted.first_name);
  const cust = normName(customer && customer.first_name);
  if (!ex || !cust) return false;
  return ex !== cust;
}

function maskPhone(value) {
  const d = phoneDigits(value);
  return d ? `***${d.slice(-4)}` : 'unknown';
}

function lookupKey(value) {
  const d = phoneDigits(value);
  if (d.length === 11 && d.startsWith('1')) return d.slice(1);
  return d;
}

// Single unambiguous customer match by phone, mirroring the 10-digit RIGHT-match
// used in call-recording-processor + twilio-voice-webhook. Returns null when
// there is no match or more than one (never auto-links an ambiguous number).
async function findCustomerByPhone(phone) {
  const key = lookupKey(phone);
  if (!key) return null;
  const q = db('customers').whereNull('deleted_at');
  if (key.length === 10) {
    q.whereRaw("RIGHT(regexp_replace(COALESCE(phone, ''), '[^0-9]', '', 'g'), 10) = ?", [key]);
  } else {
    q.whereRaw("regexp_replace(COALESCE(phone, ''), '[^0-9]', '', 'g') = ?", [key]);
  }
  const matches = await q.orderBy('updated_at', 'desc').limit(2);
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) {
    logger.warn(`[voice-agent-lead] ${matches.length} customers share ${maskPhone(phone)}; not auto-linking`);
  }
  return null;
}

// Resolve lead_sources.twilio_phone_number across the hand-entered shapes
// (E.164 / 11-digit / 10-digit / formatted) — mirrors processRecording.
async function resolveLeadSourceId(toPhone) {
  try {
    const digits = phoneDigits(toPhone);
    const ten = digits.length >= 10 ? digits.slice(-10) : null;
    const variants = new Set([toPhone].filter(Boolean));
    if (ten) {
      variants.add(ten);
      variants.add(`1${ten}`);
      variants.add(`+1${ten}`);
      variants.add(`(${ten.slice(0, 3)}) ${ten.slice(3, 6)}-${ten.slice(6)}`);
    }
    if (variants.size === 0) return null;
    const ls = await db('lead_sources')
      .where('is_active', true)
      .whereIn('twilio_phone_number', [...variants])
      .first();
    return ls ? ls.id : null;
  } catch (e) {
    logger.warn(`[voice-agent-lead] lead_source lookup failed: ${e.message}`);
    return null;
  }
}

/**
 * The ONE writer of customers.preferred_language (codex #3561 P1): empty-only
 * so a prior preference is never clobbered, non-blocking on error. Used by the
 * lead capture above and by the inbound relay's Spanish-session stamp
 * (voice-agent/relay-conversation) — never re-implemented.
 * @returns {Promise<boolean>} true when THIS call filled the column.
 */
async function stampCustomerPreferredLanguage(customerId, language) {
  const lang = language ? String(language).toLowerCase().slice(0, 8) : null;
  if (!lang || !customerId) return false;
  try {
    const updated = await db('customers')
      .where({ id: customerId })
      .whereRaw("COALESCE(preferred_language, '') = ''")
      .update({ preferred_language: lang });
    return Number(updated) > 0;
  } catch (e) {
    logger.warn(`[voice-agent-lead] customer language hint failed (non-blocking): ${e.message}`);
    return false;
  }
}

/**
 * @param {object} extracted  agent-captured fields:
 *   { first_name, last_name, email, address_line1, city, zip,
 *     requested_service|matched_service, preferred_date_time, pain_points,
 *     call_summary, lead_quality ('hot'|'warm'|'cold'),
 *     contact_preference, preferred_contact_method, do_not_contact_request }
 * @param {object} opts { phone, toPhone, callSid, language, callDurationSeconds,
 *   channel: 'sms' for the text-thread reader (sms-lead-extraction.js), messageSid }
 * @returns {Promise<{ leadId: string|null, customerId: string|null, created: boolean }>}
 */
// A referral partner on the phone is not the lead. The number he calls FROM says it is him (the callback number may be his
// client's). Who and where stay off the lead, since the assistant cannot tell whose they are: they go in its note, and
// the call's recording fills in the client he named (call-ai-caller.js).
const WHO_AND_WHERE = ['first_name', 'last_name', 'email', 'address_line1', 'city', 'zip'];
async function createLeadForCaller(extracted = {}, opts = {}) {
  const callback = opts.phone || extracted.phone;
  const { partnerForPhone, partnerLabel, withoutNumbers } = require('./call-referral-partner');
  const partner = opts.channel === 'sms' ? null : await partnerForPhone(opts.aniPhone || callback, db);
  if (!partner) {
    // Someone else giving a partner's number to call back is reached on their own line.
    const givesPartners = opts.aniPhone && callback !== opts.aniPhone && await partnerForPhone(callback, db);
    return createLeadFromExtraction(extracted, givesPartners ? { ...opts, phone: opts.aniPhone } : opts);
  }
  const given = [...WHO_AND_WHERE.map((key) => extracted[key]), callback].filter(Boolean).join(', ');
  const said = {
    ...extracted, ...Object.fromEntries(WHO_AND_WHERE.map((key) => [key, null])), phone: null,
    call_summary: [`Call from referral partner ${partnerLabel(partner)}.`, extracted.call_summary, `Details given: ${given}.`].filter(Boolean).join(' '),
  };
  // aniPhone is there for the per-call lock; "not verified" is what keeps his number from resolving an account.
  return createLeadFromExtraction(said, { ...opts, phone: null, aniPhone: partner.phone_e164, aniVerified: false, identityCustomerId: null, partnerCall: true }).catch(withoutNumbers);
}

// A partner's call has no number to find its lead by, so a second capture on the call finds it by the call.
const leadOfPartnerCall = async (q, { partnerCall, callSid }) => (partnerCall && callSid
  ? q('leads').where('twilio_call_sid', callSid).whereNull('deleted_at').orderBy('created_at', 'desc').first() : null);

async function createLeadFromExtraction(extracted = {}, opts = {}) {
  const phone = opts.phone || extracted.phone || null;
  // The text-thread reader (sms-lead-extraction.js) writes through this same
  // function so a texted lead gets the call path's reuse and merge rules; only
  // the labels below differ. Anything else is the voice path, as before.
  const viaSms = opts.channel === 'sms';
  const captureSource = viaSms ? 'sms_agent' : 'voice_agent';
  const language = opts.language ? String(opts.language).toLowerCase().slice(0, 8) : null;
  // composeServiceInterest returns the matched service plus any requested
  // families it doesn't cover (multi-service calls), or null when nothing
  // matched — preserving the legacy matched || requested fallback order.
  const service = composeServiceInterest(extracted) || extracted.requested_service || null;

  let customerId = null;
  let leadId = null;
  let created = false;
  // Text reader only: the number turned out to belong to someone between the
  // reader's check and this write ('customer' or 'lead'). Nothing is written.
  let notOwned = null;

  // ⭐ IDENTITY CAN BE HANDED IN, AND WHEN IT IS, IT WINS. The voice relay knows
  // WHO is on the call from the ANI cross-check against the signature-verified
  // /voice row — and it may pass a DIFFERENT `phone` here, because the caller
  // gave an alternate callback number (the capture_lead schema asks for one
  // explicitly, e.g. calling from a blocked line). Resolving identity from that
  // alternate number instead would surface this call — and any contact
  // instruction on it — against whoever else owns that number, or mint a fresh
  // lead for a customer we already recognised. `identityCustomerId` keeps the
  // two apart: the matched account is the identity, the phone is only where to
  // call back.
  // ⭐ AND WHEN NO IDENTITY WAS HANDED IN, THE CALLBACK NUMBER STILL ISN'T ONE.
  // On a relay call (opts.aniPhone present) with no identityCustomerId — an
  // unverified or redacted-tier caller — the model-controlled callback_phone
  // must never resolve an ACCOUNT: any declared number would attach this
  // call's contact instruction, language hint, and lifecycle notification to
  // whoever owns it. Identity may come only from the caller's own ANI; the
  // callback number stays what it is — where to call back. Non-relay callers
  // (no aniPhone) keep the legacy phone lookup unchanged.
  // ⭐ AND AN UNVERIFIED ANI RESOLVES NOTHING AT ALL. The setup frame's `from`
  // is only an identity when it survived the call_log cross-check against the
  // signature-verified /voice row (opts.aniVerified). A session whose frame
  // failed that check — or whose verification never settled — is a CLAIMED
  // number, and resolving it would attach this call's lead writes, language
  // hint, and lifecycle contact notification to whichever account the claim
  // named. Unverified relay sessions create only UNLINKED leads.
  let identityPhone = phone;
  if (!opts.identityCustomerId && opts.aniPhone) {
    if (opts.aniVerified !== true) {
      identityPhone = null;
      logger.info(`[voice-agent-lead] unverified relay session ${maskPhone(opts.aniPhone)} — creating an unlinked lead, no identity resolution`);
    } else {
      const ownAni = phoneDigits(opts.aniPhone).slice(-10);
      const lookupNumber = phoneDigits(phone).slice(-10);
      identityPhone = ownAni && ownAni === lookupNumber ? phone : opts.aniPhone;
    }
  }
  // The text reader only writes for a number nobody owns (sms-lead-extraction.js
  // knownState). Re-checked here, on every identity phone column and before the
  // voice path's single-match and name rules, because a customer may have
  // taken the number while the model was reading.
  if (viaSms && phone) {
    const { knownCallerPhoneExists } = require('../utils/known-caller-phone');
    if (await knownCallerPhoneExists(db, phone)) return { leadId: null, customerId: null, created: false, notOwned: 'customer' };
  }
  // The text reader's strict check above already proved no customer holds the
  // number; the voice lookup's last-10-digit match could still pick an
  // international customer with the same trailing digits.
  let customer = viaSms ? null : (opts.identityCustomerId
    ? await db('customers').where({ id: opts.identityCustomerId }).whereNull('deleted_at').first()
    : (identityPhone ? await findCustomerByPhone(identityPhone) : null));
  // Name-aware guard: on a shared line the phone-only match can resolve the
  // wrong household member. If the agent captured a name that conflicts with the
  // matched customer's, don't link (treat as a new, unlinked caller) rather than
  // attach the call + language hint to the wrong customer.
  // The name guard is for a PHONE match on a shared line; a caller the ANI
  // already authenticated is not a guess to second-guess.
  if (customer && !opts.identityCustomerId && nameConflicts(extracted, customer)) {
    logger.info(`[voice-agent-lead] Captured name conflicts with customer on ${maskPhone(phone)}; not linking`);
    customer = null;
  }
  customerId = customer?.id || null;

  // ⭐ EARLY KEYED OWNERSHIP CHECK — before ANY write this function makes
  // (the language hint below, the lifecycle contact-instruction surfacing).
  // Non-atomic by design (the merge transaction keeps the locked check); this
  // closes the pre-merge write paths for a superseded socket. opts.sessionKey
  // is only threaded for sessions that actually CLAIMED the call.
  if (opts.sessionKey && opts.callSid) {
    const { claimOwnedElsewhere } = require('./voice-agent/relay-context');
    const supersededEarly = await claimOwnedElsewhere(db, opts.callSid, opts.sessionKey).catch(() => false);
    if (supersededEarly) {
      logger.warn(`[voice-agent-lead] capture refused before any write — session superseded callSid=${opts.callSid}`);
      return { leadId: null, customerId: null, created: false, superseded: true };
    }
  }

  // Non-routing language hint on the matched customer — applied even if the lead
  // is skipped below. Best-effort; only fills when empty so a prior preference
  // is never clobbered. (Routing never reads this column.)
  if (language && customerId) await stampCustomerPreferredLanguage(customerId, language);

  // Guard FIRST (mirror the voicemail processor): a matched lifecycle customer
  // that isn't in a lead stage gets NO lead work — even if a historical/
  // converted lead exists for this phone (so an ordinary support call can't
  // overwrite a won lead). Brand-new callers (no match) and lead-stage customers
  // proceed below.
  if (customer && !isLeadStage(customer.pipeline_stage)) {
    logger.info(`[voice-agent-lead] Skipping lead for ${maskPhone(phone)} — existing ${customer.pipeline_stage || 'lifecycle'} customer`);
    // …but a stated CONTACT INSTRUCTION is not lead work and must not leave
    // with it. The lead row is where these get recorded for a human to action
    // (nothing here ever writes consent or suppression state — see the header),
    // and a lifecycle customer has no lead: the instruction would simply
    // vanish, which for a "stop texting me" is the one outcome that matters.
    // Surface it on the SAME internal admin feed the re-service lane uses, so
    // it reaches a person instead of a dropped return value.
    await surfaceContactInstructionForCustomer(customer, extracted, opts).catch(() => {});
    return { leadId: null, customerId, created: false };
  }

  // ⭐ RELAY LEAD RESOLUTION IS SERIALIZED PER CALL. Two sessions on the same
  // CallSid (a dropped socket closing while its replacement runs the same
  // capture, or the hangup floor racing capture_lead cross-instance) can both
  // read "no lead" and both insert — the read-then-insert is not idempotent
  // on its own. Relay calls take an advisory xact lock keyed by CallSid
  // around the lookup+insert; the second holder reads after the first's
  // commit and reuses the same-call lead (twilio_call_sid reuse rule below).
  // Lock/transaction failure falls through unserialized — a duplicate lead
  // beats a lost capture.
  let existingLead = null;
  const resolveExistingLead = async (q) => {
    // The text reader fills only a lead it made (marked on its insert below).
    // Any other lead on the number, in any phone format, is someone else's (a
    // form, a call, staff, maybe made while the model was reading): merging
    // would stamp it as the reader's, and the name rule below would mint a
    // duplicate beside it. Write nothing.
    if (viaSms) {
      // US/Canada digits with or without the leading 1 (the reader only
      // handles +1 numbers); never a bare last-10 match across countries.
      const digits = phoneDigits(phone);
      const key = /^1?\d{10}$/.test(digits) ? digits.slice(-10) : '';
      const onNumber = key
        ? await q('leads').whereNull('deleted_at')
          .whereRaw("regexp_replace(COALESCE(phone, ''), '[^0-9]', '', 'g') IN (?, ?)", [key, `1${key}`])
          .orderBy('created_at', 'desc')
        : [];
      if (onNumber.some((row) => parseJsonObject(row.extracted_data).source !== captureSource)) {
        notOwned = 'lead';
        existingLead = null;
        return;
      }
      // The reader's own lead, matched on digits: staff may have reformatted its phone.
      existingLead = onNumber[0] || null;
    } else {
      existingLead = phone
        ? await q('leads').where('phone', phone).whereNull('deleted_at').orderBy('created_at', 'desc').first()
        : await leadOfPartnerCall(q, opts);
    }
  // ⭐ AN UNVERIFIED SESSION REUSES NOTHING. Nulling identity resolution above
  // is not enough: leads resolve BY PHONE, so an unverified relay caller
  // claiming a victim's number would still land on — and overwrite the rolling
  // fields (transcript_summary, extracted_data) of — the lead already linked
  // to that customer. A session whose ANI is unproven gets a FRESH, UNLINKED
  // lead every time; a duplicate row for a legitimate caller whose
  // verification blipped is the cheap side of that trade.
  // (A handed-in identityCustomerId only exists on a verified full-tier match
  // — those sessions keep the nuanced reuse rules below. And a lead THIS CALL
  // created is this call's own record — leads.twilio_call_sid is INSERT-only,
  // so a matching sid can only mean this session's earlier capture_lead:
  // reusing it is idempotency, not cross-caller leakage.)
  if (existingLead && opts.aniPhone && !opts.identityCustomerId && opts.aniVerified !== true
      && !(opts.callSid && existingLead.twilio_call_sid === opts.callSid)) {
    logger.info(`[voice-agent-lead] unverified relay session ${maskPhone(opts.aniPhone)} — never reusing the existing lead on ${maskPhone(phone)}`);
    existingLead = null;
  }
  // ⭐ THE IDENTITY FIX HAS TO REACH THE LEAD LOOKUP TOO. Leads resolve BY
  // PHONE, and when the caller gave an ALTERNATE callback number that number
  // can already belong to somebody else's lead — so reusing it would rewrite
  // that lead's customer_id to this authenticated caller and hand them another
  // person's record.
  //
  // ⭐ AND "UNCLAIMED" IS NOT "OURS". The first cut of this guard rejected only
  // a lead already stamped with a DIFFERENT customer_id — but a lead with NO
  // customer_id on an alternate number is somebody's too: it is the record of
  // whoever owns that number calling in as a prospect (a spouse's own inquiry,
  // say), and reusing it would assign it to the authenticated caller and
  // overwrite its rolling fields. So on an authenticated call, a lead found by
  // a number OTHER than the caller's own ANI is reused only when it is already
  // linked to this customer; an unclaimed lead by the caller's OWN ANI is
  // their pre-customer history and stays reusable (idempotency by phone).
  if (existingLead && opts.identityCustomerId && existingLead.customer_id !== customerId) {
    const ownAni = phoneDigits(opts.aniPhone).slice(-10);
    const lookupNumber = phoneDigits(phone).slice(-10);
    const phoneIsOwnAni = !!ownAni && ownAni === lookupNumber;
    if (existingLead.customer_id || !phoneIsOwnAni) {
      logger.info(
        `[voice-agent-lead] lead on ${maskPhone(phone)} is ${existingLead.customer_id ? 'another customer\'s' : 'an unclaimed lead on an alternate number'} — `
        + 'not reusing it for the authenticated caller'
      );
      existingLead = null;
    }
  }

  // Don't reuse a lead that belongs to a different person on a shared line: if
  // the captured name conflicts with the existing lead's name and it isn't our
  // resolved customer's lead, create a separate unlinked lead instead of
  // overwriting their rolling fields (transcript_summary, extracted_data, …).
  if (existingLead && nameConflicts(extracted, existingLead)
      && !(customerId && existingLead.customer_id === customerId)) {
    logger.info(`[voice-agent-lead] Existing lead name conflicts on ${maskPhone(phone)}; creating a separate lead`);
    existingLead = null;
  }
    if (existingLead) {
      leadId = existingLead.id;
    } else {
      const leadSourceId = await resolveLeadSourceId(opts.toPhone);
      const insert = {
        lead_source_id: leadSourceId,
        customer_id: customerId,
        phone,
        first_name: nameCase(extracted.first_name),
        last_name: nameCase(extracted.last_name) || '',
        email: extracted.email || null,
        lead_type: viaSms ? 'inbound_sms' : 'inbound_call',
        first_contact_at: new Date(),
        first_contact_channel: viaSms ? 'sms' : 'call',
        status: 'new',
      };
      if (opts.callSid) insert.twilio_call_sid = opts.callSid;
      if (viaSms && opts.messageSid) insert.twilio_message_sid = opts.messageSid;
      // The reader's ownership mark rides the INSERT itself, so a process exit
      // before the merge below still leaves a lead the next read recognises
      // as its own and fills (sms-lead-extraction.js knownState).
      if (viaSms) insert.extracted_data = JSON.stringify({ source: captureSource });
      if (opts.callDurationSeconds != null) insert.call_duration_seconds = opts.callDurationSeconds;
      const [newLead] = await q('leads').insert(insert).returning('*');
      leadId = newLead.id;
      created = true;
      // Log IDs/masked phone only — `service` is caller-provided free text and
      // can contain names/addresses; it belongs in the row, not plain logs.
      logger.info(`[voice-agent-lead] Created lead ${leadId} for ${maskPhone(phone)}`);
    }
  };
  const serializeCapture = opts.callSid && opts.aniPhone && typeof db.transaction === 'function';
  let writtenFloorSummary = null;

  // ⭐ THE LOCK COVERS THE MUTABLE LEAD STATE, NOT JUST THE INSERT. Releasing
  // it after the lookup/insert left the current-read → merge → update →
  // activity section racing: two same-call sessions could both read stale
  // extracted_data and overwrite each other's summary or contact-preference
  // fields. The merge runs inside the same locked transaction, on the same
  // connection.
  const mergeAndStamp = async (q) => {
    if (!leadId) return;
    const current = q.isTransaction
      ? await q('leads').where({ id: leadId }).forUpdate().first()
      : existingLead || (await q('leads').where({ id: leadId }).first());
    const leadUpdates = heardAboutFillIfEmpty(q, { heardAbout: heardAboutFromCallReferral(extracted.referral_source) });
    if (extracted.first_name && isEmpty(current?.first_name)) leadUpdates.first_name = nameCase(extracted.first_name);
    if (extracted.last_name && isEmpty(current?.last_name)) leadUpdates.last_name = nameCase(extracted.last_name);
    if (extracted.email && isEmpty(current?.email)) leadUpdates.email = extracted.email;
    if (extracted.address_line1 && isEmpty(current?.address)) leadUpdates.address = extracted.address_line1;
    if (extracted.city && isEmpty(current?.city)) leadUpdates.city = extracted.city;
    if (extracted.zip && isEmpty(current?.zip)) leadUpdates.zip = extracted.zip;
    if (service && isEmpty(current?.service_interest)) leadUpdates.service_interest = service;

    // Urgency: upgrade-only (mirror voicemail path) — hot promotes to urgent,
    // otherwise only fill if still empty so a cold follow-up never downgrades.
    if (extracted.lead_quality === 'hot' || extracted.quote_promised_expectation === 'about_15_minutes') leadUpdates.urgency = 'urgent';
    else if (extracted.lead_quality && isEmpty(current?.urgency)) leadUpdates.urgency = 'normal';

    // transcript_summary is decided AFTER the merge below — it depends on
    // whether this capture added anything material to the lead.
    // ⭐ extracted_data is MERGED, never replaced.
    //
    // contactPreferenceFields returning null was supposed to mean "a
    // preference-free payload cannot erase a recorded instruction" — but the
    // write below was a wholesale JSON.stringify of a freshly built object, so
    // the spread-or-not was irrelevant: the SECOND capture_lead on the same
    // call (or a call NEXT WEEK, since the lead is resolved by phone) rebuilt
    // extracted_data from scratch and dropped every consent key that was not in
    // that payload. A caller who said "stop texting me" and then answered one
    // more question lost the instruction.
    const priorExtracted = parseJsonObject(current?.extracted_data);
    // The fill-forward / sticky-on policy this path pioneered now lives in one
    // shared util so the recorded-call writer cannot drift from it again
    // (server/utils/lead-extracted-data-merge.js). quote_requested and
    // quote_promised are STICKY-ON there (codex #3569, in the shape the Leads
    // UI renders); pain_points ACCUMULATES so a later call describing a
    // different concern adds to the problem statement instead of replacing it.
    const merged = mergeLeadExtractedData(priorExtracted, {
      pain_points: extracted.pain_points,
      preferred_date_time: extracted.preferred_date_time,
      source: captureSource,
      language: language || priorExtracted.language || null,
      ...(extracted.quote_requested === true ? { quote_requested: true } : {}),
      ...(extracted.quote_promised === true ? { quote_promised: true } : {}),
      // What the caller was TOLD about turnaround travels with the lead
      // (hook P1); a 15-minute expectation makes the lead urgent for staff.
      ...(extracted.quote_promised_expectation
        ? { quote_promised_expectation: extracted.quote_promised_expectation }
        : {}),
    });
    const contactPreference = contactPreferenceFields(extracted);
    if (contactPreference) {
      if (contactPreference.contact_preference) merged.contact_preference = contactPreference.contact_preference;
      if (contactPreference.preferred_contact_method) merged.preferred_contact_method = contactPreference.preferred_contact_method;
      // do_not_contact_request is STICKY-ON. Lifting a stated do-not-contact is
      // a human decision (the agent cannot act on one either way), so a later
      // payload may SET it and never clear it. The false is still recorded on a
      // lead that has never carried a true.
      if (contactPreference.do_not_contact_request === true) merged.do_not_contact_request = true;
      else if (merged.do_not_contact_request !== true) merged.do_not_contact_request = false;
    }
    leadUpdates.extracted_data = JSON.stringify(merged);
    // Same shared policy the recorded-call writer uses: this path ALSO reuses
    // leads by phone across calls, so without it a thin follow-up capture
    // clobbers the substantive Notes before the recording processor even runs
    // (pre-push P1). Refresh when the lead has no summary, when this capture
    // filled a contact field it was missing, or when it added a material job
    // detail.
    if (extracted.call_summary && shouldRefreshLeadSummary({
      currentSummary: current?.transcript_summary,
      newSummary: extracted.call_summary,
    })) {
      leadUpdates.transcript_summary = extracted.call_summary;
    }
    // Only touch is_qualified when the agent sent a recognized quality, so a
    // later quality-less payload can't demote a previously qualified lead —
    // and when it IS recognized, qualification is MONOTONIC: this capture may
    // earn it or the lead may retain it. A recognized 'cold' on a follow-up
    // must not undo what an earlier call qualified (the recorded-call writer
    // carried the same defect; both now share the rule). Demotion stays a
    // human act via leads.disqualification_reason.
    if (extracted.lead_quality) {
      // Retention is not a free pass: qualification also has to still have its
      // EVIDENCE. Staff can clear an invalid email or address without touching
      // is_qualified (admin-leads.js permits that update shape), and reading
      // the stored boolean alone kept such a lead qualified — and eligible for
      // the Google Ads qualified-lead upload — with the contact info that
      // earned it gone (codex #3675 P1). Same gate the recorded-call writer
      // applies, judged against the MERGED record so a follow-up that restates
      // nothing cannot un-qualify a complete lead.
      const contact = leadContactCompleteness({
        first_name: leadUpdates.first_name ?? current?.first_name,
        last_name: leadUpdates.last_name ?? current?.last_name,
        service_address: leadUpdates.address ?? current?.address,
        email: leadUpdates.email ?? current?.email,
      });
      leadUpdates.is_qualified = leadQualification({
        contactComplete: contact.complete,
        leadQuality: extracted.lead_quality,
        priorQualified: current?.is_qualified,
        disqualificationReason: current?.disqualification_reason,
      });
    } else if (current?.is_qualified === true
      && String(current?.disqualification_reason || '').trim()) {
      // A capture with no quality signal still cannot leave a lead the office
      // DISQUALIFIED reading as qualified — that keeps it in the Google Ads
      // qualified-lead upload against an explicit human decision (codex
      // #3675). Deliberately narrower than re-judging everything: contact
      // completeness is NOT re-tested here, because staff can qualify a lead
      // by hand and demoting that on a payload carrying no new evidence would
      // override the human act in the other direction.
      leadUpdates.is_qualified = false;
    }
    if (language) leadUpdates.preferred_language = language;
    // Only (re)link a customer when one was unambiguously resolved — never
    // null out an existing lead's customer_id on a no-match/ambiguous lookup.
    if (customerId) leadUpdates.customer_id = customerId;
    leadUpdates.updated_at = new Date();
    await q('leads').where({ id: leadId }).update(leadUpdates);
    if (opts.summarySource === 'capture_floor') writtenFloorSummary = leadUpdates.transcript_summary || null;

    // The activity row is stashed for a POST-COMMIT best-effort insert —
    // ⭐ a caught error INSIDE a Postgres transaction still ABORTS it
    // (try/catch is not a savepoint): swallowing the failure here turned the
    // whole lead commit into a silent rollback while the function returned a
    // leadId and the capture floor stood down forever.
    activityRow = {
      lead_id: leadId,
      activity_type: 'ai_triage',
      description: viaSms
        ? `AI text reader captured: ${service || 'general inquiry'}`
        : `AI voice agent captured: ${service || 'general inquiry'}${language === 'es' ? ' (Spanish)' : ''}, quality: ${extracted.lead_quality || 'unknown'}`,
      performed_by: viaSms ? 'AI Text Reader' : 'AI Voice Agent',
      metadata: JSON.stringify({
        call_summary: extracted.call_summary,
        pain_points: extracted.pain_points,
        language,
        source: captureSource,
        ...(contactPreference || {}),
      }),
    };
  };

  const runCapture = async (q) => {
    await resolveExistingLead(q);
    await mergeAndStamp(q);
  };
  let superseded = false;
  let activityRow = null;
  if (serializeCapture) {
    try {
      await db.transaction(async (trx) => {
        await trx.raw(
          'SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))',
          ['voice-lead-capture', String(opts.callSid)],
        );
        // ⭐ OWNERSHIP RE-PROVEN INSIDE THE WRITE TRANSACTION — a takeover
        // landing mid-capture (or a superseded socket's floor racing the
        // replacement's) aborts before any lead state is written.
        if (opts.sessionKey) {
          const { claimOwnedElsewhere } = require('./voice-agent/relay-context');
          if (await claimOwnedElsewhere(trx, opts.callSid, opts.sessionKey)) {
            superseded = true;
            return;
          }
        }
        await runCapture(trx);
        // A keyed takeover waits on this transaction's call-row lock. An
        // unverified floor may also record its summary ownership, but only
        // while the call is still unclaimed (the stamp enforces that atomically).
        if ((opts.sessionKey || writtenFloorSummary) && process.env.GATE_VOICE_RELAY_RECOVERY === 'true') {
          const { stampCallLeadLinkage } = require('./voice-agent/relay-context');
          await stampCallLeadLinkage(opts.callSid, leadId, { trx, sessionKey: opts.sessionKey, floorSummary: writtenFloorSummary });
        }
      });
      if (superseded) {
        logger.warn(`[voice-agent-lead] capture skipped — session superseded callSid=${opts.callSid}`);
        return { leadId: null, customerId, created: false, superseded: true };
      }
    } catch (err) {
      // ⭐ A KEYED SESSION FAILS CLOSED. Retrying unserialized would run the
      // lead writes with NO claim check and no per-call lock — exactly the
      // superseded-write hole the lock exists to close, opened by any
      // transient DB error. A keyed capture that cannot be serialized is a
      // FAILED capture (the model reports it; the hangup floor and the sweep
      // rails still stand). Legacy sessions (no sessionKey — nothing to prove
      // ownership against) keep the unserialized fallback.
      if (opts.sessionKey) {
        logger.error(`[voice-agent-lead] capture serialization failed on a KEYED session callSid=${opts.callSid} — failing closed, no unserialized write: ${err.code}`);
        // ⭐ EXPLICITLY A FAILURE — never the shape of an intentional no-lead
        // (a lifecycle customer's capture). Callers must NOT latch "captured",
        // must not stand the floor down, and must not tell the caller
        // anything was recorded.
        return { leadId: null, customerId, created: false, failed: true };
      }
      logger.warn(`[voice-agent-lead] capture serialization failed for callSid=${opts.callSid} (${err.code}) — proceeding unserialized`);
      leadId = undefined;
      created = false;
      existingLead = null;
      await runCapture(db);
    }
  } else {
    await runCapture(db);
  }

  // Best-effort, AFTER the lead transaction committed — an activity failure
  // must cost only the activity, never the lead.
  if (leadId && activityRow) {
    await db('lead_activities').insert(activityRow)
      .catch((e) => logger.warn(`[voice-agent-lead] activity log failed (non-blocking): ${e.code || e.name}`));
  }

  return { leadId, customerId, created, ...(notOwned ? { notOwned } : {}) };
}

/**
 * Hourly recovery for contact instructions whose ONLY artifact (the admin feed
 * row) failed to persist on the live call. Mirrors sweepAbandonedHotAlerts:
 * keyed on the durable obligation marker capture time stamped, cleared only on
 * a proven re-file. Fail-open toward a duplicate feed row — a rare duplicate
 * beats a silently lost "stop texting me".
 *
 * ⭐ THE MARKER OUTLIVES ANY OUTAGE. There is no attempt cap: a compliance
 * instruction with no other artifact is never discarded because delivery kept
 * failing — the marker (and the stored instruction) stay until a re-file
 * SUCCEEDS. The only clears besides success are deliberate ones: the
 * internal-test suppression gate (zero-artifact by policy) and a customer row
 * that no longer exists (a debt nobody can pay). Attempts are counted for
 * observability only.
 */
async function sweepUnsurfacedContactInstructions({ limit = 10 } = {}) {
  const rows = await db('call_log')
    .whereRaw("metadata->>'relay_contact_instruction_needed' = 'true'")
    .orderBy('created_at', 'asc')
    .limit(limit)
    .select('id', 'twilio_call_sid', 'metadata');
  let recovered = 0;
  for (const row of rows) {
    const meta = (row.metadata && typeof row.metadata === 'object') ? row.metadata : {};
    const payload = (meta.relay_contact_instruction && typeof meta.relay_contact_instruction === 'object')
      ? meta.relay_contact_instruction : {};
    const clearMarker = () => db('call_log').where({ id: row.id }).update({
      metadata: db.raw("metadata - 'relay_contact_instruction_needed' - 'relay_contact_instruction' - 'relay_contact_instruction_attempts'"),
    }).catch((e) => logger.warn(`[voice-agent-lead] contact-instruction marker clear failed call_log=${row.id}: ${e.message}`));

    // ⭐ A LOOKUP FAILURE IS NOT A MISSING CUSTOMER. Collapsing a DB error to
    // null cleared the ONLY durable marker for a stated instruction (possibly
    // a do-not-contact) during a transient outage — the exact window the
    // sweep exists to survive. An error keeps the marker for the next pass;
    // only a CONFIRMED missing/deleted row clears the debt.
    let customer = null;
    let lookupFailed = false;
    if (payload.customerId) {
      try {
        customer = await db('customers').where({ id: payload.customerId }).whereNull('deleted_at').first();
      } catch (err) {
        lookupFailed = true;
        logger.warn(`[voice-agent-lead] contact-instruction sweep customer lookup failed call_log=${row.id} — keeping the marker for retry: ${err.message}`);
      }
    }
    if (lookupFailed) continue;
    if (!customer) {
      // Unresolvable obligation (customer gone / malformed payload): clear it
      // loudly rather than retry a debt nobody can pay.
      logger.error(`[voice-agent-lead] contact-instruction obligation unresolvable (customer ${payload.customerId || 'missing'}) call_log=${row.id} — clearing marker`);
      await clearMarker();
      continue;
    }
    const attempts = Number(meta.relay_contact_instruction_attempts || 0);
    const instruction = {
      contact_preference: payload.contact_preference || null,
      preferred_contact_method: CONTACT_METHODS.has(String(payload.preferred_contact_method || '')) ? payload.preferred_contact_method : null,
      do_not_contact_request: payload.do_not_contact_request === true,
    };
    const dnc = instruction.do_not_contact_request;
    const result = await fileContactInstructionNotification(customer, instruction, {
      callSid: row.twilio_call_sid,
      smsSuppressionApplied: payload.smsSuppressionApplied === true,
      sweepRetry: true,
    }, dnc);
    if (result.persisted) {
      await clearMarker();
      recovered += 1;
    } else if (result.suppressed) {
      // Deliberate zero-artifact (internal-test customer gate) — not a
      // delivery failure. Clearing is the policy's decision, not a give-up.
      logger.warn(`[voice-agent-lead] contact-instruction for customer ${customer.id} suppressed by policy on sweep retry call_log=${row.id} — clearing marker`);
      await clearMarker();
    } else {
      if (attempts > 0 && attempts % 24 === 0) {
        logger.error(`[voice-agent-lead] contact-instruction for customer ${customer.id} STILL unsurfaced after ${attempts} sweep attempts call_log=${row.id} — marker retained, keeps retrying`);
      }
      await db('call_log').where({ id: row.id }).update({
        metadata: db.raw(
          "COALESCE(metadata, '{}'::jsonb) || ?::jsonb",
          [JSON.stringify({ relay_contact_instruction_attempts: attempts + 1 })],
        ),
      }).catch(() => {});
    }
  }
  return { scanned: rows.length, recovered };
}

module.exports = {
  createLeadFromExtraction: createLeadForCaller, findCustomerByPhone, resolveLeadSourceId, contactPreferenceFields,
  sweepUnsurfacedContactInstructions, stampCustomerPreferredLanguage, surfaceEstimateRequestForCustomer,
  isLeadStage, nameConflicts,
};
