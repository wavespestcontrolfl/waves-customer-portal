/**
 * Texting a visit's customer from the technician's own line: the send path
 * routes/tech-line.js serves (/sms, /set-text) and the "Waves Tech" voice
 * line uses for set texts (services/voice-agent/tech-voice-conversation.js).
 * One path, so both get the same visit scope, line, open-visit check,
 * duplicate claim, human-reply lifecycle and provider-outcome handling.
 *
 * `actor` is { techRole, technicianId }: an authenticated request satisfies
 * it, and the voice line passes a technician actor (never admin scope).
 * Results are the { status, json } the routes answer with.
 */
const db = require('../models/db');
const logger = require('./logger');
const featureGates = require('../config/feature-gates');
const { techLineContext, TEXT_CARD_TYPE } = require('./tech-line');
const { technicianVisitRowInScope } = require('./technician-visit-scope');
const { sendCustomerMessage } = require('./messaging/send-customer-message');
const { isRealProviderSend, isAmbiguousProviderOutcome } = require('./sms-auto-send');
const { reserveHumanReply, settleHumanReply } = require('./sms-suggest-mode');
const {
  isSetTextKind, isOnSiteSetTextKind, renderSetText, setTextClaimKey, openSetTextVisit,
} = require('./tech-set-texts');
const { resolveVisitContact, isOnSiteSmsBlocked } = require('./onsite-contact');
const { checkOnSiteSmsBodyPolicy } = require('./onsite-contact-comms');
const { lockSmsPhone } = require('../utils/customer-comms-lock');
const TWILIO_NUMBERS = require('../config/twilio-numbers');
const { toE164, isLikelyE164 } = require('../utils/phone');

// An identical tech-line text that already went out to the customer inside
// this window is a double submit (two open PWAs), not a second message. The
// window matches the provider's own retry horizon for an ambiguous outcome
// (classifyProviderFailure's retryAfterMs, 5 minutes): a claim kept for a
// text Twilio may still hold must outlive every retry that horizon allows
// (codex #4072 r19 P2).
const DUPLICATE_TEXT_WINDOW = '5 minutes';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function publicLine(ctx) {
  return { number: ctx.line.number, formatted: ctx.line.formatted, label: ctx.line.label };
}

// The visit's customer, or a { status, error } rejection. Techs reach only
// visits assigned to them; admins any visit.
async function visitCustomer(actor, scheduledServiceId) {
  if (!UUID_RE.test(String(scheduledServiceId || ''))) return { status: 400, error: 'scheduledServiceId is required' };
  const svc = await db('scheduled_services').where({ id: scheduledServiceId }).first('id', 'customer_id', 'technician_id', 'status', 'scheduled_date');
  if (!svc) return { status: 404, error: 'Visit not found' };
  if (!technicianVisitRowInScope(actor, svc)) return { status: 403, error: 'Not assigned to this visit' };
  const customer = await db('customers').where({ id: svc.customer_id }).whereNull('deleted_at').first();
  if (!customer) return { status: 404, error: 'Customer not found' };
  const to = toE164(customer.phone);
  if (!to || !isLikelyE164(to)) return { status: 409, error: 'This customer has no phone on file' };
  // A Waves line or a staff forward number on the customer row is a data
  // error, never a target: dialing it would re-enter /voice with the tech
  // line as caller ID (codex #4072 r1 P1). The SMS provider blocks the same.
  if (TWILIO_NUMBERS.isInternalNumber(to)) return { status: 409, error: 'This customer\'s phone on file is a Waves number — fix it before contacting them' };
  return { target: 'customer', customer, to, visit: svc };
}

async function visitOnSiteContact(actor, scheduledServiceId) {
  if (!UUID_RE.test(String(scheduledServiceId || ''))) return { status: 400, error: 'scheduledServiceId is required' };
  const svc = await db('scheduled_services').where({ id: scheduledServiceId }).first('id', 'customer_id', 'technician_id', 'status', 'scheduled_date');
  if (!svc) return { status: 404, error: 'Visit not found' };
  if (!technicianVisitRowInScope(actor, svc)) return { status: 403, error: 'Not assigned to this visit' };
  let resolved = await resolveVisitContact(db, { scheduledServiceId, target: 'onsite' });
  // Nobody saved yet, but the stop shows a person a call named: reaching them saves them first.
  if (resolved.code === 'ONSITE_CONTACT_NOT_FOUND' && await require('./visit-call-notes').savePersonFromCall(actor, scheduledServiceId)) {
    resolved = await resolveVisitContact(db, { scheduledServiceId, target: 'onsite' });
  }
  if (resolved.error) return { status: resolved.status || 409, error: resolved.error, code: resolved.code };
  return {
    target: 'onsite',
    customer: null,
    to: resolved.phone,
    phoneKey: resolved.phoneKey,
    name: resolved.name,
    role: resolved.role,
    roleLabel: resolved.roleLabel,
    visit: svc,
  };
}

async function visitTarget(actor, scheduledServiceId, targetKind) {
  if (!targetKind || targetKind === 'customer') return visitCustomer(actor, scheduledServiceId);
  if (targetKind === 'onsite') return visitOnSiteContact(actor, scheduledServiceId);
  return { status: 400, error: 'Invalid contact target' };
}

function parseNoticePayload(notice) {
  let p = notice?.payload || null;
  if (typeof p === 'string') {
    try { p = JSON.parse(p); } catch { p = null; }
  }
  return p && typeof p === 'object' ? p : null;
}

const REPLY_CHANGED_ERR = {
  customer: "This customer's phone on file is not the number that texted. Open the visit to text them.",
  onsite: 'The on-site contact on this visit is no longer the number that texted. Open the visit to text them.',
};

const replyChangedRefusal = (kind) => ({ status: 409, error: REPLY_CHANGED_ERR[kind], code: 'REPLY_SENDER_CHANGED' });
const isValidUuid = (v) => UUID_RE.test(String(v));

async function resolveReplyNoticeTarget(actor, noticeId, scheduledServiceId) {
  if (!isValidUuid(noticeId)) return { status: 400, error: 'replyToNoticeId is not a notice id' };
  if (!isValidUuid(scheduledServiceId)) return { status: 400, error: 'scheduledServiceId is required' };
  const svc = await db('scheduled_services').where({ id: scheduledServiceId }).first('id', 'customer_id', 'technician_id', 'status', 'scheduled_date');
  if (!svc) return { status: 404, error: 'Visit not found' };
  if (!technicianVisitRowInScope(actor, svc)) return { status: 403, error: 'Not assigned to this visit' };
  const notice = await db('tech_notifications')
    .where({ id: noticeId, technician_id: actor.technicianId, type: TEXT_CARD_TYPE })
    .first('payload');
  const p = parseNoticePayload(notice);
  const noticeTarget = p && p.reply_target === 'onsite' ? 'onsite' : 'customer';
  if (!p || String(p.reply_visit_id) !== String(scheduledServiceId)) return replyChangedRefusal(noticeTarget);
  // Target is derived strictly from the notice card (never client `target`).
  const target = await visitTarget(actor, scheduledServiceId, noticeTarget);
  if (target.error) return [403, 404].includes(target.status) ? replyChangedRefusal(noticeTarget) : target;
  return toE164(String(p.from)) === target.to ? target : replyChangedRefusal(noticeTarget);
}

// A Reply from a Today text card (TechNoticeFeed) answers that card's sender.
// The card stays until "Got it", and /sms texts the visit customer's phone on
// file as it is NOW, so at send time the card must be this technician's text
// card for this visit, and that phone must still be the number that texted.
// Null = the reply may go; otherwise the refusal the route answers.
async function replyNoticeRefusal(actor, noticeId, target) {
  if (!UUID_RE.test(String(noticeId || ''))) return { status: 400, error: 'replyToNoticeId is not a notice id' };
  const notice = await db('tech_notifications')
    .where({ id: noticeId, technician_id: actor.technicianId, type: TEXT_CARD_TYPE })
    .first('payload');
  let p = notice?.payload || null;
  if (typeof p === 'string') {
    try { p = JSON.parse(p); } catch { p = null; }
  }
  if (p && String(p.reply_visit_id || '') === String(target.visit.id) && toE164(String(p.from || '')) === target.to) return null;
  return { status: 409, error: 'This customer\'s phone on file is not the number that texted. Open the visit to text them.', code: 'REPLY_SENDER_CHANGED' };
}

// The atomic cross-process gate both send routes use: sms_send_claims (the
// table the public estimate route claims through) — a fresh insert, or a
// takeover of a claim older than the window, in ONE statement on the pool.
// No advisory-lock transaction: holding a pooled connection while the send
// or the bridge takes a second one from the same pool wedges every slot
// under a burst (codex #4072 r15 P2); the unique key is the serialization.
async function claimSend(claimKey, window) {
  const claim = await db.raw(
    `INSERT INTO sms_send_claims (claim_key) VALUES (?)
     ON CONFLICT (claim_key) DO UPDATE SET created_at = NOW()
     WHERE sms_send_claims.created_at < NOW() - interval '${window}'
     RETURNING id`,
    [claimKey],
  );
  return (claim?.rows || []).length > 0;
}
// A send that never left must not stay claimed for the window, or the
// tech's real retry silently 409s.
function releaseClaim(claimKey) {
  return db('sms_send_claims').where({ claim_key: claimKey }).del()
    .catch((err) => logger.warn(`[tech-line] claim release failed (${String(err?.code || err?.name || 'error')})`));
}
// AMBIGUOUS provider outcome — the admin composer's rule (GH Codex #3851 r4
// P1): an explicit uncertain result is not a definitive no-send; the
// provider may hold the text. Claims stay held and parked suggestions stay
// parked. Legacy providers fall back to retryable/deferred classification.
// A tech's real text is a first response to any open lead on this phone —
// the same Speed-to-Lead stamp the admin composer makes after a real
// provider send; no watcher stamps manual rows later (codex #4072 r8 P2).
// Fail-soft: SLA bookkeeping never breaks a send that already left.
async function stampTechFirstResponse({ to, technicianId }) {
  try {
    const { stampFirstResponseByContact } = require('./lead-estimate-link');
    await stampFirstResponseByContact({ phone: to, performedBy: `tech:${technicianId}` });
  } catch (stampErr) {
    logger.warn(`[tech-line] first-response stamp failed: ${stampErr.message}`);
  }
}

// The reserve → send → settle → stamp sequence for one text, as the
// { status, json, ambiguous } the handler answers with. Throws for the
// sanitized 500 (an ambiguous throw carries err.providerOutcome).
async function textFromLine({ actor, ctx, target, body, metadata }) {
  // The same human-reply lifecycle the admin composer runs: park the
  // thread's pending suggestions (and back off an autonomous reply mid-
  // send) before Twilio, settle after — so the tech's text counts as the
  // human answer every guard looks for (message_type manual).
  const reply = await reserveHumanReply({
    to: target.to, customerId: target.customer.id, fromNumber: ctx.line.number, body, adminUserId: actor.technicianId,
  });
  if (reply.autoSendInFlight) {
    return { status: 409, json: { error: 'An automatic reply to this customer is being sent right now — try again in a moment', code: 'AUTO_REPLY_IN_FLIGHT' } };
  }
  // Ambiguous: retain the reservation and parked suggestions so recovery
  // cannot reopen a reply the customer may already hold. Provider evidence
  // can settle the held decisions later.
  const settleAmbiguous = () => settleHumanReply({ ...reply, parkedDecisionIds: [], sent: false, ambiguous: true, reviewedBy: actor.technicianId }).catch(() => {});
  const providerHandoffReservation = reply.reservationId
    ? require('./messaging/provider-handoff-reservation').borrowProviderHandoffReservation({
      reservationId: reply.reservationId,
      to: target.to,
      fromNumber: ctx.line.number,
      body,
      messageType: 'manual',
      adminUserId: actor.technicianId,
    })
    : null;
  let result;
  try {
    result = await sendCustomerMessage({
      to: target.to,
      body,
      channel: 'sms',
      audience: 'customer',
      purpose: 'conversational',
      customerId: target.customer.id,
      identityTrustLevel: 'phone_matches_customer',
      entryPoint: 'tech_line_text',
      providerHandoffReservation,
      metadata: {
        ...metadata,
        original_message_type: 'manual',
        tech_line: true,
        scheduled_service_id: target.visit.id,
        adminUserId: actor.technicianId,
        fromNumber: ctx.line.number,
        parkedDecisionIds: reply.parkedDecisionIds.length ? reply.parkedDecisionIds : undefined,
      },
    });
  } catch (err) {
    // A throw AFTER Twilio accepted (the audit write failed — the error
    // carries the provider outcome, the composer's convention) means the
    // customer HAS the text: it is answered, and the tech must not be
    // invited to send it again (codex #4072 r2 P1).
    const accepted = err?.providerOutcome?.sent === true && isRealProviderSend(err.providerOutcome);
    if (!accepted && isAmbiguousProviderOutcome(err?.providerOutcome)) await settleAmbiguous();
    else await settleHumanReply({
      ...reply,
      sent: accepted,
      acceptedResult: accepted ? err.providerOutcome : null,
      reviewedBy: actor.technicianId,
    }).catch(() => {});
    if (!accepted) throw err;
    logger.error(`[tech-line] text accepted but its audit write failed (${String(err.code || err.name || 'error')}) for visit ${target.visit.id}`);
    // The customer has the text: it is a first response too (codex r13 P2).
    await stampTechFirstResponse({ to: target.to, technicianId: actor.technicianId });
    return { status: 200, json: { success: true, from: publicLine(ctx) } };
  }
  // A suppression / gate-off sentinel comes back sent:true with no real
  // provider id — the tech must not see "Sent." for a text that never left.
  const delivered = result.sent && isRealProviderSend(result);
  if (!delivered) {
    const ambiguous = isAmbiguousProviderOutcome(result);
    if (ambiguous) await settleAmbiguous();
    else await settleHumanReply({ ...reply, sent: false, reviewedBy: actor.technicianId }).catch(() => {});
    const code = result.code || (result.sent ? 'SMS_GATE_OFF' : 'NOT_SENT');
    logger.info(`[tech-line] text from ${ctx.line.number} not sent for visit ${target.visit.id}: ${code}${ambiguous ? ' (ambiguous)' : ''}`);
    return {
      status: 409,
      ambiguous,
      json: {
        error: ambiguous
          ? 'The carrier did not confirm this text — it may still go out. Check the thread before sending it again.'
          : (result.reason || (result.sent ? 'Texting is switched off right now' : 'Message was not sent')),
        code,
        deferred: Boolean(result.deferred),
        ...(ambiguous ? { mayHaveSent: true } : {}),
      },
    };
  }
  await settleHumanReply({ ...reply, sent: true, acceptedResult: result, reviewedBy: actor.technicianId }).catch(() => {});
  await stampTechFirstResponse({ to: target.to, technicianId: actor.technicianId });
  return { status: 200, json: { success: true, from: publicLine(ctx) } };
}

function buildTechOnSiteHandoff({ actor, scheduledServiceId, targetPhone, isSetText }) {
  return (dispatch) => db.transaction(async (trx) => {
    await lockSmsPhone(trx, targetPhone);
    const lockedVisit = await trx('scheduled_services').where({ id: scheduledServiceId }).forUpdate().first('id');
    if (!lockedVisit) return { ok: false, code: 'NOT_FOUND', reason: 'Visit not found', retryable: false };
    const live = await resolveVisitContact(trx, { scheduledServiceId, target: 'onsite', lockRow: true });
    if (live?.error) return { ok: false, code: live.code || 'ONSITE_TARGET_CHANGED', reason: live.error, retryable: false };
    if (!technicianVisitRowInScope(actor, live.visit)) return { ok: false, code: 'NOT_ASSIGNED', reason: 'Not assigned to this visit', retryable: false };
    if (live.phone !== targetPhone) return { ok: false, code: 'ONSITE_TARGET_CHANGED', reason: 'The on-site contact on this visit changed', retryable: false };
    if (isSetText && !(await openSetTextVisit(trx, scheduledServiceId))) return { ok: false, code: 'VISIT_NOT_OPEN', reason: 'Quick texts only go out for today’s open visits', retryable: false };
    const blocked = await isOnSiteSmsBlocked({ phoneE164: live.phone, phoneKey: live.phoneKey, customerId: live.visit.customer_id, conn: trx, strict: true });
    if (blocked) return { ok: false, code: 'ONSITE_SMS_OPTED_OUT', reason: 'Opted out of texts — call only', retryable: false };
    return dispatch(trx);
  });
}

function buildNotDeliveredOutcome({ target, result }) {
  const ambiguous = isAmbiguousProviderOutcome(result);
  const code = result.code || (result.sent ? 'SMS_GATE_OFF' : 'NOT_SENT');
  logger.info(`[tech-line] on-site text not sent for visit ${target.visit.id}: ${code}${ambiguous ? ' (ambiguous)' : ''}`);
  const error = ambiguous
    ? 'The carrier did not confirm this text — it may still go out. Check the thread before sending it again.'
    : (result.reason || (result.sent ? 'Texting is switched off right now' : 'Message was not sent'));
  return { status: 409, ambiguous, json: { error, code, deferred: Boolean(result.deferred), ...(ambiguous ? { mayHaveSent: true } : {}) } };
}

async function sendOnSiteTextFromLine({ actor, ctx, target, body, metadata }) {
  const blocked = await isOnSiteSmsBlocked({ phoneE164: target.to, phoneKey: target.phoneKey, customerId: target.visit.customer_id, conn: db, strict: true });
  if (blocked) return { status: 409, json: { error: 'Opted out of texts — call only', code: 'ONSITE_SMS_OPTED_OUT' } };
  const policyErr = await checkOnSiteSmsBodyPolicy(body, target.to);
  if (policyErr) return { status: policyErr.status, json: { error: policyErr.error, code: 'ONSITE_LINK_BLOCKED' } };
  let result;
  try {
    result = await sendCustomerMessage({
      to: target.to, body, channel: 'sms', audience: 'lead', purpose: 'conversational', customerId: undefined,
      standaloneContact: true, identityTrustLevel: 'phone_provided_unverified', entryPoint: 'tech_line_text', logInHandoff: true,
      withSmsHandoff: buildTechOnSiteHandoff({ actor, scheduledServiceId: target.visit.id, targetPhone: target.to, isSetText: Boolean(metadata?.set_text_kind) }),
      metadata: {
        ...metadata, original_message_type: 'manual', tech_line: true, onsite_contact: true, standalone_contact: true,
        contact_target: 'onsite', scheduled_service_id: target.visit.id, adminUserId: actor.technicianId, fromNumber: ctx.line.number,
      },
    });
  } catch (err) {
    if (!(err?.providerOutcome?.sent === true && isRealProviderSend(err.providerOutcome))) throw err;
    logger.error(`[tech-line] on-site text accepted but audit write failed (${String(err.code || err.name || 'error')}) for visit ${target.visit.id}`);
    return { status: 200, json: { success: true, from: publicLine(ctx) } };
  }
  return (result.sent && isRealProviderSend(result)) ? { status: 200, json: { success: true, from: publicLine(ctx) } } : buildNotDeliveredOutcome({ ctx, target, result });
}

// One text under its durable claim: the claim is taken BEFORE the send and
// released only when the text definitively never left (a refusal, a validator
// block, a throw before acceptance); an ambiguous outcome keeps it. Shared by
// /sms (claim on customer + body) and /set-text (claim on visit + kind).
async function sendClaimedText({ actor, ctx, target, body, claimKey, metadata = null }) {
  if (!(await claimSend(claimKey, DUPLICATE_TEXT_WINDOW))) {
    const duplicateMsg = target?.target === 'onsite' ? 'This text just went out to the on-site contact' : 'This text just went out to the customer';
    return { status: 409, json: { error: duplicateMsg, code: 'DUPLICATE_TEXT' } };
  }
  let out;
  try {
    out = target?.target === 'onsite'
      ? await sendOnSiteTextFromLine({ actor, ctx, target, body, metadata })
      : await textFromLine({ actor, ctx, target, body, metadata });
  } catch (err) {
    if (!isAmbiguousProviderOutcome(err?.providerOutcome)) await releaseClaim(claimKey);
    throw err;
  }
  if (out.status !== 200 && !out.ambiguous) await releaseClaim(claimKey);
  if (out.status === 200) {
    // One row per delivered text — a daily horizon keeps the table trivial
    // (weekly claims such as the BI briefing's are kept: sms-send-claims.js).
    void require('./sms-send-claims').pruneSmsSendClaims().catch(() => {});
  }
  return out;
}

// Everything a set text needs before it goes out, or the refusal the routes
// answer with: the gate, a known kind, the caller's line, the visit in the
// caller's scope with a usable customer phone, and a visit that is today's
// and not finished. The voice line reads the wording back from this before
// the technician says yes; the send re-checks all of it.
async function prepareSetText({ actor, scheduledServiceId, kind, target: targetKind }) {
  const refuse = (status, json) => ({ ok: false, status, json });
  if (!featureGates.techSetTextsLive()) return refuse(404, { error: 'Not found' });
  const isOnSite = targetKind === 'onsite';
  const kindValid = isOnSite ? isOnSiteSetTextKind(kind) : isSetTextKind(kind);
  if (!kindValid) return refuse(400, { error: 'Unknown set text', code: 'UNKNOWN_SET_TEXT' });
  const ctx = await techLineContext(actor.technicianId, { strict: true });
  if (!ctx) return refuse(409, { error: 'You have no tech line assigned', code: 'NO_TECH_LINE' });
  const target = await visitTarget(actor, scheduledServiceId, targetKind);
  if (target.error) return refuse(target.status, { error: target.error, ...(target.code ? { code: target.code } : {}) });
  if (!(await openSetTextVisit(db, target.visit.id))) {
    return refuse(409, { error: 'Set texts are for today\'s visits that are not finished', code: 'VISIT_NOT_OPEN' });
  }
  const recipient = isOnSite ? { first_name: target.name } : target.customer;
  return { ok: true, ctx, target, kind, body: renderSetText(kind, recipient) };
}

// A set text: fixed wording rendered here, never client text. The claim is on
// (visit, kind), so a second tap — or the voice line asking for the same text
// on the same visit — inside the window is a duplicate even though the body
// is identical for two visits of one customer. `expect` (the voice line) is
// the customer, phone and wording the technician heard read back: if any of
// them changed since (an office edit), nothing is sent and the caller reads
// it back again.
async function sendSetText({ actor, scheduledServiceId, kind, target: targetKind, expect = null }) {
  const prepared = await prepareSetText({ actor, scheduledServiceId, kind, target: targetKind });
  if (!prepared.ok) return { status: prepared.status, json: prepared.json };
  const { ctx, target, body } = prepared;
  if (expect && (expect.customerId !== (target.customer?.id || null) || expect.to !== target.to || expect.body !== body)) {
    return { status: 409, json: { error: 'The customer or the wording changed since it was read back', code: 'SET_TEXT_CHANGED' } };
  }
  const out = await sendClaimedText({
    actor, ctx, target, body, claimKey: setTextClaimKey(target.visit.id, kind, target.target), metadata: { set_text_kind: kind },
  });
  return out.status === 200 ? { ...out, json: { ...out.json, kind, body } } : out;
}

module.exports = {
  UUID_RE,
  publicLine,
  visitCustomer,
  visitTarget,
  replyNoticeRefusal,
  resolveReplyNoticeTarget,
  claimSend,
  releaseClaim,
  sendClaimedText,
  prepareSetText,
  sendSetText,
};
