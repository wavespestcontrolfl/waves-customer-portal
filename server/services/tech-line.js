/**
 * Per-tech Twilio line (Field Team Program, Phase 0 item 3).
 *
 * The registry (config/twilio-numbers.js `fieldTech`) says which numbers are
 * tech lines; `technicians.twilio_number` (Team tab) says who answers on one.
 * This module is the only reader of that pairing:
 *   - technicianForLine(number)  → the assignable technician holding it, or null
 *   - ringTargetForLine(number)  → that technician's cell (E.164) — the voice
 *                                  webhook rings it BEFORE the office list;
 *                                  null on a day the holder does not work
 *   - lineForTechnician(id)      → the registry entry the customer card carries
 *   - techLineContext(id)        → { line, cell } for the tech portal's own
 *                                  call/text from the line (routes/tech-line.js)
 *   - notifyTechLineText(...)    → tech-home card + one-line push for an
 *                                  inbound text on the line
 *   - replyVisitFor(...)         → the visit the card's Reply texts through
 *
 * Gate: the registry answers `type: 'tech_line'` only while GATE_TECH_LINES is
 * on, and the webhooks key on that type, so this module re-reads the gate only
 * where no numberConfig exists (lineForTechnician). A line nobody assignable
 * holds behaves as an office line — the office bell / forward list still run
 * on the webhook side; there is simply no tech leg.
 *
 * Fails soft everywhere: a DB hiccup here must never break an inbound webhook
 * or a customer card read.
 */
const db = require('../models/db');
const logger = require('./logger');
const TWILIO_NUMBERS = require('../config/twilio-numbers');
const { gateEnvValue } = require('../config/feature-gates');
const { isAssignable, absentTechDays } = require('./technician-eligibility');
const { etDateString } = require('../utils/datetime-et');
const { toE164, isLikelyE164 } = require('../utils/phone');
const { phoneKeyOf, formatRoleLabel } = require('./onsite-contact');
const { redactFreeTextAccessCodes } = require('./technician-visit-scope');
const { parseMetaObj } = require('../utils/call-link-override');
const { REPLY_WINDOW_MS } = require('./tech-set-texts')._test;

const GATE = 'GATE_TECH_LINES';
const { writeTextCard, TEXT_CARD_TYPE } = require('./tech-text-card');
const PUSH_SNIPPET_CHARS = 80;
const CARD_BODY_CHARS = 500;

function registryLine(number) {
  return TWILIO_NUMBERS.fieldTech.find((t) => t.number === number) || null;
}

// Log tags only — a knex error message can carry the failed SQL and its bound
// values (sender phone, customer name, the text itself). Never log err.message.
function errorTag(err) {
  return String((err && (err.code || err.name)) || 'error');
}

function maskPhone(value) {
  return String(value || '').replace(/\+1(\d{3})(\d{3})(\d{4})/g, '+1$1***$3');
}

function displayPhone(e164) {
  const m = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(String(e164 || ''));
  return m ? `(${m[1]}) ${m[2]}-${m[3]}` : String(e164 || '');
}

async function technicianForLine(number, connection = db) {
  if (!registryLine(number)) return null;
  try {
    const tech = await connection('technicians')
      .where({ twilio_number: number })
      .first('id', 'name', 'phone', 'employment_status', 'field_dispatchable', 'role');
    return isAssignable(tech) ? tech : null;
  } catch (err) {
    logger.warn(`[tech-line] holder lookup failed for ${maskPhone(number)} (${errorTag(err)})`);
    return null;
  }
}

// A technician's own phone as an E.164 dial target, or null. A Waves-owned
// number is never one: technicians.phone can hold an office line (the
// owner's row does), and dialing our own Twilio number from inside /voice or
// the bridge would open a second inbound call into the same webhook.
function usableCell(tech) {
  const cell = tech ? toE164(tech.phone) : null;
  if (!cell || !isLikelyE164(cell)) return null;
  if (TWILIO_NUMBERS.isOwnedNumber(cell)) {
    logger.warn(`[tech-line] technician ${tech.id} has a Waves line as their phone — not a dial target`);
    return null;
  }
  return cell;
}

// Is the holder off today (Eastern)? Off = not one of their work days, or marked
// out for the date. `onError` is the answer when the read fails: a call counts it
// as off (the office list answers), a text push as working (never lose the push).
async function holderOffToday(tech, { onError }) {
  const today = etDateString();
  try {
    const out = await absentTechDays(db, { dateFrom: today, dateTo: today, technicianIds: [tech.id] });
    return out.has(`${tech.id}:${today}`);
  } catch (err) {
    logger.warn(`[tech-line] work-day lookup failed for technician ${tech.id} (${errorTag(err)})`);
    return onError;
  }
}

// The cell to ring for a call on the line; null when nobody assignable holds
// it, the holder has no usable cell, or the holder is off today (owner
// 2026-12-21). The office list then rings alone.
async function ringTargetForLine(number) {
  const tech = await technicianForLine(number);
  const cell = usableCell(tech);
  if (!cell || await holderOffToday(tech, { onError: true })) return null;
  return cell;
}

// The tech portal's view of its own line: { line, cell } when the caller
// holds a line (gate on, assignable), else null. `cell` may be null (no
// usable phone on the row) — texting from the line still works, the
// press-1 bridge does not.
// `strict`: rethrow a DB failure instead of failing soft to null — the tech
// portal's own lookup must not report "no line" on an outage, or the
// client shows the personal-phone links (codex #4072 r6 P2). Inbound
// routing and the customer card keep the fail-soft default.
async function techLineContext(technicianId, { strict = false } = {}) {
  const line = await lineForTechnician(technicianId, { strict });
  if (!line) return null;
  try {
    const tech = await db('technicians').where({ id: technicianId }).first('id', 'name', 'phone');
    return { line, cell: usableCell(tech), technicianName: tech?.name || null };
  } catch (err) {
    if (strict) throw err;
    logger.warn(`[tech-line] context lookup failed for technician ${technicianId} (${errorTag(err)})`);
    return null;
  }
}

// Registry entry for the line a technician holds, or null (gate off, no line,
// not assignable). The customer card swaps the office number for this.
async function lineForTechnician(technicianId, { strict = false } = {}) {
  if (!technicianId || !gateEnvValue(GATE)) return null;
  try {
    const tech = await db('technicians')
      .where({ id: technicianId })
      .first('id', 'twilio_number', 'employment_status', 'field_dispatchable');
    if (!isAssignable(tech) || !tech.twilio_number) return null;
    return registryLine(tech.twilio_number);
  } catch (err) {
    if (strict) throw err;
    logger.warn(`[tech-line] line lookup failed for technician ${technicianId} (${errorTag(err)})`);
    return null;
  }
}

// GATE_TECH_LOGIN_PRIVACY: the card and the push name the matched customer only
// when that customer is on the holder's own route (the same rule the
// Communications routes use). Any other match shows the formatted number. The
// text itself stays: the person texted this line. Gate off = today's behavior.
// Fails closed: a failed lookup counts as "not on the route".
async function customerForCard(tech, customer) {
  if (!customer || !require('../config/feature-gates').techLoginPrivacyLive?.()) return customer;
  try {
    const { technicianServicesCustomer } = require('./technician-visit-scope');
    return (await technicianServicesCustomer({ techRole: 'technician', technicianId: tech.id }, customer.id)) ? customer : null;
  } catch (err) {
    logger.warn(`[tech-line] route check failed for technician ${tech.id} (${errorTag(err)})`);
    return null;
  }
}

// The card's Reply (TechNoticeFeed) sends POST /api/tech/line/sms, which texts
// the VISIT's customer at the phone on file. So the card names a visit only
// when that phone is the one that texted (a Reply answers the sender) and the
// visit is one of the holder's own, in the route's scope
// (technicianCurrentVisitFilter): today's or the nearest one. A read error
// gives no Reply; the card itself still shows.
function phoneOnFileTexted(customer, from) {
  const onFile = toE164(customer?.phone || '');
  return isLikelyE164(onFile) && onFile === toE164(from || '');
}

async function replyVisitFor(technicianId, customer, from) {
  if (!customer?.id || !phoneOnFileTexted(customer, from)) return null;
  try {
    const { technicianCurrentVisitFilter } = require('./technician-visit-scope');
    const visit = await technicianCurrentVisitFilter(
      { techRole: 'technician', technicianId },
      db('scheduled_services').where({ customer_id: customer.id }),
    ).orderByRaw('ABS(scheduled_date - ?::date), scheduled_date', [etDateString()]).first('id');
    return visit?.id || null;
  } catch (err) {
    logger.warn(`[tech-line] reply visit lookup failed for technician ${technicianId} (${errorTag(err)})`);
    return null;
  }
}

async function onSiteReplyCandidatesFor(technicianId, from) {
  const { isValidNanpNumber, phoneIdentityKey } = require('../utils/phone');
  const e164 = isValidNanpNumber(from) ? toE164(from) : '';
  const idKey = e164 ? phoneIdentityKey(e164) : '';
  const phoneKey = phoneKeyOf(e164);
  if (!e164 || !phoneKey || !idKey) return { rows: [], failed: false };
  try {
    const base = db('visit_onsite_contacts as oc');
    if (typeof base?.join !== 'function') return { rows: [], failed: false };
    const { technicianCurrentVisitFilter } = require('./technician-visit-scope');
    const q = base.join('scheduled_services', 'scheduled_services.id', 'oc.scheduled_service_id')
      .where('oc.phone_key', phoneKey).where('oc.phone_e164', e164);
    const rows = await technicianCurrentVisitFilter({ techRole: 'technician', technicianId }, q)
      .orderByRaw('ABS(scheduled_services.scheduled_date - ?::date), scheduled_services.scheduled_date', [etDateString()])
      .select('scheduled_services.id as visit_id', 'scheduled_services.scheduled_date', 'oc.name', 'oc.role', 'oc.phone_e164');
    const exact = Array.isArray(rows) ? rows.filter((r) => !r.phone_e164 || phoneIdentityKey(r.phone_e164) === idKey) : [];
    return { rows: exact, failed: false };
  } catch (err) {
    logger.warn(`[tech-line] on-site reply lookup failed for technician ${technicianId} (${errorTag(err)})`);
    return { rows: [], failed: true };
  }
}

async function recentAuditOutboundTarget(lineNumber, e164, since) {
  try {
    const { _internals: { sha256 } } = require('./messaging/audit');
    const { isRealProviderSend } = require('./sms-auto-send');
    const auditQ = db('messaging_audit_log');
    if (typeof auditQ?.whereNotNull !== 'function' || typeof auditQ?.limit !== 'function') return null;
    const rows = await auditQ
      .where({ to_hash: sha256(e164), entry_point: 'tech_line_text' })
      .whereNotNull('sent_at')
      .whereNotNull('provider_message_id')
      .where('sent_at', '>=', since)
      .orderBy('sent_at', 'desc')
      .limit(10)
      .select('sent_at', 'metadata', 'provider_message_id', 'blocked_code');
    if (!Array.isArray(rows)) return null;
    const hit = rows.find((r) => r.blocked_code == null
      && isRealProviderSend({ sent: true, providerMessageId: r.provider_message_id })
      && parseMetaObj(r.metadata).fromNumber === lineNumber);
    if (!hit) return null;
    const meta = parseMetaObj(hit.metadata);
    return { visitId: meta.scheduled_service_id || null, target: meta.contact_target === 'onsite' ? 'onsite' : 'customer', ts: new Date(hit.sent_at || 0).getTime() };
  } catch (err) {
    logger.warn(`[tech-line] outbound audit tie-break failed (${errorTag(err)})`);
    return null;
  }
}

async function recentSmsLogOutboundTarget(lineNumber, e164, since) {
  try {
    const { excludeUnresolvedSendReservations } = require('./messaging/review-ask-reservation');
    const smsQ = db('sms_log');
    if (typeof smsQ?.whereRaw !== 'function') return null;
    const row = await excludeUnresolvedSendReservations(smsQ)
      .where({ direction: 'outbound', from_phone: lineNumber, to_phone: e164 })
      .whereRaw("status IN ('queued', 'sent', 'delivered', 'accepted') AND NULLIF(TRIM(COALESCE(twilio_sid, '')), '') IS NOT NULL")
      .where('created_at', '>=', since)
      .orderBy('created_at', 'desc')
      .first('customer_id', 'created_at', 'metadata');
    if (!row) return null;
    const meta = parseMetaObj(row.metadata);
    const isOnSite = !row.customer_id && (meta.onsite_contact === true || meta.standalone_contact === true);
    return { visitId: meta.scheduled_service_id || null, target: isOnSite ? 'onsite' : 'customer', ts: new Date(row.created_at || 0).getTime() };
  } catch (err) {
    logger.warn(`[tech-line] outbound sms tie-break failed (${errorTag(err)})`);
    return null;
  }
}

async function recentTechLineOutboundTarget(lineNumber, from) {
  const e164 = toE164(from || '');
  if (!e164) return null;
  const since = new Date(Date.now() - REPLY_WINDOW_MS);
  const [fromAudit, fromSms] = await Promise.all([recentAuditOutboundTarget(lineNumber, e164, since), recentSmsLogOutboundTarget(lineNumber, e164, since)]);
  if (!fromAudit) return fromSms;
  if (!fromSms) return fromAudit;
  return fromSms.ts > fromAudit.ts ? fromSms : fromAudit;
}

function buildOnSiteCardMeta(match) {
  const safeName = redactFreeTextAccessCodes(String(match.name || '').trim()) || 'On-site contact';
  const roleLabel = formatRoleLabel(match.role);
  return {
    headline: 'On-site contact text', customerId: null, senderName: roleLabel ? `${safeName} · ${roleLabel}` : safeName,
    replyVisitId: match.visit_id, replyTarget: 'onsite', onSiteRoleLabel: roleLabel,
  };
}

function buildOpaquePrivacyCard({ standaloneReply }) {
  return {
    headline: standaloneReply ? 'On-site contact text' : 'Text on your line', customerId: null,
    senderName: standaloneReply ? 'On-site contact' : 'Unknown sender', replyVisitId: null,
    replyTarget: standaloneReply ? 'onsite' : null, onSiteRoleLabel: null,
  };
}

async function pickOnSiteCard({ onSiteMatches, customerReplyVisitId, lineNumber, from, standaloneReply }) {
  if (!onSiteMatches.length) return null;
  const establishedId = standaloneReply?.scheduledServiceId;
  if (establishedId) {
    const exact = onSiteMatches.find((m) => String(m.visit_id) === String(establishedId));
    return exact ? buildOnSiteCardMeta(exact) : null;
  }
  const recent = (customerReplyVisitId || onSiteMatches.length > 1) ? await recentTechLineOutboundTarget(lineNumber, from) : null;
  if (customerReplyVisitId && recent?.target !== 'onsite') return null;
  if (onSiteMatches.length > 1) {
    const exact = recent?.visitId ? onSiteMatches.find((m) => String(m.visit_id) === String(recent.visitId)) : null;
    return exact ? buildOnSiteCardMeta(exact) : null;
  }
  return buildOnSiteCardMeta(onSiteMatches[0]);
}

function fallbackCustomerCard({ customer, from, customerReplyVisitId }) {
  const name = customer ? [customer.first_name, customer.last_name].filter(Boolean).join(' ').trim() : '';
  return {
    headline: 'Text on your line', customerId: customer?.id || null, senderName: name || displayPhone(from),
    replyVisitId: customerReplyVisitId, replyTarget: null, onSiteRoleLabel: null,
  };
}

async function resolveTechLineCardMeta({ tech, matchedCustomer, lineNumber, from, standaloneReply }) {
  const { rows: onSiteMatches, failed: onSiteLookupFailed } = await onSiteReplyCandidatesFor(tech.id, from);
  const customer = await customerForCard(tech, matchedCustomer);
  const customerReplyVisitId = await replyVisitFor(tech.id, customer, from);
  const onSiteCard = await pickOnSiteCard({ onSiteMatches, customerReplyVisitId, lineNumber, from, standaloneReply });
  if (onSiteCard) return onSiteCard;
  const ambiguousOnSite = onSiteMatches.length > 1 && !customerReplyVisitId;
  if (standaloneReply || ambiguousOnSite || (onSiteLookupFailed && !customer)) {
    return buildOpaquePrivacyCard({ standaloneReply: standaloneReply || (ambiguousOnSite ? { standalone: true } : null) });
  }
  return fallbackCustomerCard({ customer, from, customerReplyVisitId });
}

// Technician alerts are off (tech-alerts.js). A customer's text already rang the office (sms_reply); one from a number that is
// no customer's (an on-site contact, a new person) rang only this technician, so the office is told.
async function tellOfficeOfText({ tech, card, matchedCustomer, from, text, snippet, messageSid }) {
  if (matchedCustomer || require('./internal-test-customers').isInternalTestContact({ phone: from })) return true;
  // Masked like every text's alert (docs/admin-notifications.md).
  const { maskPhone, redactSensitiveText } = require('./notification-triggers').__private;
  const read = async () => (await db('messages').where({ channel: 'sms', twilio_sid: messageSid }).first('is_read').catch(() => null))?.is_read === true;
  if (await read()) return true;
  await require('./tech-alerts').tellOffice({
    technicianId: tech.id, textSid: messageSid, key: `tech-line-text:${messageSid}`, detail: redactSensitiveText(text || snippet), link: `/admin/communications?message=${encodeURIComponent(messageSid)}`,
    customer: ['Unknown sender', 'On-site contact', displayPhone(from)].includes(card.senderName) ? maskPhone(from) : card.senderName,
    say: (who, name) => `text from ${who} on ${name}'s number`, why: () => 'The number is not on a customer account, so only this alert says it came',
  });
  // The conversation was opened while this was being written.
  if (await read()) await require('./notification-service').markInboundSmsReadAdmin({ twilioSid: messageSid });
  return true;
}

// One tech_notifications card (kept until the tech taps "Got it") + one
// best-effort push. Returns true when the card was written.
async function notifyTechLineText({ lineNumber, from, body, customer: matchedCustomer = null, mediaCount = 0, standaloneReply = null, messageSid }) {
  const tech = await technicianForLine(lineNumber);
  if (!tech) return false;
  const card = await resolveTechLineCardMeta({ tech, matchedCustomer, lineNumber, from, standaloneReply });
  // The technician's Messages hides money and card texts (owner 2026-11-29); the card and the lock screen do too.
  const text = await require('./tech-visit-texts').incomingTextForTechnician(db, { from, body, messageSid }, tech.role);
  const mediaText = mediaCount > 0 ? `${mediaCount} photo${mediaCount === 1 ? '' : 's'}` : '';
  const snippet = text || mediaText || '(empty message)';
  const cardId = require('node:crypto').randomUUID();
  try {
    await writeTextCard(db, {
      id: cardId,
      technicianId: tech.id,
      maxBody: CARD_BODY_CHARS,
      message: `Text from ${card.senderName}: ${snippet.slice(0, PUSH_SNIPPET_CHARS)}`,
      payload: {
        headline: card.headline,
        line: lineNumber,
        from,
        customer_id: card.customerId,
        customer_name: card.senderName,
        body: text.slice(0, CARD_BODY_CHARS),
        media_count: mediaCount,
        reply_visit_id: card.replyVisitId,
        ...(card.replyTarget ? { reply_target: card.replyTarget } : {}),
        ...(card.onSiteRoleLabel ? { onsite_role_label: card.onSiteRoleLabel } : {}),
      },
    });
  } catch (err) {
    logger.error(`[tech-line] text card failed for technician ${tech.id} (${errorTag(err)})`);
    return false;
  }
  if (!require('./tech-alerts').techAlertsOn()) return tellOfficeOfText({ tech, card, matchedCustomer, from, text, snippet, messageSid });
  // Off today: the card waits for their next work day and the office bell rings
  // as always; their own phone stays quiet.
  if (await holderOffToday(tech, { onError: false })) return true;
  try {
    const PushService = require('./push-notifications');
    await PushService.sendToAdminUser(tech.id, {
      title: `Text from ${card.senderName}`,
      body: snippet.slice(0, PUSH_SNIPPET_CHARS),
      url: require('./field-links').NOTICES_URL,
      // One banner a text: a second text rings too, and the general banner for this text (sms_reply) shares the tag.
      tag: `waves-sms_reply-${messageSid}`,
      techAlert: 'tech_line_text',
      alertRef: require('./shown-alerts').alertRef('card', cardId),
      priority: 'high',
    });
  } catch (pushErr) {
    logger.warn(`[tech-line] push failed for technician ${tech.id} (card already written, ${errorTag(pushErr)})`);
  }
  return true;
}

module.exports = {
  displayPhone,
  GATE,
  TEXT_CARD_TYPE,
  technicianForLine,
  ringTargetForLine,
  lineForTechnician,
  techLineContext,
  usableCell,
  notifyTechLineText,
  holderOffToday,
  phoneOnFileTexted,
  replyVisitFor,
  _test: { displayPhone },
};
