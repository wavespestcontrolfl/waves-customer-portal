/**
 * Automation runner — local replacement for Beehiiv automation sequences.
 * Every minute the scheduler calls processDueSteps(), which pulls
 * enrollments with status='active' AND next_send_at <= now(), sends the
 * next step via SendGrid, advances the cursor, and schedules the next
 * step or marks the enrollment complete.
 *
 * Personalization: step bodies can include {{first_name}} / {{last_name}} /
 * {{email}} placeholders. More can be added in substitute() below.
 *
 * ASM group: templates declare 'service' (transactional — welcomes,
 * renewals) or 'newsletter' (promotional — cold lead, referral nudge).
 * SendGrid's suppression groups handle unsub semantics correctly.
 */

const db = require('../models/db');
const { runExclusive, wasLockSkipped } = require('../utils/cron-lock');
const { lockCustomerComms, tryLockCustomerComms } = require('../utils/customer-comms-lock');
const sendgrid = require('./sendgrid-mail');
const logger = require('./logger');
const { parseFragment } = require('parse5');
const { wrapServiceEmail, ensureLegalTextFooter, blockPalette } = require('./email-template');
const { newLeadDripStop, isNewLeadDripStep, NEW_LEAD_DRIP_STEP_IDS, NEW_LEAD_EXTENDED_STEP_IDS } = require('./new-lead-drip-stops');
const { hasHeldPartnerReferralForEnrollment, checkPartnerReferralCommsHold } = require('./partner-referral-comms-hold');

const ASM_UNSUBSCRIBE_URL = '<%asm_group_unsubscribe_raw_url%>';
const GLOBAL_SUPPRESSION_TYPES = new Set(['bounce', 'spam_complaint', 'do_not_email']);

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// Names and emails come from lead forms and calls, so in the HTML arm they are
// escaped: a form that puts a link in the name field and a stranger's address
// in the email field must not make Waves send that stranger a live link
// (sweep #4616 B2). Text bodies and subjects are plain text and stay raw.
// Replacer functions, not strings: a value holding `$&` or `$'` must not pull
// template text back in.
function substitute(text, customer, { html = false } = {}) {
  if (!text) return text;
  const value = html ? escapeHtml : String;
  // 'there' for a customer with no first name on file (call-created on a last
  // name alone): never "Hi  —".
  const first = value(customer.first_name || customer.firstName || 'there');
  const last = value(customer.last_name || customer.lastName || '');
  const email = value(customer.email || '');
  return text
    .replace(/\{\{\s*first_name\s*\}\}/g, () => first)
    .replace(/\{\{\s*last_name\s*\}\}/g, () => last)
    .replace(/\{\{\s*email\s*\}\}/g, () => email)
    .replace(/\{first_name\}/g, () => first)          // also support single-brace for parity with SMS templates
    .replace(/\{last_name\}/g, () => last);
}

// The consultation-booking placeholders, whitespace-tolerant like every
// other {{merge}} field here. ONE definition for the preflight (does this
// step need the block built?) and the render (where does it go?).
// Each swallows the ONE separator newline the placeholder migration wrote
// after it, and the render puts it back only when the block is non-empty —
// so a hidden block leaves the email byte-identical to the pre-placeholder
// body instead of a stray blank line (Codex #4821 r1 P2).
const CONSULTATION_HTML_RE = /\{\{\s*consultation_booking\s*\}\}\n?/g;
const CONSULTATION_TEXT_RE = /\{\{\s*consultation_booking_text\s*\}\}\n?/g;
function withSeparator(block) {
  return block ? `${block}\n` : '';
}
const CONSULTATION_PLACEHOLDER_RE = /\{\{\s*consultation_booking(?:_text)?\s*\}\}/;

const AUTOMATION_FROM_ALLOWLIST = (process.env.AUTOMATION_FROM_ALLOWLIST
  || 'automations@wavespestcontrol.com,newsletter@wavespestcontrol.com,events@wavespestcontrol.com,weekly@wavespestcontrol.com'
).split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);

function normalizeAutomationFromEmail(email) {
  const lc = String(email || 'automations@wavespestcontrol.com').trim().toLowerCase();
  if (!AUTOMATION_FROM_ALLOWLIST.includes(lc)) {
    throw new Error(`automation from_email is not allowed: ${lc}`);
  }
  return lc;
}

function automationAsmGroupId(template) {
  const group = String(template.asm_group || 'service').trim().toLowerCase();
  if (group === 'newsletter') return parseInt(process.env.SENDGRID_ASM_GROUP_NEWSLETTER) || null;
  if (group === 'service') return parseInt(process.env.SENDGRID_ASM_GROUP_SERVICE) || null;
  throw new Error(`invalid automation asm_group: ${template.asm_group}`);
}

function isNewsletterAutomation(template) {
  return String(template?.asm_group || 'service').trim().toLowerCase() === 'newsletter';
}

function automationSuppressionGroupKey(template) {
  return isNewsletterAutomation(template) ? 'marketing_newsletter' : 'service_operational';
}

function automationSuppressionMatches(template, suppression) {
  if (!suppression) return false;
  const groupKey = String(suppression.group_key || '').trim();
  const suppressionType = String(suppression.suppression_type || '').trim().toLowerCase();
  const automationGroupKey = automationSuppressionGroupKey(template);
  return (
    !groupKey ||
    groupKey === automationGroupKey ||
    GLOBAL_SUPPRESSION_TYPES.has(suppressionType)
  );
}

function automationSuppressionReason(suppression) {
  return `Suppressed: ${suppression.suppression_type}${suppression.group_key ? ` (${suppression.group_key})` : ''}`;
}

async function activeAutomationSuppressionFor(template, email, database = db) {
  const normalizedEmail = String(email || '').trim().toLowerCase();
  if (!normalizedEmail) return null;
  const rows = await database('email_suppressions')
    .where(require('../utils/email-equivalence').suppressionCoversEmail(normalizedEmail))
    .where({ status: 'active' });
  return rows.find((row) => automationSuppressionMatches(template, row)) || null;
}

// Retry provenance (call-email-spelling-retry.js, GATE_CALL_BOUNCE_OTHER_SPELLING, owner 2026-11-05): an enrollment the
// webhook pointed at the other spelling of a bounced call-captured address carries metadata.spelling_retry_email. A send to that
// address is allowed only while retrySendVerdict says so (gate on, claim still resending, the customer's primary email still
// the bounced address, the retry address not suppressed or owned by someone else). Any other answer sends nothing and ends
// the retry through stopRetry, which releases the customer's provenance enrollments (cancel as a hard bounce would, or retarget
// them to a hand-set primary email). Read only for enrollments with provenance: no cost for any other send.
async function retryStopVerdict(enrollment, recipient) {
  const marked = String(enrollmentMetadata(enrollment).spelling_retry_email || '').trim().toLowerCase();
  if (!marked || String(recipient || '').trim().toLowerCase() !== marked) return null;
  return require('./call-email-spelling-retry').retrySendVerdict({ customerId: enrollment.customer_id, retryEmail: recipient, enrollment });
}

// null = the live state (claim, customer, enrollments, re-read in the transaction of the stop) says the send is fine after all, e.g.
// a delivery committed the claim since this runner read the enrollment: the caller then sends normally and nothing is cancelled.
async function blockStoppedRetry({ enrollment, sendId, recipient, verdict: asked }) {
  const stop = await require('./call-email-spelling-retry').stopRetry({ customerId: enrollment.customer_id, retryEmail: recipient, reason: asked, enrollment });
  if (!stop.stopped) return null;
  const verdict = stop.reason;
  if (verdict === 'email_changed') {
    // Staff set a different primary email: the enrollments were retargeted to it, so this step stays due for that address.
    await db('automation_step_sends').where({ id: sendId }).update({
      status: 'blocked', failure_reason: 'The retry address was replaced by a hand-set email', updated_at: new Date(),
    });
    return { sent: false, deferred: true, reason: 'email_changed' };
  }
  return blockSendAndCancelEnrollment({ enrollment, sendId, reason: `Retry to the call-settled other spelling stopped: ${verdict}`, cancelReason: 'hard_bounce' });
}

// THE terminal cancel of a send in the runner: every pre-send check that ends an enrollment (a suppressed address, no termite
// bond, an accepted estimate, a contact with email off and no holder address, a refused payment-failed step, a stopped call-spelling
// retry) funnels here. An enrollment carrying call-spelling retry provenance is the retry's: its still-`resending` claim is settled
// `skipped` with the cancel reason first (applySettlement releases every provenance enrollment and the provenance), so a blocked send
// never leaves the claim in flight. Genuinely deferred sends (holds, quiet hours, lock skips, not due) never reach this function.
async function blockSendAndCancelEnrollment({ enrollment, sendId, reason, cancelReason }) {
  await db('automation_step_sends').where({ id: sendId }).update({
    status: 'blocked',
    failure_reason: reason.slice(0, 500),
    updated_at: new Date(),
  });
  const marked = enrollmentMetadata(enrollment).spelling_retry_email;
  if (marked) {
    await require('./call-email-spelling-retry').abandonRetry({ customerId: enrollment.customer_id, retryEmail: marked, reason: cancelReason });
  }
  await db('automation_enrollments').where({ id: enrollment.id }).update({
    status: 'cancelled',
    next_send_at: null,
    completed_at: new Date(),
    metadata: db.raw("jsonb_set(COALESCE(metadata,'{}'::jsonb), '{cancel_reason}', ?::jsonb, true)", [JSON.stringify(cancelReason)]),
    updated_at: new Date(),
  });
  logger.warn(`[automation-runner] cancelled enrollment=${enrollment.id} reason=${reason}`);
  return { sent: false, blocked: true, reason };
}

// OWNER RULING (2026-07-13, renewal-reminder.js): "renewal" language is
// reserved for termite bonds, so the service_renewal sequence reaches only
// customers with a termite_renewal_date on file — checked at enrollment, at
// delivery, and in the Automations-tab segment query.
function requiresTermiteBond(templateKey) {
  return templateKey === 'service_renewal';
}

// OWNER RULING (2026-10-29, "fix estimate email"): the estimate_sent
// follow-up ("did your estimate land? any questions?") stops once the
// customer accepts; 19 of 90 in 60 days had gone to customers who already
// had. Read at delivery, so every accept path counts (public accept,
// one-tap, Mark accepted): the estimate whose send enrolled this episode
// (metadata.estimate_id, also when the accept landed mid-send, before the
// enrollment existed), or any estimate for this customer or address
// accepted since the episode began (another estimate in the same send, or
// an enrollment without the stamp: queued before it, or a manual trigger).
async function estimateAcceptedForFollowUp(enrollment) {
  const estimateId = enrollment.metadata?.estimate_id || null;
  const email = String(enrollment.email || '').trim().toLowerCase();
  // Without a customer or an address the "since" half has no one to match,
  // and an empty group would match every customer's accepted estimate.
  const since = enrollment.enrolled_at && (enrollment.customer_id || email) ? enrollment.enrolled_at : null;
  if (!estimateId && !since) return false;
  const accepted = await db('estimates')
    .whereNotNull('accepted_at')
    .where((q) => {
      if (estimateId) q.orWhere('id', estimateId);
      if (since) {
        q.orWhere((episode) => episode
          .where('accepted_at', '>=', since)
          .where((who) => {
            if (enrollment.customer_id) who.orWhere('customer_id', enrollment.customer_id);
            if (email) who.orWhereRaw('lower(trim(customer_email)) = ?', [email]);
          }));
      }
    })
    .first('id');
  return !!accepted;
}

// GATE_ESTIMATE_TWO_HOUR_EMAIL_STOPS (owner 2026-11-21): the 2-hour estimate_sent email (step 0) reads its estimate at delivery and
// is not sent, and its enrollment ends, when the estimate is final, opted out, or the customer replied. It sends no new message
// and changes no words. Only an enrollment that carries metadata.estimate_id, a real estimate row, gate on, and not a test send
// (automationDeliveryBlock returns early for a test); anything else is exactly as before.
async function twoHourEstimateFor(enrollment) {
  if (require('../config/feature-gates').estimateTwoHourEmailStopsLive?.() !== true) return null;
  const estimateId = enrollmentMetadata(enrollment).estimate_id;
  if (!estimateId) return null;
  return (await db('estimates').where({ id: estimateId }).first()) || null;
}

// The customer replied by text or email since the send that enrolled them (the engine's two reply arms). The cutoff is the
// EARLIER of enrollment.enrolled_at and estimate.sent_at that can be read as times: a resend overwrites estimates.sent_at while
// the enrollment stays active, so sent_at alone would miss a reply made before the resend. Neither readable: no check. A failed
// read fails OPEN, as the engine's cron path does: the email goes. Only the error code or name is logged (a knex message
// carries phone numbers and addresses).
async function customerRepliedSinceEstimate(estimate, enrollment) {
  const times = [enrollment.enrolled_at, estimate.sent_at]
    .filter(Boolean)
    .map((value) => new Date(value).getTime())
    .filter(Number.isFinite);
  if (!times.length) return false;
  try {
    return await require('./estimate-follow-up').hasRepliedSince(estimate, new Date(Math.min(...times)));
  } catch (e) {
    logger.warn(`[automation-runner] estimate reply check skipped for estimate ${estimate.id}: ${(e && (e.code || e.name)) || 'error'}`);
    return false;
  }
}

// The seeded 2-hour step of the estimate_sent sequence (migration 20260424000009). The gate's stops belong to this step alone;
// any other step of the template keeps only the accept stop.
const ESTIMATE_SENT_INITIAL_STEP_ORDER = 0;
const isTwoHourStep = (step) => Number(step?.step_order) === ESTIMATE_SENT_INITIAL_STEP_ORDER;

// The estimate_sent stops, read at delivery; each ends the enrollment the same way. The accept stop is on for every step, exactly
// as before the gate. The others (step 0 only, gate on), in order: a final state, an opt-out, a reply. A status that is neither
// final nor sent or viewed (draft, scheduled, sending, send_failed) may be transient: it is never a stop by itself.
async function estimateSentStop(enrollment, step) {
  if (await estimateAcceptedForFollowUp(enrollment)) {
    return { reason: 'The customer accepted the estimate', cancelReason: 'estimate_accepted' };
  }
  return isTwoHourStep(step) ? estimateSentTwoHourStop(enrollment) : null;
}

async function estimateSentTwoHourStop(enrollment) {
  const estimate = await twoHourEstimateFor(enrollment);
  if (!estimate) return null;
  const ended = estimateEndedStop(estimate);
  if (ended) return ended;
  if (await customerRepliedSinceEstimate(estimate, enrollment)) {
    return { reason: 'The customer replied since the estimate went out', cancelReason: 'estimate_replied' };
  }
  return null;
}

// A FINAL state (archived, a status in the engine's TERMINAL_STATUSES, or an expires_at already past; the status can still
// read sent or viewed) ends the enrollment as estimate_closed; an estimate that opted out of automated follow-up as estimate_opted_out.
function estimateEndedStop(estimate) {
  const closed = { reason: 'The estimate is no longer open', cancelReason: 'estimate_closed' };
  if (estimate.archived_at || require('./estimate-follow-up')._private.TERMINAL_STATUSES.has(estimate.status)) return closed;
  if (estimate.expires_at && new Date(estimate.expires_at).getTime() < Date.now()) return closed;
  if (require('./estimate-comms-eligibility').estimateOptedOutOfEngagement(estimate)) {
    return { reason: 'The estimate opted out of follow-ups', cancelReason: 'estimate_opted_out' };
  }
  return null;
}

async function automationDeliveryBlock({ enrollment, template, recipient, sendId, testRecipient, billingSend, retryNotBound = false, handedOffStep = null, step = null, nudge }) {
  if (testRecipient) return null;
  if (handedOffStep) return completeHandedOffRetry(enrollment, handedOffStep);
  if (retryNotBound) return blockStoppedRetry({ enrollment, sendId, recipient, verdict: 'not_bound' });
  const retryVerdict = await retryStopVerdict(enrollment, recipient);
  if (retryVerdict) {
    const stopped = await blockStoppedRetry({ enrollment, sendId, recipient, verdict: retryVerdict });
    if (stopped) return stopped;
  }
  // A billing send checks suppression for the CURRENT billing recipient,
  // inside the shared billing email authority under its recipient lock; the
  // address snapshotted at enrollment may no longer be the one it goes to.
  const suppression = billingSend ? null : await activeAutomationSuppressionFor(template, recipient);
  if (suppression) {
    const reason = automationSuppressionReason(suppression);
    return blockSendAndCancelEnrollment({ enrollment, sendId, reason, cancelReason: 'email_suppressed' });
  }
  if (requiresTermiteBond(template.key)) {
    // Same termite-bond rule as enrollCustomer, re-read at delivery: an
    // enrollment queued before that gate, or a bond cleared since, is
    // cancelled here instead of sent.
    const bond = enrollment.customer_id
      ? await db('customers').where({ id: enrollment.customer_id }).first('termite_renewal_date')
      : null;
    if (bond?.termite_renewal_date) return null;
    return blockSendAndCancelEnrollment({ enrollment, sendId,
      reason: 'No termite bond on file', cancelReason: 'not_termite_bond' });
  }
  if (template.key === 'new_lead' || template.key === 'estimate_sent') {
    const partnerHold = await checkPartnerReferralForDelivery(enrollment, recipient);
    if (partnerHold.unavailable) {
      return deferPaymentFailedForHold({
        enrollment,
        sendId,
        reason: 'Partner referral consent check unavailable; email deferred',
      });
    }
    if (partnerHold.held) {
      return blockSendAndCancelEnrollment({
        enrollment,
        sendId,
        reason: 'Partner-referred lead requires direct homeowner opt-in before automated email',
        cancelReason: `${template.key}_partner_referral_hold`,
      });
    }
  }
  if (template.key === 'estimate_sent') {
    const stop = await estimateSentStop(enrollment, step);
    if (stop) return blockSendAndCancelEnrollment({ enrollment, sendId, ...stop });
  }
  if (isNewLeadDripStep(template.key, step)) return newLeadDripBlock({ enrollment, sendId, recipient });
  if (template.key === 'referral_nudge') return referralNudgeBlock({ enrollment, sendId, nudge });
  return null;
}

async function checkPartnerReferralForDelivery(enrollment, recipient) {
  const raw = enrollment && enrollment.metadata;
  let meta = {};
  if (raw && typeof raw === 'object') meta = raw;
  else if (typeof raw === 'string') {
    try { meta = JSON.parse(raw) || {}; } catch { meta = {}; }
  }
  return checkPartnerReferralCommsHold(db, {
    leadId: meta.lead_id || null,
    estimateId: meta.estimate_id || null,
    customerId: enrollment ? enrollment.customer_id : null,
    emails: [recipient, enrollment ? enrollment.email : null],
  }, { resolveLinked: true });
}

// The new_lead drip's later steps (GATE_NEW_LEAD_DRIP_STEPS + GATE_NEW_LEAD_DRIP_EXTENDED), read at delivery:
// a hard stop ends the enrollment with nothing sent; a bounded deferral (48-hour manual-outreach breather)
// pushes next_send_at to stop.deferUntil without cancelling; a transient read doubt defers via the standard hold.
async function newLeadDripBlock({ enrollment, sendId, recipient }) {
  const stop = await newLeadDripStop(enrollment, recipient);
  if (!stop) return null;
  if (stop.deferUntil) {
    if (sendId) await db('automation_step_sends').where({ id: sendId }).del();
    await db('automation_enrollments').where({ id: enrollment.id, status: 'active' }).update({
      next_send_at: stop.deferUntil,
      updated_at: new Date(),
    });
    return { sent: false, deferred: true, held: true, reason: stop.reason, nextSendAt: stop.deferUntil };
  }
  if (stop.defer) return deferPaymentFailedForHold({ enrollment, sendId, reason: stop.reason });
  return blockSendAndCancelEnrollment({ enrollment, sendId, ...stop });
}

const REFERRAL_NUDGE_STOPS = Object.freeze({
  cap: { reason: 'The member reached the yearly referral credit limit', cancelReason: 'referral_yearly_limit' },
  no_member: { reason: 'No customer on file for the referral nudge', cancelReason: 'referral_no_member' },
});

async function referralNudgeBlock({ enrollment, sendId, nudge }) {
  const verdict = await referralNudgeVerdict(enrollment.customer_id, nudge);
  if (verdict === 'defer') {
    // Standing unknown (settings or ledger unreadable) or the program paused: try again later; the once-ever
    // enrollment is never cancelled on a doubt.
    return deferPaymentFailedForHold({ enrollment, sendId, reason: 'Referral offer unavailable; referral nudge deferred' });
  }
  const stop = REFERRAL_NUDGE_STOPS[verdict];
  return stop ? blockSendAndCancelEnrollment({ enrollment, sendId, ...stop }) : null;
}

// GATE_REFERRAL_STEP2, checked again at delivery (the member can reach the limit after the sequence was queued, or
// before the gate was switched on): the referral_nudge copy promises a credit for each referral, so a member at the
// yearly limit is cancelled; one whose standing cannot be read, or a paused program, is deferred. Gate off: never withheld.
// An enrollment with no customer (the customer record was deleted; the enrollment keeps its email): under the gate there
// is no member to credit and no standing to read, so the promise cannot be kept and the enrollment is cancelled.
// `nudge`: the send's holder. The decision read here, at the delivery check, is left in it, so the email that goes out
// is worded from the same read that let it go.
async function referralNudgeVerdict(customerId, nudge = {}) {
  if (!customerId) return require('../config/feature-gates').isEnabled('referralStep2') ? 'no_member' : 'send';
  const offer = await require('./referral-engine').referralOfferDecision(db, customerId);
  nudge.decision = offer;
  if (offer.skip) return 'defer';
  return offer.atLimit ? 'cap' : 'send';
}

// GATE_REFERRAL_STEP2, the words of the referral_nudge email (words: owner 2026-11-21). The stored step still holds its seeded
// sentence; with the gate on that sentence is swapped for the approved Step 2 words at render time (referral-step2.js),
// with the live amounts. A step an admin rewrote no longer holds it and renders as stored. Gate off: the decision answers
// at once, reads nothing, and nothing is swapped.
// A real send reads the member's decision ONCE, where it always did: at the delivery check, after the send row and the
// suppression checks (referralNudgeVerdict). That decision decides whether the email goes (limit: cancelled; unreadable
// or paused: deferred) and, once it may go, picks its words: the step is rendered after the check. A real send with no
// customer on the enrollment reads nothing and is not swapped: under the gate the delivery check cancels it. A test
// send, the test sequence and the preview page have no member and no delivery check: they show what a member under
// the limit gets (a null member id).
function memberlessNudgeDecision(templateKey) {
  return templateKey === 'referral_nudge' ? require('./referral-engine').referralOfferDecision(db, null) : null;
}

function testSendNudgeDecision(templateKey, testRecipient) {
  return testRecipient ? memberlessNudgeDecision(templateKey) : null;
}

// Gate off, or no decision: the body as stored. Gate on: the seeded sentence is always swapped. A decision that can
// promise nothing (skip: the program paused or its settings unreadable) states no credit, so a test send and the
// preview page never show the seeded reward while a real send is deferred.
function nudgeOffer(decision) {
  if (!decision?.gateOn) return null;
  return decision.skip
    ? { refereeCents: 0, memberCents: 0, atLimit: false }
    : { refereeCents: decision.refereeCents, memberCents: decision.memberCents, atLimit: decision.atLimit };
}

function nudgeBody(body, decision, html) {
  const offer = nudgeOffer(decision);
  return offer ? require('./referral-step2').nudgeEmailWithOffer(body, { html, ...offer }) : body;
}

function nudgePreviewLine(line, decision) {
  const offer = nudgeOffer(decision);
  return offer ? require('./referral-step2').nudgePreviewWithOffer(line, offer) : line;
}

// A payment-failed notice is billing mail, so it goes through the shared
// billing email authority (owner ruling 2026-09-27): only to the customer's
// CURRENT billing recipient, with the switch, the payment-issue channel
// choice, the recipient and suppressions (this automation's own group
// included) rechecked under the authority's locks and held through the
// provider request. A billing recipient changed since enrollment re-points
// the enrollment, and the step is re-rendered for them on the next tick.
async function sendPaymentFailedThroughBillingAuthority({ enrollment, template, recipient, sendId, dispatch }) {
  const { loadBillingEmailContext, dispatchUnderBillingEmailAuthority, blocked } = require('./billing-channel-email-authority');
  // Collections DISPUTE hold (owner ruling 2026-09-30): the payment-failed email carries an
  // update-card / pay CTA. Checked here and again under the authority's locks right before the
  // provider request (fail closed); a hold leaves the step due (retryable) - it goes out after
  // the release, never during the dispute.
  const holdCollections = require('./collections/collection-hold');
  const holdBlock = (held) => blocked('COLLECTION_HOLD_DEFER', held.reason === 'lookup_failed'
    ? 'The collections dispute-hold lookup failed; payment-failed email deferred'
    : 'Customer has an active collections dispute hold; payment-failed email deferred', { retryable: true });
  const upFront = await holdCollections.messagingHeldByCollectionHold(enrollment.customer_id);
  if (upFront.held) return settlePaymentFailedRefusal({ enrollment, sendId, block: holdBlock(upFront) });
  const input = {
    customerId: enrollment.customer_id, channel: 'email',
    metadata: { billingDeliveryCategory: 'payment_issue' },
  };
  let context;
  try {
    context = await loadBillingEmailContext(input);
  } catch (err) {
    logger.warn(`[automation-runner] payment-failed billing email context unavailable enrollment=${enrollment.id}: ${err.message}`);
    context = { error: blocked('BILLING_EMAIL_RECHECK_FAILED', 'Billing email authority could not be verified', { retryable: true }) };
  }
  if (context.error) return settlePaymentFailedRefusal({ enrollment, sendId, block: context.error });
  const normalizedEmail = (value) => String(value || '').trim().toLowerCase();
  if (normalizedEmail(context.recipientEmail) !== normalizedEmail(recipient)) {
    return repointPaymentFailedEnrollment({ enrollment, sendId, current: context.recipient, email: context.recipientEmail });
  }
  const state = { boundaryBlock: null, handoffStarted: false, providerAccepted: false };
  let res;
  await dispatchUnderBillingEmailAuthority({
    input,
    recipientEmail: context.recipientEmail,
    // The hold rides the authority's preSendCheck, which the authority re-runs at the FINAL
    // provider boundary (after SendGrid's request preparation, right before the fetch) as well
    // as before dispatch - a hold committed while the request is prepared is caught there, not
    // only at this one-time pre-dispatch read. Refusals are the retryable COLLECTION_HOLD_DEFER.
    preSendCheck: async ({ database } = {}) => {
      const heldNow = await holdCollections.messagingHeldByCollectionHold(enrollment.customer_id, database);
      if (!heldNow.held) return { ok: true };
      const refusal = holdBlock(heldNow);
      return { ok: false, code: refusal.code, reason: refusal.reason, retryable: true };
    },
    emailSuppression: async (trx, email) => {
      const suppression = await activeAutomationSuppressionFor(template, email, trx);
      return suppression ? blocked('EMAIL_SUPPRESSED', automationSuppressionReason(suppression)) : null;
    },
    // The authority's final check runs inside sendOne, after its own
    // provider preparation and right before the request.
    dispatch: async (_trx, providerBoundaryCheck) => { res = await dispatch(providerBoundaryCheck); },
    state,
  });
  if (state.boundaryBlock) return settlePaymentFailedRefusal({ enrollment, sendId, block: state.boundaryBlock });
  return res;
}

// A collections dispute hold is a WAIT (owner ruling 2026-09-30): the step is not attempted, so
// it leaves no failed step-send row (a queued row already inserted for it is removed) and the
// enrollment moves to a bounded recheck time instead of staying overdue - an overdue held
// enrollment would be re-picked every minute and could fill the runner's 50-row page ahead of
// unrelated automations. After the release the next tick past that time sends it.
async function deferPaymentFailedForHold({ enrollment, sendId = null, reason }) {
  if (sendId) await db('automation_step_sends').where({ id: sendId }).del();
  await db('automation_enrollments').where({ id: enrollment.id, status: 'active' }).update({
    next_send_at: new Date(Date.now() + require('./collections/collection-hold').HOLD_DEFER_MS),
    updated_at: new Date(),
  });
  return { sent: false, deferred: true, held: true, reason };
}

// A refusal that stands until the customer's record changes cancels the
// enrollment, as before. One the authority marks retryable (a recheck that
// could not run, a recipient that moved mid-send) leaves the step due for
// the next tick. A deselected Email is final here: a routed billing leg
// re-reads it as a schedulable hold, but nothing re-reads it for this step.
async function settlePaymentFailedRefusal({ enrollment, sendId, block }) {
  const reason = String(block.reason || block.code || 'Billing email refused');
  if (block.code === 'COLLECTION_HOLD_DEFER') return deferPaymentFailedForHold({ enrollment, sendId, reason });
  if (block.retryable === true && block.code !== 'BILLING_PREFERENCES_CHANGED') {
    await db('automation_step_sends').where({ id: sendId }).update({
      status: 'failed', failure_reason: reason.slice(0, 500), updated_at: new Date(),
    });
    return { sent: false, deferred: true, reason };
  }
  const cancelReason = block.code === 'BILLING_PREFERENCES_CHANGED'
    ? 'billing_email_deselected' : String(block.code || 'billing_email_refused').toLowerCase();
  return blockSendAndCancelEnrollment({ enrollment, sendId, reason, cancelReason });
}

async function repointPaymentFailedEnrollment({ enrollment, sendId, current, email }) {
  const parts = String(current?.name || '').trim().split(/\s+/).filter(Boolean);
  await db('automation_step_sends').where({ id: sendId }).update({
    status: 'blocked', failure_reason: 'Billing recipient changed since enrollment', updated_at: new Date(),
  });
  await db('automation_enrollments').where({ id: enrollment.id, current_step: enrollment.current_step }).update({
    email,
    // The address moved on its own: any call-spelling retry provenance for the old one is stale.
    metadata: db.raw("COALESCE(metadata, '{}'::jsonb) - 'spelling_retry_email'"),
    ...(parts.length ? { first_name: parts[0], last_name: parts.slice(1).join(' ') || null } : {}),
    updated_at: new Date(),
  });
  logger.warn(`[automation-runner] enrollment=${enrollment.id} re-pointed to the current billing recipient`);
  return { sent: false, deferred: true, reason: 'billing_recipient_changed' };
}

// {{consultation_booking}} / {{consultation_booking_text}} — the new_lead
// email's recurring-lead booking block (lead-consultation-email-block.js).
// Defaulted to '' so every existing caller (testSequence, and any step
// whose body never carries the placeholder) renders byte-identical to
// before these params existed.
function isWholeBodyDarkAware(html) {
  const nodes = (parseFragment(String(html || '')).childNodes || []).filter((n) => (
    n.nodeName !== '#comment' && (n.nodeName !== '#text' || String(n.value || '').trim() !== '')
  ));
  if (nodes.length !== 1) return false;
  return (nodes[0].attrs || []).some((a) => a.name === 'data-dark-aware' && String(a.value).trim() === 'true');
}

function renderAutomationStepContent({ template, htmlBody, textBody, previewText = '', customer, asmGroupId, consultationHtml = '', consultationText = '' }) {
  const rawHtml = substitute(htmlBody || '', customer, { html: true }).replace(CONSULTATION_HTML_RE, withSeparator(consultationHtml));
  const rawText = substitute(textBody || '', customer).replace(CONSULTATION_TEXT_RE, withSeparator(consultationText));
  const unsubscribeUrl = asmGroupId ? ASM_UNSUBSCRIBE_URL : null;
  // Every automation renders the service chrome — "Waves Newsletter"
  // header is reserved for actual newsletter sends (owner call 2026-07-10;
  // the new_lead intro was going out dressed as the newsletter). Marketing-
  // stream automations (asm_group='newsletter') stay on the marketing ASM/
  // suppression group, so the visible unsubscribe link must survive the
  // wrapper swap — same pattern as referral.invite in email-template-library.
  const unsubFooter = isNewsletterAutomation(template) && unsubscribeUrl
    ? `<a href="${unsubscribeUrl}" style="color:${blockPalette().footerLink};text-decoration:underline;">Unsubscribe</a> from these emails.`
    : null;
  const preheader = previewText ? escapeHtml(substitute(previewText, customer)) : undefined;
  const darkAwareBody = isWholeBodyDarkAware(htmlBody);
  const html = rawHtml
    ? wrapServiceEmail({ body: rawHtml, preheader, footerNote: unsubFooter, darkAwareBody })
    : '';
  const text = isNewsletterAutomation(template)
    ? ensureLegalTextFooter(rawText, { unsubscribeUrl })
    : rawText;
  return { html, text };
}

/**
 * Does this template have *any* enabled step with an html or text body?
 * Used by the cutover gate in email-automations.js — if yes, the local
 * sender runs; if no, Beehiiv handles it (legacy fallback).
 */
async function hasLocalContent(templateKey) {
  // The same gated step list the runner sends (new_lead's two drip steps count only while GATE_NEW_LEAD_DRIP_STEPS is on).
  const row = await enabledSequenceSteps(templateKey)
    .where(function () { this.whereNotNull('html_body').orWhereNotNull('text_body'); })
    .where(function () { this.whereRaw("coalesce(html_body,'') <> ''").orWhereRaw("coalesce(text_body,'') <> ''"); })
    .first();
  return !!row;
}

/**
 * Enroll a customer into a template's sequence. Idempotent on customer id
 * when present, otherwise on normalized lead email for lead-only estimates.
 * If there are no enabled steps, returns { enrolled: false }.
 * `dbh` lets a caller run the whole enrollment on its own transaction (the
 * appointment tagger holds a per-customer advisory lock and must not need a
 * second pooled connection while doing so).
 */
async function enrollCustomer({ templateKey, customer, dbh = db, commsLockMode = 'block', context = {} }) {
  const template = await dbh('automation_templates').where({ key: templateKey }).first();
  if (!template) throw new Error(`Unknown automation template: ${templateKey}`);
  if (!template.enabled) return { enrolled: false, reason: 'template disabled' };
  if (!customer?.email) return { enrolled: false, reason: 'no email' };
  const normalizedEmail = String(customer.email || '').trim().toLowerCase();
  if (!normalizedEmail) return { enrolled: false, reason: 'no email' };
  // A lead-email-only enrollment has no customer row, so it can have no
  // termite bond (see the post-lock check in runEnrollment).
  if (requiresTermiteBond(templateKey) && !customer.id) return { enrolled: false, reason: 'not_termite_bond' };

  const steps = await enabledSequenceSteps(templateKey, dbh);
  if (!steps.length) return { enrolled: false, reason: 'no steps' };

  const leadId = await enrollmentLeadIdFor({ templateKey, customer, normalizedEmail, context });
  const estimateId = context.estimateId ? String(context.estimateId) : null;
  if (await hasHeldPartnerReferralForEnrollment(dbh, { templateKey, leadId, estimateId, customer, normalizedEmail })) {
    return { enrolled: false, reason: 'partner_referral_comms_hold' };
  }
  // Whose address this enrollment mails, when the enqueue resolved it to an
  // on-location contact (project-email.js resolveProjectEmailRecipientForSend
  // role): the step's dispatch-time contact recheck reads it back (codex
  // #6363 r10 P1). Absent for the holder's and third-party addresses.
  const recipientRole = require('./customer-contact').isServiceContactRole(context.recipientRole) ? String(context.recipientRole) : null;

  // Customer-linked enrollment mutations serialize with a concurrent
  // merge-undo (r21): the undo's active-enrollment absence probe runs
  // under `customer-comms:<id>`, and an unfenced insert/reactivation
  // carrying an inherited email/name snapshot could commit AFTER the undo
  // cleared those fields — the scheduler would then send the winner's
  // sequence to the restored loser's mailbox. The active-row read and the
  // insert/reactivation ride one locked transaction; a caller-provided
  // transaction (the appointment tagger) takes the same key inline.
  // Lead-email-only enrollments (no customer id) stay unfenced — the
  // undo's probes are winner-scoped.
  const runEnrollment = async (conn) => {
    // Post-lock revalidation (r22 — resolve → lock → re-resolve): the
    // caller's customer snapshot may predate an undo this acquisition just
    // waited out. Callers legitimately pass addresses that differ from the
    // customers row (a public-quote requester's email, a fresh call
    // capture), so the row's value is NOT blindly adopted — instead, the
    // resolveRecipientUnderLock rule: an address that NOW belongs to a
    // live customer OTHER than this one is someone else's registered
    // mailbox (typically the restored loser holding back the inherited
    // email) and must not be enrolled. True third-party addresses are not
    // customer rows and fall through unchanged.
    let enrollTarget = customer;
    if (customer.id) {
      const fresh = await conn('customers')
        .where({ id: customer.id })
        .first('id', 'email', 'first_name', 'last_name', 'deleted_at', 'termite_renewal_date');
      if (!fresh || fresh.deleted_at) return { enrolled: false, reason: 'customer gone' };
      // Every enrollment path (manual trigger, segment send, executeAutomation)
      // passes here. The bond is read off this post-lock row, not the caller's
      // snapshot, which may not carry the column at all.
      if (requiresTermiteBond(templateKey) && !fresh.termite_renewal_date) {
        return { enrolled: false, reason: 'not_termite_bond' };
      }
      const liveEmail = String(fresh.email || '').trim().toLowerCase();
      if (normalizedEmail !== liveEmail) {
        // Merge-specific evidence only (r30), checked across EVERY live
        // holder of the address (r31 — sampling one arbitrary holder could
        // pick a spouse/tenant and miss the restored loser sharing the
        // same mailbox): one joined existence query — any live customer at
        // this address who is the LOSER of an UNDONE merge whose winner is
        // this customer blocks; shared household addresses and
        // different-by-design recipients still enroll. Unreadable → block
        // (conservative posture).
        let undoneHolder = { id: 'unverifiable' };
        try {
          undoneHolder = await conn('customers as c')
            .join('customer_merge_journal as j', function joinUndone() {
              this.on('j.loser_customer_id', 'c.id');
            })
            .where('j.winner_customer_id', customer.id)
            .whereNotNull('j.undone_at')
            .whereRaw('lower(c.email) = ?', [normalizedEmail])
            .whereNot('c.id', customer.id)
            .where('c.active', true)
            .whereNull('c.deleted_at')
            .first('c.id');
        } catch { /* keep the conservative block */ }
        if (undoneHolder) {
          return { enrolled: false, reason: 'address was restored to the merged-away customer by an undo (stale pre-undo address)' };
        }
      }
      // Names come from the POST-LOCK row when it has them (r23 P2): the
      // caller's snapshot can carry a merge-loser name an undo just
      // restored away, and the scheduler renders greetings from the
      // STORED enrollment fields. The snapshot only fills a blank row
      // (fresh call captures naming a customer the row never had).
      enrollTarget = {
        ...customer,
        first_name: fresh.first_name || customer.first_name || null,
        last_name: fresh.last_name || customer.last_name || null,
      };
    }
    return enrollCustomerLocked({ conn, templateKey, customer: enrollTarget, normalizedEmail, steps, leadId, recipientRole, estimateId });
  };
  if (!customer.id) return runEnrollment(dbh);
  if (dbh.isTransaction) {
    // TRY-lock ONLY for callers that declare it (r33 — the r23 blanket
    // try-lock silently dropped enrollments for transactional callers with
    // no retry path, e.g. the appointment tagger's first-treatment
    // sequence): a caller holding undo-contended row locks (the
    // first-touch release holds its hold row FOR UPDATE, which the undo
    // reverse-repoints) passes commsLockMode:'try' and handles the
    // retryable customer_comms_busy result. Everyone else gets the safe
    // BLOCKING acquire — their transactions hold only fresh/uncontended
    // rows, and waiting out a brief undo is exactly right.
    if (commsLockMode === 'try') {
      if (!(await tryLockCustomerComms(dbh, customer.id))) {
        return { enrolled: false, reason: 'customer_comms_busy', retryable: true };
      }
    } else {
      await lockCustomerComms(dbh, customer.id);
    }
    return runEnrollment(dbh);
  }
  return db.transaction(async (trx) => {
    await lockCustomerComms(trx, customer.id);
    return runEnrollment(trx);
  });
}

// Lead-aware callers (lead-webhook, public-quote, public-newsletter,
// lead-first-touch-resume, call-recording-processor) always pass the
// `leadId` key — even as null/undefined — and own that decision. Every other
// new_lead enroll (admin manual + bulk trigger, the email-automations
// dispatcher, automation-enroll) knows only the customer, so the
// consultation block would render empty. For those, the lead is the
// customer's newest non-deleted, still-open lead whose email is this
// recipient — the same newest-open-lead rule as composer-customer-links.js's
// buildConsultationLink, narrowed to the recipient because the block only
// renders for the lead's own address. The block re-checks the lead at send
// time, so this lookup is a pointer, not a trust decision. Runs on the
// shared pool before the comms lock (new_lead has no transactional caller)
// and fails soft: no lead id, email unchanged.
async function enrollmentLeadIdFor({ templateKey, customer, normalizedEmail, context }) {
  if (Object.prototype.hasOwnProperty.call(context, 'leadId')) return context.leadId;
  if (templateKey !== 'new_lead' || !customer.id) return undefined;
  try {
    const { applyOpenLeadPredicate } = require('./lead-statuses');
    const lead = await applyOpenLeadPredicate(
      db('leads')
        .where({ customer_id: customer.id })
        .whereNull('deleted_at')
        .whereRaw('lower(email) = ?', [normalizedEmail])
    )
      .orderBy('created_at', 'desc')
      .first('id');
    return lead?.id || undefined;
  } catch (err) {
    logger.warn(`[automation] new_lead lead lookup failed for customer ${customer.id}: ${err.message}`);
    return undefined;
  }
}

async function enrollCustomerLocked({ conn: dbh, templateKey, customer, normalizedEmail, steps, leadId, recipientRole = null, estimateId = null }) {
  const existingQuery = dbh('automation_enrollments').where({ template_key: templateKey });
  if (customer.id) {
    existingQuery.where({ customer_id: customer.id });
  } else {
    existingQuery.whereNull('customer_id').whereRaw('lower(email) = ?', [normalizedEmail]);
  }
  const existing = await existingQuery
    .orderByRaw("CASE WHEN status = 'active' THEN 0 ELSE 1 END")
    .orderBy('updated_at', 'desc')
    .first();
  if (existing && existing.status === 'active') {
    return { enrolled: false, reason: 'already enrolled', enrollmentId: existing.id };
  }

  const firstStep = steps[0];
  const nextSendAt = new Date(Date.now() + (firstStep.delay_hours || 0) * 3600 * 1000);
  const reactivatePayload = {
    status: 'active',
    current_step: 0,
    next_send_at: nextSendAt,
    enrolled_at: new Date(),
    updated_at: new Date(),
    // A reactivation starts a NEW episode: nothing has sent in it yet, so the
    // delivery stamp resets with the cursor. Leaving the old last_sent_at in
    // place made a later fail-before-send read as delivered coverage in the
    // event-enrollment dedupe (automation-enroll.js) and suppressed the
    // transactional dunning fallback.
    last_sent_at: null,
    // Refresh the denormalized contact fields on reactivation — the scheduler
    // sends to the ROW's email, so re-enrolling a customer who changed their
    // address must not keep queueing steps to the stale one.
    email: normalizedEmail,
    first_name: customer.first_name || null,
    last_name: customer.last_name || null,
  };
  // The enrolling lead id (new_lead's consultation-booking block reads
  // `metadata.lead_id` at send time) — merged in, never a whole-object
  // overwrite, so a pre-existing metadata key (e.g. cancel_reason from a
  // prior cancelled episode) survives a reactivation.
  // A context-free reactivation (manual/admin or generic enroll) must NOT
  // inherit a prior episode's lead — the block would mint that lead's link
  // for an enrollment that is supposed to render it empty (Codex #4813 r1
  // P2). Drop just the key; unrelated metadata survives.
  // Table-qualified (Codex #4813 r4 P1): the same payload is the
  // ON CONFLICT ... DO UPDATE merge below, where a bare `metadata` is
  // ambiguous between the target row and EXCLUDED and fails the insert.
  // The recipient_role stamp (whose address this episode mails — codex
  // #6363 r10 P1) is this episode's fact too: set when the enqueue resolved
  // an on-location contact, dropped otherwise. So is estimate_id: the
  // estimate whose send started this episode, never a prior episode's. So
  // is the sequence cursor (passed_step_*): the new episode starts again at
  // the first step.
  const stamps = {
    ...(leadId ? { lead_id: leadId } : {}),
    ...(recipientRole ? { recipient_role: recipientRole } : {}),
    ...(estimateId ? { estimate_id: estimateId } : {}),
  };
  reactivatePayload.metadata = dbh.raw(
    "(COALESCE(automation_enrollments.metadata,'{}'::jsonb) - 'lead_id' - 'recipient_role' - 'estimate_id' - 'passed_step_order' - 'passed_step_id' - 'passed_step_ids' - 'spelling_retry_email' - 'spelling_retry_step' - 'hot_click' - 'closed_file_at') || ?::jsonb",
    [JSON.stringify(stamps)],
  );
  if (existing) {
    const [reactivated] = await dbh('automation_enrollments')
      .where({ id: existing.id })
      .update(reactivatePayload)
      .returning('*');
    return { enrolled: true, enrollmentId: reactivated.id };
  }

  const payload = {
    template_key: templateKey,
    customer_id: customer.id || null,
    email: normalizedEmail,
    first_name: customer.first_name || null,
    last_name: customer.last_name || null,
    status: 'active',
    current_step: 0,
    next_send_at: nextSendAt,
    ...(Object.keys(stamps).length ? { metadata: JSON.stringify(stamps) } : {}),
  };

  let row;
  if (customer.id) {
    [row] = await dbh('automation_enrollments')
      .insert(payload)
      .returning('*')
      .onConflict(['template_key', 'customer_id'])
      .merge(reactivatePayload);
  } else {
    try {
      [row] = await dbh('automation_enrollments').insert(payload).returning('*');
    } catch (err) {
      if (err.code !== '23505') throw err;
      [row] = await dbh('automation_enrollments')
        .where({ template_key: templateKey })
        .whereNull('customer_id')
        .whereRaw('lower(email) = ?', [normalizedEmail])
        .update(reactivatePayload)
        .returning('*');
    }
  }

  return { enrolled: true, enrollmentId: row.id };
}

// Where an enrollment is in its sequence (owner 2026-10-31, weekly sweep #4616
// B1, option A). The place is the last step the enrollment PASSED: sent, settled
// by a manual prep delivery (prep-guide-sender), or an empty step moved past. It
// is kept in metadata.passed_step_order / passed_step_id, with every passed step
// id in passed_step_ids. The next step is the first enabled step after it, in
// (step_order, id) order, that this episode has not passed. Before, the place
// was a count of enabled steps, so turning a step off, turning an old one back
// on, deleting one or moving one shifted every customer partway through: they
// skipped an email or got one twice. current_step stays the index of the next
// step in the enabled list (prep-guide-sender reads 0 as "awaiting the first
// step"). An enrollment last advanced before this change has no metadata cursor:
// its place is the enabled step just before current_step, which is the step it
// would have sent next anyway.
//
// GATE_NEW_LEAD_DRIP_STEPS (owner 2026-11-24): the new_lead sequence has two seeded steps (1 and 2, found by id) that migration
// 20261124140100 stores with enabled=false, so a runner from before this change, or a revert of it, never selects them. Gate on:
// they are loaded whatever their enabled flag says (the gate is their switch; their copy is still editable in Admin). Gate off:
// they are never loaded, even if someone set enabled=true, so an enrollment completes after step 0 exactly as before (one that
// was waiting on step 1 when the gate was switched off completes without a send). A step the owner adds by hand follows the
// ordinary enabled rule either way. Read at call time; a suite that mocks the whole gates module has no function there.
// `client` lets enrollCustomer read through its own transaction.
function enabledSequenceSteps(templateKey, client = db) {
  let query;
  if (templateKey !== 'new_lead') {
    query = client('automation_steps').where({ template_key: templateKey, enabled: true });
  } else {
    const featureGates = require('../config/feature-gates');
    const stepsOn = featureGates.newLeadDripStepsLive?.() === true;
    // Steps 3 (Day 10, +120h) and 4 (Day 21, +264h) use relative delays after Step 2, so they
    // require BOTH GATE_NEW_LEAD_DRIP_STEPS and GATE_NEW_LEAD_DRIP_EXTENDED to stay on schedule.
    const extendedOn = stepsOn && featureGates.newLeadDripExtendedLive?.() === true;
    if (stepsOn) {
      query = client('automation_steps').where({ template_key: templateKey })
        .where((own) => {
          own.where('enabled', true).orWhereIn('id', NEW_LEAD_DRIP_STEP_IDS);
          if (extendedOn) own.orWhereIn('id', NEW_LEAD_EXTENDED_STEP_IDS);
        });
      if (!extendedOn) {
        query = query.where((excl) => { excl.whereNotIn('id', NEW_LEAD_EXTENDED_STEP_IDS); });
      }
    } else {
      query = client('automation_steps').where({ template_key: templateKey, enabled: true })
        .where((rest) => {
          rest.whereNotIn('id', NEW_LEAD_DRIP_STEP_IDS);
          rest.whereNotIn('id', NEW_LEAD_EXTENDED_STEP_IDS);
        });
    }
  }
  return query.orderBy('step_order', 'asc').orderBy('id', 'asc');
}

const stepKey = (step) => [Number(step.step_order), String(step.id)];
const keyAfter = ([order, id], [anchorOrder, anchorId]) => order > anchorOrder || (order === anchorOrder && id > anchorId);

function enrollmentMetadata(enrollment) {
  const raw = enrollment.metadata;
  if (raw && typeof raw === 'object') return raw;
  try { return JSON.parse(raw) || {}; } catch { return {}; }
}

function sequenceCursor(enrollment, steps) {
  const meta = enrollmentMetadata(enrollment);
  const passedIds = Array.isArray(meta.passed_step_ids) ? meta.passed_step_ids.map(String) : [];
  const order = meta.passed_step_order;
  if (order !== null && order !== undefined && order !== '' && Number.isFinite(Number(order))) {
    return { anchor: [Number(order), String(meta.passed_step_id ?? '')], passedIds };
  }
  // No cursor yet: every enabled step before current_step counts as passed, the
  // same reading that makes the last of them the anchor.
  const before = steps.slice(0, Math.max(0, Math.min(Number(enrollment.current_step) || 0, steps.length)));
  const legacy = before.length ? before[before.length - 1] : null;
  return { anchor: legacy ? stepKey(legacy) : null, passedIds: [...new Set([...passedIds, ...before.map((s) => String(s.id))])] };
}

function firstStepAfter(steps, anchor, passedIds) {
  const passed = new Set(passedIds);
  return steps.find((s) => !passed.has(String(s.id)) && (!anchor || keyAfter(stepKey(s), anchor))) || null;
}

function nextSequenceStep(enrollment, steps) {
  const { anchor, passedIds } = sequenceCursor(enrollment, steps);
  return firstStepAfter(steps, anchor, passedIds);
}

/**
 * Put an enrollment back one step so that step is sent again, to `email`, on the next tick (owner 2026-11-05: a
 * hard-bounced call-captured address is retried once at the other spelling the call settled; the webhook does this in
 * its own transaction). Allowed ONLY when `stepId` is the last step the enrollment passed (its cursor anchor), so
 * nothing later was sent and the step goes out exactly once more: the tick's next step is then `stepId` again, and
 * advanceEnrollment moves past it as for any send. The passed set loses `stepId`; the anchor falls back to the
 * previous passed step (null = none, which the legacy reading of current_step resolves to the same place). A completed
 * enrollment becomes active again. Fenced on the cursor the caller saw (current_step, last passed step id), so a tick
 * that advanced it first makes this a no-op. `metadata` is merged into the same write (retry provenance). The caller holds the
 * customer's prep-send lock, so no tick can be mid-send on this enrollment. Returns true when the enrollment was rewound.
 */
async function rewindEnrollmentToStep({ enrollment, stepId, email, metadata = {} }, client = db) {
  const steps = await enabledSequenceSteps(enrollment.template_key, client);
  const step = steps.find((s) => String(s.id) === String(stepId));
  if (!step) return false;
  const { anchor, passedIds } = sequenceCursor(enrollment, steps);
  if (!anchor || Number(anchor[0]) !== Number(step.step_order) || String(anchor[1]) !== String(step.id)) return false;
  const remaining = passedIds.filter((id) => id !== String(step.id));
  const prior = steps.filter((s) => remaining.includes(String(s.id)) && keyAfter(stepKey(step), stepKey(s))).pop() || null;
  const cursor = {
    ...metadata,
    passed_step_order: prior ? Number(prior.step_order) : null,
    passed_step_id: prior ? String(prior.id) : null,
    passed_step_ids: remaining,
  };
  const priorPassedId = String(enrollmentMetadata(enrollment).passed_step_id ?? '');
  const updated = await client('automation_enrollments')
    .where({ id: enrollment.id, current_step: enrollment.current_step })
    .whereIn('status', ['active', 'completed'])
    .whereRaw("COALESCE(metadata->>'passed_step_id', '') = ?", [priorPassedId])
    .update({
      status: 'active',
      email,
      current_step: steps.indexOf(step),
      next_send_at: new Date(),
      completed_at: null,
      metadata: client.raw("COALESCE(metadata, '{}'::jsonb) || ?::jsonb", [JSON.stringify(cursor)]),
      updated_at: new Date(),
    });
  return Number(updated) === 1;
}

/**
 * Send one step for an enrollment. Advances the cursor on success,
 * marks the enrollment complete if it was the last step, or failed
 * if SendGrid rejects.
 */
// Treatment-sequence templates whose FIRST enabled step carries the prep
// guide. When that step actually sends, the enrolled customer's token-bearing
// visit rows (minted by the appointment tagger at enroll time) get their
// prep_sent_at confirmed-delivery stamp — the tracker's prep link gates on
// it. Fail-soft: a stamp hiccup never fails a step that already sent.
const PREP_TEMPLATE_BY_SEQUENCE_KEY = Object.freeze({
  bed_bug: 'prep.bed_bug',
  cockroach: 'prep.cockroach',
  flea: 'prep.flea',
});

async function stampPrepSentForSequence(enrollment, step, steps) {
  const prepKey = PREP_TEMPLATE_BY_SEQUENCE_KEY[enrollment.template_key];
  if (!prepKey || !enrollment.customer_id) return;
  if (!steps.length || step.id !== steps[0].id) return;
  try {
    await db('scheduled_services')
      .where({ customer_id: enrollment.customer_id, prep_template_key: prepKey })
      .whereNotNull('prep_token')
      .whereNull('prep_sent_at')
      .update({ prep_sent_at: db.fn.now() });
  } catch (err) {
    logger.warn(`[automation-runner] prep_sent_at stamp failed for enrollment ${enrollment.id}: ${err.message}`);
  }
}

// A customer-linked step runs under the customer's prep-send lock — the one
// the manual sender, the composer's prep-link text and the executor's prep
// step hold while they deliver and settle (prep-guide-sender
// settleHeldEnrollment advances the cursor). Without it a settle can land
// between this read and the send, so the step goes out twice and a later
// failure write marks the advanced enrolment failed (pre-push Codex P1 on
// 2256101b7). Held lease = not this tick: the row stays due and the next
// tick retries. The tick already holds the runner's own lock, so this nests
// on its session (try-lock, never a wait).
async function sendStep(enrollmentId, { testRecipient } = {}) {
  const pre = await db('automation_enrollments').where({ id: enrollmentId }).first();
  if (!pre) throw new Error('enrollment not found');
  if (pre.status !== 'active') throw new Error(`enrollment status is ${pre.status}`);
  // No customer, no settler to race: the row just read is the row.
  if (!pre.customer_id) return sendStepLocked(pre, { testRecipient });
  const outcome = await runExclusive(`prep-send:${pre.customer_id}`, async () => {
    // Re-read under the lock: a row a settle just advanced or finished is
    // not this step any more.
    const enrollment = await db('automation_enrollments').where({ id: enrollmentId }).first();
    if (!enrollment) throw new Error('enrollment not found');
    if (enrollment.status !== 'active') throw new Error(`enrollment status is ${enrollment.status}`);
    // …and still due: a settle that advanced it since the tick's pick
    // scheduled the follow-up from its own delay — that step is not sent
    // now. An explicit test send ignores the schedule as it always did.
    if (!testRecipient && enrollment.next_send_at && new Date(enrollment.next_send_at).getTime() > Date.now()) {
      return { sent: false, skipped: true, reason: 'not_due' };
    }
    return sendStepLocked(enrollment, { testRecipient });
  }, { recordHealth: false, waitForSlot: false });
  if (wasLockSkipped(outcome)) {
    logger.info(`[automation-runner] enrollment ${enrollmentId} skipped this tick: customer prep lock ${outcome.reason}`);
    return { sent: false, skipped: true, reason: outcome.reason };
  }
  return outcome;
}

const EMPTY_CONSULTATION_BLOCK = { html: '', text: '' };

// The enrolling lead id stamped by enrollCustomer's `context.leadId`
// (automation_enrollments.metadata jsonb). node-pg parses jsonb columns to
// plain objects, but a defensive string-parse matches the rest of this
// codebase's metadata readers (e.g. inspection-public.js's
// latestProvenance) in case a caller ever hands this a raw driver row.
function enrollmentLeadId(enrollment) {
  const meta = enrollment?.metadata;
  if (!meta) return null;
  const obj = typeof meta === 'string' ? (() => { try { return JSON.parse(meta); } catch { return null; } })() : meta;
  return obj?.lead_id || null;
}

// Only bothers building the consultation block when the step's own body
// actually carries a placeholder for it — every other template/step skips
// the lead lookup and availability query entirely. Never throws: a lead id
// with no eligible lead, or any downstream error, is buildConsultationEmailBlock's
// own fail-closed '' — this wrapper's only job is the cheap skip.
async function resolveConsultationBlock(step, enrollment, recipient) {
  const body = `${step.html_body || ''}${step.text_body || ''}`;
  // Same whitespace-tolerant shape the renderer replaces (Codex #4813 r4
  // P2) — `{{ consultation_booking }}` must build the block too.
  if (!CONSULTATION_PLACEHOLDER_RE.test(body)) return EMPTY_CONSULTATION_BLOCK;
  const leadId = enrollmentLeadId(enrollment);
  if (!leadId) return EMPTY_CONSULTATION_BLOCK;
  const { buildConsultationEmailBlock } = require('./lead-consultation-email-block');
  // The ACTUAL recipient rides along (testRecipient || enrollment.email —
  // the address the mail goes to, pre-push audit P1): the block mints a
  // bearer link only when that address is the lead's OWN email, so an
  // operator test-send to another inbox gets the block empty.
  return buildConsultationEmailBlock({ leadId, recipientEmail: recipient });
}

// The address a step goes to: the enrollment's, unless it is the slot-1
// on-location contact's and that contact has turned their email off since
// enqueue (contact-notification-prefs.js rerouteForContactEmailOptOut) —
// then the account holder's, or a blocked send + cancelled enrollment when
// the holder has none. Test sends are never re-pointed.
async function stepRecipientAfterContactOptOut(enrollment, step, testRecipient) {
  const recipient = testRecipient || enrollment.email;
  if (testRecipient || !enrollment.customer_id) return { recipient };
  // Whose address the enrollment carries is the enqueue's stamp
  // (metadata.recipient_role), never inferred from the address (codex
  // #6363 r10 P1): an enrollment mailing a third party keeps its address.
  const reroute = await require('./contact-notification-prefs')
    .rerouteForContactEmailOptOut(enrollment.customer_id, recipient, { recipientRole: enrollment.metadata?.recipient_role || null });
  if (!reroute.rerouted) return { recipient };
  if (reroute.email) return { recipient: reroute.email };
  const sendRow = await db('automation_step_sends').insert({
    enrollment_id: enrollment.id, step_id: step.id, step_order: step.step_order, email: recipient, status: 'queued',
  }).returning('*').then((rows) => rows[0]);
  const blocked = await blockSendAndCancelEnrollment({ enrollment, sendId: sendRow.id,
    reason: 'The on-location contact turned email off and the account holder has no email address', cancelReason: 'email_suppressed' });
  return { blocked };
}

// The SAME contact recheck again at the FINAL provider boundary (codex #6363
// r30 P2): stepRecipientAfterContactOptOut runs before the render, and a
// contact who turns email off, or whom the holder removes, during the
// delivery checks and SendGrid's own request preparation would still be
// mailed. sendOne runs this after every one of its awaits, immediately
// before the request; a changed answer throws CONTACT_RECIPIENT_CHANGED,
// which sendStepLocked turns into a held step (nothing sent). An unreadable
// row propagates the same way as the early check's. null for a test send or
// an enrollment with no customer (nothing to re-resolve). The payment-failed
// step rides the billing authority's own boundary check instead.
const CONTACT_RECIPIENT_CHANGED = 'CONTACT_RECIPIENT_CHANGED';
const RETRY_STOPPED = 'CALL_SPELLING_RETRY_STOPPED';
const PARTNER_HOLD_BLOCKED = 'PARTNER_REFERRAL_COMMS_HOLD';
const PARTNER_HOLD_UNAVAILABLE = 'PARTNER_REFERRAL_HOLD_UNAVAILABLE';
function contactRecipientBoundaryCheck(enrollment, recipient, testRecipient, templateKey = null) {
  const needsPartnerCheck = !testRecipient && (templateKey === 'new_lead' || templateKey === 'estimate_sent');
  if (testRecipient || (!enrollment.customer_id && !needsPartnerCheck)) return null;
  return async () => {
    if (needsPartnerCheck) {
      const partnerHold = await checkPartnerReferralForDelivery(enrollment, recipient);
      if (partnerHold.unavailable) {
        throw Object.assign(new Error('Partner referral consent check unavailable at provider boundary'), {
          code: PARTNER_HOLD_UNAVAILABLE, providerBoundaryBlocked: true,
        });
      }
      if (partnerHold.held) {
        throw Object.assign(new Error('Partner-referred lead requires direct homeowner opt-in before automated email'), {
          code: PARTNER_HOLD_BLOCKED, providerBoundaryBlocked: true,
        });
      }
    }
    if (!enrollment.customer_id) return { ok: true };
    // The retry verdict again at the true provider boundary (a gate unset, a claim settled, an email changed by hand, or an
    // address claimed while the request was prepared).
    const retryVerdict = await retryStopVerdict(enrollment, recipient);
    if (retryVerdict) {
      throw Object.assign(new Error('the retry to the call-settled other spelling was stopped before the provider handoff'), {
        code: RETRY_STOPPED, retryVerdict, providerBoundaryBlocked: true,
      });
    }
    const again = await require('./contact-notification-prefs')
      .rerouteForContactEmailOptOut(enrollment.customer_id, recipient, { recipientRole: enrollment.metadata?.recipient_role || null });
    if (again.rerouted) {
      throw Object.assign(new Error('the on-location contact\'s address or email choice changed before the provider handoff'), {
        code: CONTACT_RECIPIENT_CHANGED, providerBoundaryBlocked: true,
      });
    }
    return { ok: true };
  };
}

// A non-billing step's provider request under that check. A step held there
// sent nothing: its queued row goes and the step stays due — the next tick
// re-resolves it (the holder, or a blocked send when the holder has no
// address). Every other failure is the caller's as before.
async function dispatchUnderContactBoundary({ dispatch, enrollment, templateKey = null, step, recipient, testRecipient, sendId }) {
  try {
    return await dispatch(contactRecipientBoundaryCheck(enrollment, recipient, testRecipient, templateKey));
  } catch (err) {
    if (err.code === PARTNER_HOLD_UNAVAILABLE) {
      return deferPaymentFailedForHold({
        enrollment,
        sendId,
        reason: 'Partner referral consent check unavailable; email deferred',
      });
    }
    if (err.code === PARTNER_HOLD_BLOCKED) {
      return blockSendAndCancelEnrollment({
        enrollment,
        sendId,
        reason: 'Partner-referred lead requires direct homeowner opt-in before automated email',
        cancelReason: `${templateKey || 'automation'}_partner_referral_hold`,
      });
    }
    if (err.code === RETRY_STOPPED) {
      const stopped = await blockStoppedRetry({ enrollment, sendId, recipient, verdict: err.retryVerdict });
      if (stopped) return stopped;
      // The live state says go after all (a delivery committed the claim meanwhile): nothing was sent, the step stays due.
      await db('automation_step_sends').where({ id: sendId }).del();
      return { sent: false, deferred: true, reason: err.message };
    }
    if (err.code !== CONTACT_RECIPIENT_CHANGED) throw err;
    logger.info(`[automation-runner] enrollment ${enrollment.id} step ${step.step_order} held at the provider boundary: ${err.message}`);
    await db('automation_step_sends').where({ id: sendId }).del();
    return { sent: false, deferred: true, reason: err.message };
  }
}

// A provider failure of the BOUND call-spelling retry send (not a bounce: the request itself failed) settles its claim
// `failed` / `send_failed` through the send id, so the once-only claim never sits `resending` on a send that cannot deliver. The
// enrollment is left as the runner leaves any failed send (below). Provenance enrollments only; settleClaim never throws.
async function failBoundRetrySend(enrollment, sendRow) {
  if (!enrollmentMetadata(enrollment).spelling_retry_email) return;
  await require('./call-email-spelling-retry').settleClaim(
    { customerId: enrollment.customer_id, channel: 'automation', sendId: sendRow.id },
    { status: 'failed', reason: 'send_failed' },
  );
}

// The queued automation_step_sends row for one step. The rewound retry step is bound to its claim by this very row, in the
// transaction that creates it (call-email-spelling-retry.js bindAutomationRetrySend): only provenance enrollments take that
// path, every other send inserts as before.
async function insertStepSend({ enrollment, step, recipient, testRecipient }) {
  const queued = (conn) => conn('automation_step_sends').insert({
    enrollment_id: enrollment.id,
    step_id: step.id,
    step_order: step.step_order,
    email: recipient,
    status: 'queued',
  }).returning('*').then((rows) => rows[0]);
  if (testRecipient) return queued(db);
  // The rewound step's retry send was already handed to the provider and the cursor never moved past it (the durable episode marker
  // names the step, settlement or not): it is NOT dispatched again, the cursor only moves.
  const handedOff = await require('./call-email-spelling-retry').handedOffRetrySend({ enrollment, step });
  if (handedOff) return Object.assign(handedOff, { retryHandedOff: true });
  if (!enrollmentMetadata(enrollment).spelling_retry_email) return queued(db);
  return db.transaction(async (trx) => {
    const row = await queued(trx);
    const bind = await require('./call-email-spelling-retry').bindAutomationRetrySend({ enrollment, step, sendId: row.id, recipient }, trx);
    // The originating retry step whose bind failed must NOT be dispatched (automationDeliveryBlock stops it): fail closed.
    if (bind === 'refused') return Object.assign(row, { retryNotBound: true });
    // The bound retry send also carries its own id to SendGrid (custom arg), so its delivery event is found even when it beats
    // the post-send save of the message id. Only this send: every other automation send is dispatched exactly as before.
    return bind === 'bound' ? Object.assign(row, { retryBound: true }) : row;
  });
}

// The bound retry send's own id as a SendGrid custom arg (see insertStepSend); every other send adds nothing.
const retrySendCustomArgs = (sendRow) => (sendRow.retryBound
  ? { customArgs: { [require('./call-email-spelling-retry').SEND_ID_ARG]: sendRow.id } } : {});
// A bound retry send's delivery / bounce event can land before the post-send save: its status is then kept, never rewound to 'sent'.
const sentStatusFor = (sendRow) => (sendRow.retryBound
  ? db.raw("CASE WHEN status IN ('queued', 'dispatching') THEN 'sent' ELSE status END") : 'sent');

// ── The bound retry send's outcome can be ambiguous (round 14 P1) ───────────────────────────────────────────────────────────
// The classifier is the codebase's own (transactional-email-provider-retry.js): a send is DEFINITELY not delivered only when the
// request never left (no handoff started: the pre-send checks failed or the provider boundary stopped it, SendGrid not configured)
// or SendGrid answered with a definite rejection (sendgrid.isDefiniteRejection: 400 401 403 404 405 413 415 422 429). Everything
// else is ambiguous, because SendGrid may hold the message despite the lost response: a timeout or network error once the request
// left, any other status (5xx, 408), and any failure AFTER sendOne returned (the provider accepted it; our save failed).
const markHandoffStarted = (handoff, check) => async (...args) => {
  const result = await check(...args);
  handoff.started = true; // the provider boundary passed: the request goes out next
  return result;
};
function retryOutcomeAmbiguous(handoff, err) {
  if (handoff.accepted) return true;
  if (!handoff.started) return false;
  const neverSent = err?.annualOfferWithheld || err?.annualOfferGuardFailed || err?.providerBoundaryBlocked
    || err?.code === 'SENDGRID_NOT_CONFIGURED';
  return !neverSent && !sendgrid.isDefiniteRejection(err);
}
// Written before the bound retry send's request, so a crash or a failed save after the provider took it still leaves the mark
// that it was handed off (handedOffRetrySend). Only the bound send; the deferral paths delete the row and nothing was sent.
async function markRetryDispatching(sendRow) {
  if (!sendRow.retryBound) return;
  await db('automation_step_sends').where({ id: sendRow.id, status: 'queued' }).update({ status: 'dispatching', updated_at: new Date() });
}
// The step counts as sent: move the cursor past it exactly as a recorded send does.
async function completeHandedOffRetry(enrollment, step) {
  const steps = await enabledSequenceSteps(enrollment.template_key);
  await stampPrepSentForSequence(enrollment, step, steps);
  return advanceEnrollment(enrollment, steps, step);
}
// An ambiguous outcome is NOT a failed send. The claim stays `resending` and nothing is cancelled or sent again: the row is marked
// sent (with the message id when the provider returned it), the enrollment moves past the step, and the signed delivery event
// settles the claim through the row's custom arg (delivered: commit; bounced: failed). When no event ever comes, the claim's 72 h
// window (CLAIM_STALE_MS) ends it. Each write is best effort: a failure here leaves the row `dispatching`, and the next tick finds
// it (handedOffRetrySend) and only moves the cursor.
async function settleAmbiguousRetrySend({ enrollment, step, sendRow, err, handoff }) {
  logger.warn(`[automation-runner] retry send ${sendRow.id} outcome unknown (${handoff.accepted ? 'accepted, save failed' : (err.status || err.name || 'no status')}); left for the delivery webhook`);
  const messageId = handoff.accepted?.messageId || null;
  const writes = [...(messageId ? [{ sendgrid_message_id: messageId }, { sendgrid_message_id: messageId }] : []), {}];
  for (const extra of writes) {
    try {
      await db('automation_step_sends').where({ id: sendRow.id }).update({ status: sentStatusFor(sendRow), sent_at: new Date(), updated_at: new Date(), ...extra });
      break;
    } catch (writeErr) {
      logger.warn(`[automation-runner] retry send ${sendRow.id} could not be marked sent: ${writeErr.message}`);
    }
  }
  try {
    return await completeHandedOffRetry(enrollment, step);
  } catch (advanceErr) {
    logger.warn(`[automation-runner] retry send ${sendRow.id} handed off but the enrollment was not advanced: ${advanceErr.message}`);
    return { sent: true, ambiguous: true };
  }
}

async function resolveTrackedNewLeadStep({ template, step, enrollment, sendId, recipient, testRecipient }) {
  if (!isNewLeadDripStep(template.key, step)) return null;
  if (require('../config/feature-gates').newLeadDripExtendedLive?.() !== true) return null;
  const leadId = enrollment ? enrollmentLeadId(enrollment) : null;
  let lead = null;
  if (leadId) {
    try {
      lead = await db('leads')
        .where({ id: leadId })
        .whereNull('deleted_at')
        .first('id', 'email', 'phone', 'customer_id', 'status', 'converted_at', 'deleted_at', 'service_interest', 'service_key', 'extracted_data');
    } catch (err) {
      logger.warn(`[automation-runner] new_lead track lead read failed enrollment=${enrollment.id}: ${(err && (err.code || err.name)) || 'error'}`);
      return { defer: true, reason: 'The lead track lookup failed; email deferred' };
    }
  }
  const hot = enrollment ? enrollmentMetadata(enrollment).hot_click : null;
  const isHotClickNudge = Boolean(!testRecipient && hot && !hot.nudge_sent_at);
  const { renderTrackedNewLeadStep } = require('./new-lead-drip-tracks');
  const rendered = await renderTrackedNewLeadStep({
    step,
    lead,
    enrollment,
    sendId,
    recipientEmail: recipient,
    isHotClickNudge,
    hotClickCtaKind: hot?.cta_kind || 'quote',
    trackClicks: !testRecipient,
  });
  return { ...rendered, hotClickId: isHotClickNudge ? (hot.id || null) : null };
}

async function markHotClickNudgeSent(enrollmentId, hotClickId) {
  if (!hotClickId) return;
  const now = new Date();
  try {
    await db('new_lead_drip_hot_clicks')
      .where({ id: hotClickId })
      .whereNull('nudge_sent_at')
      .update({ nudge_sent_at: now, updated_at: now });
    await db('automation_enrollments')
      .where({ id: enrollmentId })
      .update({
        metadata: db.raw(
          "jsonb_set(COALESCE(metadata, '{}'::jsonb), '{hot_click,nudge_sent_at}', to_jsonb(?::text), true)",
          [now.toISOString()],
        ),
        updated_at: now,
      });
  } catch (err) {
    logger.warn(`[automation-runner] hot-click nudge stamp failed enrollment=${enrollmentId}: ${(err && (err.code || err.name)) || 'error'}`);
  }
}

function buildStepRenderInput({ template, step, personal, asmGroupId, consultationBlock, nudge, trackedStep, defaultSubject }) {
  const effectiveSubject = trackedStep ? substitute(trackedStep.subject, personal) : defaultSubject;
  const { html, text } = renderAutomationStepContent({
    template,
    htmlBody: trackedStep ? trackedStep.htmlBody : nudgeBody(step.html_body, nudge.decision, true),
    textBody: trackedStep ? trackedStep.textBody : nudgeBody(step.text_body, nudge.decision, false),
    previewText: trackedStep ? trackedStep.previewText : nudgePreviewLine(step.preview_text, nudge.decision),
    customer: personal,
    asmGroupId,
    consultationHtml: consultationBlock.html,
    consultationText: consultationBlock.text,
  });
  return { effectiveSubject, html, text };
}

async function prepareStepRender({ template, step, enrollment, sendId, recipient, testRecipient, personal, asmGroupId, consultationBlock, nudge, defaultSubject }) {
  const trackedStep = await resolveTrackedNewLeadStep({
    template, step, enrollment, sendId, recipient, testRecipient,
  });
  if (trackedStep?.defer) {
    return { deferred: await deferPaymentFailedForHold({ enrollment, sendId, reason: trackedStep.reason }) };
  }
  const rendered = buildStepRenderInput({
    template, step, personal, asmGroupId, consultationBlock, nudge, trackedStep, defaultSubject,
  });
  return { trackedStep, ...rendered };
}

async function finalizeSentStep({ enrollment, steps, step, trackedStep }) {
  await stampPrepSentForSequence(enrollment, step, steps);
  const advanced = await advanceEnrollment(enrollment, steps, step);
  if (trackedStep && trackedStep.hotClickId) {
    await markHotClickNudgeSent(enrollment.id, trackedStep.hotClickId);
  }
  return advanced;
}

async function sendStepLocked(enrollment, { testRecipient } = {}) {
  const enrollmentId = enrollment.id;
  const template = await db('automation_templates').where({ key: enrollment.template_key }).first();
  if (!template) throw new Error('template missing');

  const steps = await enabledSequenceSteps(enrollment.template_key);

  const step = nextSequenceStep(enrollment, steps);
  if (!step) {
    // No step left after the last one passed — treat as completed.
    await db('automation_enrollments').where({ id: enrollmentId }).update({
      status: 'completed', completed_at: new Date(), next_send_at: null, updated_at: new Date(),
    });
    return { done: true };
  }
  if (!step.html_body && !step.text_body) {
    // Empty step — skip and advance.
    return advanceEnrollment(enrollment, steps, step);
  }

  const personal = {
    first_name: enrollment.first_name || '',
    last_name: enrollment.last_name || '',
    email: enrollment.email,
  };

  const subject = substitute(step.subject || `(${template.name})`, personal);
  const asmGroupId = automationAsmGroupId(template);
  const fromEmail = normalizeAutomationFromEmail(step.from_email);
  // Dispatch-time recheck (codex #6363 r7 P1): an enrollment addressed to
  // the slot-1 on-location contact follows that contact's email switch — off
  // since enqueue means the step goes to the account holder, or is blocked
  // when the holder has no address. Test sends are never re-pointed.
  const routed = await stepRecipientAfterContactOptOut(enrollment, step, testRecipient);
  if (routed.blocked) return routed.blocked;
  const { recipient } = routed;
  const consultationBlock = await resolveConsultationBlock(step, enrollment, recipient);

  const billingSend = template.key === 'payment_failed' && !!enrollment.customer_id && !testRecipient;
  // Collections DISPUTE hold: read BEFORE the step-send row is inserted, so a held step leaves no
  // row at all (sendPaymentFailedThroughBillingAuthority re-checks under the authority's locks).
  if (billingSend) {
    const upFront = await require('./collections/collection-hold').messagingHeldByCollectionHold(enrollment.customer_id);
    if (upFront.held) {
      return deferPaymentFailedForHold({ enrollment, reason: upFront.reason === 'lookup_failed'
        ? 'The collections dispute-hold lookup failed; payment-failed email deferred'
        : 'Customer has an active collections dispute hold; payment-failed email deferred' });
    }
  }

  const sendRow = await insertStepSend({ enrollment, step, recipient, testRecipient });
  const nudge = { decision: await testSendNudgeDecision(template.key, testRecipient) };

  const deliveryBlock = await automationDeliveryBlock({ enrollment, template, recipient,
    sendId: sendRow.id, testRecipient, billingSend, retryNotBound: sendRow.retryNotBound,
    handedOffStep: sendRow.retryHandedOff ? step : null, step, nudge });
  if (deliveryBlock) return deliveryBlock;

  // Under GATE_NEW_LEAD_DRIP_EXTENDED, gate-controlled new_lead Steps 1-4 render
  // service-matched 3-track copy with live quarterly pest pricing, dual tracked CTA
  // buttons, safe Close-my-file links (Days 5-21), and +24h hot-click follow-ups.
  // Rendered once delivery is allowed, so a referral_nudge is worded from the decision the delivery check just read.
  const prepared = await prepareStepRender({
    template, step, enrollment, sendId: sendRow.id, recipient, testRecipient,
    personal, asmGroupId, consultationBlock, nudge, defaultSubject: subject,
  });
  if (prepared.deferred) return prepared.deferred;
  const { trackedStep, effectiveSubject, html, text } = prepared;

  const handoff = { started: false, accepted: null };
  const dispatch = (providerBoundaryCheck) => sendgrid.sendOne({
    to: recipient,
    fromEmail,
    fromName: step.from_name,
    replyTo: step.reply_to,
    subject: testRecipient ? `[TEST] ${effectiveSubject}` : effectiveSubject,
    html: html || undefined,
    text: text || undefined,
    categories: ['automation', `template_${template.key}`, `step_${step.step_order}`],
    asmGroupId,
    ...retrySendCustomArgs(sendRow),
    ...(providerBoundaryCheck ? { providerBoundaryCheck: sendRow.retryBound ? markHandoffStarted(handoff, providerBoundaryCheck) : providerBoundaryCheck } : {}),
  });
  try {
    await markRetryDispatching(sendRow);
    const res = billingSend
      ? await sendPaymentFailedThroughBillingAuthority({ enrollment, template, recipient, sendId: sendRow.id, dispatch })
      : await dispatchUnderContactBoundary({ dispatch, enrollment, templateKey: template.key, step, recipient, testRecipient, sendId: sendRow.id });
    if (res?.sent === false) return res;
    handoff.accepted = res;

    await db('automation_step_sends').where({ id: sendRow.id }).update({
      // A bound retry send's delivery / bounce event can land before this save: its status is then kept, never rewound to 'sent'.
      status: sentStatusFor(sendRow),
      sendgrid_message_id: res.messageId,
      sent_at: new Date(),
      updated_at: new Date(),
    });

    // For test sends we don't advance the enrollment — only real sends do.
    if (testRecipient) return { sent: true, messageId: res.messageId, test: true };

    return finalizeSentStep({ enrollment, steps, step, trackedStep });
  } catch (err) {
    return settleFailedSend({ enrollment, step, sendRow, err, testRecipient, handoff });
  }
}

// What a thrown sendStepLocked dispatch leaves behind. Every send but the BOUND call-spelling retry: the row fails and the
// enrollment stops, as ever. The bound retry send is classified first (retryOutcomeAmbiguous): a definite non-delivery fails as
// before; an AMBIGUOUS outcome is not a failure (settleAmbiguousRetrySend).
async function settleFailedSend({ enrollment, step, sendRow, err, testRecipient, handoff }) {
  logger.error(`[automation-runner] send failed enrollment=${enrollment.id} step=${step.step_order}: ${err.message}`);
  if (!testRecipient && sendRow.retryBound && retryOutcomeAmbiguous(handoff, err)) {
    return settleAmbiguousRetrySend({ enrollment, step, sendRow, err, handoff });
  }
  await db('automation_step_sends').where({ id: sendRow.id }).update({
    status: 'failed',
    failure_reason: err.message.slice(0, 500),
    updated_at: new Date(),
  });
  if (testRecipient) throw err;
  await failBoundRetrySend(enrollment, sendRow);

  // Mark enrollment failed so it stops retrying. Operator can re-enroll
  // later. Fenced on the step this attempt was for.
  await db('automation_enrollments').where({ id: enrollment.id, current_step: enrollment.current_step }).update({
    status: 'failed', next_send_at: null, updated_at: new Date(),
  });
  return { sent: false, error: err.message };
}

// Moves an enrolment past a step: the one it just delivered or skipped (the
// runner passes it), or, when the caller names none (prep-guide-sender's
// settleHeldEnrollment after a manual prep delivery), the step it was due to
// send next. The next step is scheduled from its own delay, or the enrolment
// completes when none remain. Fenced on the cursor the caller saw (current_step
// and the last passed step id), so two settlers of one step (the tick and a
// manual / composer prep delivery) cannot advance it twice. Steps are loaded
// when the caller has none.
// The cursor write for a passed step. It also ends the call-spelling retry EPISODE when that step is the one the episode re-queued
// (metadata.spelling_retry_step, call-email-spelling-retry.js): the marker lives until the cursor moves past its step, never longer.
function cursorMetadataSql(cursor, passed) {
  const marker = require('./call-email-spelling-retry').RETRY_STEP_KEY;
  return db.raw(
    `CASE WHEN COALESCE(metadata->'${marker}'->>'step_id', '') = ?
          THEN (COALESCE(metadata, '{}'::jsonb) || ?::jsonb) - '${marker}'
          ELSE COALESCE(metadata, '{}'::jsonb) || ?::jsonb END`,
    [String(passed.id), JSON.stringify(cursor), JSON.stringify(cursor)],
  );
}

async function advanceEnrollment(enrollment, steps = null, passedStep = null) {
  if (!steps) steps = await enabledSequenceSteps(enrollment.template_key);
  const { passedIds } = sequenceCursor(enrollment, steps);
  const passed = passedStep || nextSequenceStep(enrollment, steps);
  const next = passed ? firstStepAfter(steps, stepKey(passed), [...passedIds, String(passed.id)]) : null;
  const priorPassedId = String(enrollmentMetadata(enrollment).passed_step_id ?? '');
  const cursor = passed ? {
    passed_step_order: Number(passed.step_order),
    passed_step_id: String(passed.id),
    passed_step_ids: [...new Set([...passedIds, String(passed.id)])],
  } : null;
  const write = (patch) => db('automation_enrollments')
    .where({ id: enrollment.id, current_step: enrollment.current_step })
    .whereRaw("COALESCE(metadata->>'passed_step_id', '') = ?", [priorPassedId])
    .update({
      ...patch,
      ...(cursor ? { metadata: cursorMetadataSql(cursor, passed) } : {}),
      last_sent_at: new Date(),
      updated_at: new Date(),
    });
  if (!next) {
    await write({ status: 'completed', completed_at: new Date(), next_send_at: null, current_step: steps.length });
    return { sent: true, done: true };
  }
  const nextSendAt = new Date(Date.now() + (next.delay_hours || 0) * 3600 * 1000);
  await write({ current_step: steps.indexOf(next), next_send_at: nextSendAt });
  return { sent: true, done: false, nextSendAt };
}

/**
 * Scheduler tick — process all enrollments whose next step is due.
 */
async function processDueSteps() {
  if (!sendgrid.isConfigured()) return { processed: 0, reason: 'sendgrid not configured' };

  // Enabled templates only: toggling an automation off in the Automations tab
  // must HOLD its in-flight enrollments immediately, not just block new ones.
  // next_send_at stays in the past, so re-enabling resumes on the next tick.
  // (Operator test-sends bypass this on purpose — testSequence renders and
  // sends directly, so a disabled sequence can be proofed before enabling.)
  const due = await db('automation_enrollments as e')
    .join('automation_templates as t', 't.key', 'e.template_key')
    .where('e.status', 'active')
    .where('t.enabled', true)
    .where('e.next_send_at', '<=', new Date())
    // A payment-failed enrollment for a customer under an active collections dispute hold is a
    // wait: it stays out of the page (never starving unrelated automations) and is picked up on
    // the first tick after the release. The step itself re-checks the hold (fail closed).
    .where((q) => q.whereNot('e.template_key', 'payment_failed')
      .orWhereNotExists(function heldPaymentFailed() {
        require('./collections/collection-hold').collectionHoldExistsSql(this, 'e.customer_id');
      }))
    .orderBy('e.next_send_at', 'asc')
    .limit(50)
    .select('e.id');

  if (!due.length) return { processed: 0 };

  logger.info(`[automation-runner] ${due.length} enrollment(s) due`);
  let processed = 0;
  for (const row of due) {
    try {
      await sendStep(row.id);
      processed++;
    } catch (err) {
      logger.error(`[automation-runner] enrollment ${row.id} step failed: ${err.message}`);
    }
  }
  return { processed };
}

/**
 * Test-send the entire sequence to one address, ignoring delays. Each step
 * fires immediately, ~1s apart, prefixed [TEST]. Does not advance or
 * persist an enrollment.
 */
async function testSequence({ templateKey, toEmail }) {
  const template = await db('automation_templates').where({ key: templateKey }).first();
  if (!template) throw new Error('template not found');
  const steps = await enabledSequenceSteps(templateKey);
  if (!steps.length) throw new Error('no steps to send');

  const asmGroupId = automationAsmGroupId(template);

  const fake = { first_name: 'Test', last_name: 'User', email: toEmail };
  const results = [];
  const nudgeDecision = await memberlessNudgeDecision(templateKey);

  for (const step of steps) {
    if (!step.html_body && !step.text_body) { results.push({ step: step.step_order, skipped: 'empty' }); continue; }
    try {
      const trackedStep = await resolveTrackedNewLeadStep({
        template, step, enrollment: null, sendId: null, recipient: toEmail, testRecipient: toEmail,
      });
      const rendered = buildStepRenderInput({
        template,
        step,
        personal: fake,
        asmGroupId,
        consultationBlock: { html: '', text: '' },
        nudge: { decision: nudgeDecision },
        trackedStep,
        defaultSubject: substitute(step.subject || template.name, fake),
      });
      const res = await sendgrid.sendOne({
        to: toEmail,
        fromEmail: normalizeAutomationFromEmail(step.from_email),
        fromName: step.from_name,
        replyTo: step.reply_to,
        subject: `[TEST step ${step.step_order}] ${rendered.effectiveSubject}`,
        html: rendered.html || undefined,
        text: rendered.text || undefined,
        categories: ['automation_test', `template_${template.key}`],
        asmGroupId,
      });
      results.push({ step: step.step_order, sent: true, messageId: res.messageId });
    } catch (err) {
      results.push({ step: step.step_order, sent: false, error: err.message });
    }
  }
  return { template: template.key, to: toEmail, results };
}

module.exports = {
  hasLocalContent,
  enrollCustomer,
  sendStep,
  advanceEnrollment,
  rewindEnrollmentToStep,
  nextSequenceStep,
  processDueSteps,
  testSequence,
  substitute,
  normalizeAutomationFromEmail,
  automationAsmGroupId,
  renderAutomationStepContent,
  automationSuppressionGroupKey,
  automationSuppressionMatches,
  activeAutomationSuppressionFor,
  requiresTermiteBond,
  memberlessNudgeDecision,
  nudgeBody,
  nudgePreviewLine,
  _private: { automationDeliveryBlock, dispatchUnderContactBoundary },
};
