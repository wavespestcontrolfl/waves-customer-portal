/**
 * Set texts: fixed-wording customer texts a technician sends from their own
 * line with one tap (GATE_TECH_SET_TEXTS, dark). The wording lives here, on
 * the server, so a button can never carry free text, and the same three texts
 * serve the Visit Brief buttons now and the hands-free voice line later.
 *
 *   - renderSetText    the body for one kind, greeting the customer by first name
 *   - setTextClaimKey  ONE duplicate check per visit and kind, shared by every
 *                      caller, so a button tap and a voice request for the same
 *                      text on the same visit send it once
 *   - openSetTextVisit a set text is for today's visit that has not ended
 *   - setTextReply     the customer's answer to the newest set text for a stop
 *                      (its visit ids), matched only when it cannot belong to
 *                      another visit
 *
 * The send itself is the tech-line text path (routes/tech-line.js): every
 * consent, suppression and duplicate guard applies. Each sent set text keeps
 * its visit and kind in the send's messaging_audit_log metadata, which is what
 * setTextReply reads; the reply is the inbound sms_log row on the tech's line.
 */
const { etDateString } = require('../utils/datetime-et');

const SET_TEXTS = Object.freeze({
  gate_locked: Object.freeze({
    label: 'Back gate locked',
    text: (hi) => `${hi}, your back gate is locked. If you can unlock it in the next few minutes, reply here and we'll treat the backyard before we leave.`,
  }),
  dog_outside: Object.freeze({
    label: 'Dog outside',
    text: (hi) => `${hi}, your dog is out in the yard. Could you bring them in for a few minutes so we can treat? Reply here when the yard is clear.`,
  }),
  garage_access: Object.freeze({
    label: 'Need garage access',
    text: (hi) => `${hi}, we need into the garage for today's treatment. Could you open it for us? Reply here when it's open.`,
  }),
});
const SET_TEXT_KINDS = Object.freeze(Object.keys(SET_TEXTS));
// Explicit allowlist of set-text kinds allowed for single-visit on-site contacts so
// future billing or account-level set texts can never go to a third party by default.
const ONSITE_SET_TEXT_KINDS = Object.freeze(['gate_locked', 'dog_outside', 'garage_access']);
const ONSITE_SET_TEXT_KIND_SET = new Set(ONSITE_SET_TEXT_KINDS);

// Same ended list the tech code reader uses (access-code-capture.js): a visit
// in one of these states is over, so a "your gate is locked" text is stale.
const ENDED_STATUSES = ['completed', 'cancelled', 'skipped', 'no_show', 'rescheduled'];

// A reply is matched to a set text sent within this window; older set texts
// are about an earlier visit day.
const REPLY_WINDOW_MS = 12 * 60 * 60 * 1000;
const REPLY_PREVIEW_CHARS = 320;

function isSetTextKind(kind) {
  return Object.prototype.hasOwnProperty.call(SET_TEXTS, String(kind || ''));
}

function isOnSiteSetTextKind(kind) {
  return ONSITE_SET_TEXT_KIND_SET.has(String(kind || ''));
}

function setTextLabel(kind) {
  return isSetTextKind(kind) ? SET_TEXTS[kind].label : null;
}

// "Hi Maria" for a usable first name, else "Hi there". Only the first word, so
// "Maria & Juan" reads "Hi Maria" rather than a long run-on greeting.
function greeting(customer) {
  const first = String(customer?.first_name || '').trim().split(/\s+/)[0] || '';
  return /^[A-Za-zÀ-ÖØ-öø-ÿ'’-]{1,24}$/.test(first) ? `Hi ${first}` : 'Hi there';
}

function renderSetText(kind, customer) {
  if (!isSetTextKind(kind)) throw new Error(`unknown set text kind: ${kind}`);
  return SET_TEXTS[kind].text(greeting(customer));
}

function setTextClaimKey(visitId, kind, targetKind) {
  return targetKind === 'onsite' ? `tech-set-text:${visitId}:onsite:${kind}` : `tech-set-text:${visitId}:${kind}`;
}

async function openSetTextVisit(conn, visitId, now = new Date()) {
  const row = await conn('scheduled_services')
    .where({ id: visitId })
    .where('scheduled_date', etDateString(now))
    .whereRaw(`COALESCE(status, 'pending') NOT IN (${ENDED_STATUSES.map(() => '?').join(', ')})`, ENDED_STATUSES)
    .first('id');
  return Boolean(row);
}

function metaOf(row) {
  const m = row?.metadata;
  if (!m) return {};
  if (typeof m === 'object') return m;
  try { return JSON.parse(m) || {}; } catch { return {}; }
}

// A send that really left: an accepted provider id, never a suppression
// sentinel such as 'gate-blocked', which the audit row also carries with a
// sent_at (the same rule the send route reports through).
function deliveredSetText(row) {
  const { isRealProviderSend } = require('./sms-auto-send');
  return row.blocked_code == null && isRealProviderSend({ sent: true, providerMessageId: row.provider_message_id });
}

/**
 * The customer's newest answer to the newest set text for one stop.
 *
 * `visitIds` are the stop's visits (a grouped stop has several, and the one
 * the panel leads with can change as members finish), so a set text sent for
 * any of them is the stop's. Only the tech's own line counts: a delivered set
 * text from that line within the window, and an inbound text from the
 * customer's phone to that line after it. When the same line sent this
 * customer a set text for a visit OUTSIDE the stop in the window (two homes,
 * two visits), an answer cannot be tied to one stop, so it is reported as
 * ambiguous and shown on neither.
 *
 * @returns {Promise<{ setText: null|{kind,label,sentAt}, reply: null|{body,receivedAt,mediaCount}, ambiguous: boolean }>}
 */
async function setTextReply(conn, { customerId, customerPhone, lineNumber, visitIds, role, now = new Date() }) {
  const stopIds = new Set(visitIds);
  const since = new Date(now.getTime() - REPLY_WINDOW_MS);
  const sends = (await conn('messaging_audit_log')
    .where({ customer_id: customerId, entry_point: 'tech_line_text' })
    .whereNotNull('sent_at')
    .whereNotNull('provider_message_id')
    .where('sent_at', '>=', since)
    .whereRaw("metadata->>'set_text_kind' IS NOT NULL")
    .orderBy('sent_at', 'desc')
    .select('sent_at', 'metadata', 'provider_message_id', 'blocked_code'))
    .filter((row) => metaOf(row).fromNumber === lineNumber && metaOf(row).contact_target !== 'onsite' && deliveredSetText(row));
  const mine = sends.find((row) => stopIds.has(metaOf(row).scheduled_service_id));
  if (!mine) return { setText: null, reply: null, ambiguous: false };
  const kind = metaOf(mine).set_text_kind;
  const setText = { kind, label: setTextLabel(kind), sentAt: mine.sent_at };
  if (sends.some((row) => !stopIds.has(metaOf(row).scheduled_service_id))) {
    return { setText, reply: null, ambiguous: true };
  }
  const { excludeUnresolvedSendReservations } = require('./messaging/review-ask-reservation');
  const { isStandaloneMessageRow } = require('../utils/call-link-override');
  // Select the true newest inbound first (no SQL standalone filter) so a newer
  // standalone reply marks the thread ambiguous instead of falling back to an older customer text.
  const reply = await excludeUnresolvedSendReservations(conn('sms_log')
    .where({ direction: 'inbound', from_phone: customerPhone, to_phone: lineNumber })
    .where('created_at', '>', mine.sent_at))
    .orderBy('created_at', 'desc')
    .first('customer_id', 'message_body', 'created_at', 'metadata', 'twilio_sid');
  if (!reply) return { setText, reply: null, ambiguous: false };
  const replyMeta = metaOf(reply);
  if (isStandaloneMessageRow({ metadata: reply.metadata })
    || (reply.customer_id && String(reply.customer_id) !== String(customerId))
    || (replyMeta.scheduled_service_id && !stopIds.has(replyMeta.scheduled_service_id))) {
    return { setText, reply: null, ambiguous: true };
  }
  return { setText, reply: await replyForCaller(conn, reply, { from: customerPhone, role }), ambiguous: false };
}

// The reply as this caller may read it: card, bank and sign-in details stay with the office (services/tech-visit-texts.js).
// `role` 'admin' reads the text itself; anyone else, or no role, gets the technician's view.
async function replyForCaller(conn, row, { from, role }) {
  const body = await require('./tech-visit-texts').incomingTextForTechnician(conn, {
    from, body: row.message_body, messageSid: row.twilio_sid, at: row.created_at,
  }, role);
  const { media } = metaOf(row);
  return { body: body.slice(0, REPLY_PREVIEW_CHARS), receivedAt: row.created_at, mediaCount: Array.isArray(media) ? media.length : 0 };
}

const isOnSiteSetTextRow = (row) => row.customer_id == null
  && metaOf(row).contact_target === 'onsite'
  && Boolean(metaOf(row).set_text_kind);

function hasConflictingOnSiteSend(sends, mine, stopIds) {
  const mineMs = new Date(mine.sent_at).getTime();
  return sends.some((row) => {
    const meta = metaOf(row);
    if (isOnSiteSetTextRow(row) && !stopIds.has(meta.scheduled_service_id)) return true;
    const rowMs = new Date(row.sent_at).getTime();
    if (!Number.isFinite(rowMs) || !Number.isFinite(mineMs) || rowMs <= mineMs) return false;
    return row.customer_id != null || meta.contact_target !== 'onsite' || !stopIds.has(meta.scheduled_service_id);
  });
}

function isConflictingOnSiteReply(reply, stopIds) {
  if (reply.customer_id != null) return true;
  const replyVisitId = metaOf(reply).scheduled_service_id;
  return Boolean(replyVisitId && !stopIds.has(replyVisitId));
}

async function setTextReplyForOnSite(conn, { onsitePhone, lineNumber, visitIds, role, now = new Date() }) {
  const stopIds = new Set(visitIds);
  const since = new Date(now.getTime() - REPLY_WINDOW_MS);
  const { _internals: { sha256 } } = require('./messaging/audit');
  const sends = (await conn('messaging_audit_log')
    .where({ to_hash: sha256(onsitePhone), entry_point: 'tech_line_text' })
    .whereNotNull('sent_at')
    .whereNotNull('provider_message_id')
    .where('sent_at', '>=', since)
    .orderBy('sent_at', 'desc')
    .select('customer_id', 'sent_at', 'metadata', 'provider_message_id', 'blocked_code'))
    .filter((row) => metaOf(row).fromNumber === lineNumber && deliveredSetText(row));
  const mine = sends.find((row) => isOnSiteSetTextRow(row) && stopIds.has(metaOf(row).scheduled_service_id));
  if (!mine) return { setText: null, reply: null, ambiguous: false };
  const kind = metaOf(mine).set_text_kind;
  const setText = { kind, label: setTextLabel(kind), sentAt: mine.sent_at };
  if (hasConflictingOnSiteSend(sends, mine, stopIds)) {
    return { setText, reply: null, ambiguous: true };
  }
  const { excludeUnresolvedSendReservations } = require('./messaging/review-ask-reservation');
  const reply = await excludeUnresolvedSendReservations(conn('sms_log')
    .where({ direction: 'inbound', from_phone: onsitePhone, to_phone: lineNumber })
    .where('created_at', '>', mine.sent_at))
    .orderBy('created_at', 'desc')
    .first('customer_id', 'message_body', 'created_at', 'metadata', 'twilio_sid');
  if (!reply) return { setText, reply: null, ambiguous: false };
  if (isConflictingOnSiteReply(reply, stopIds)) return { setText, reply: null, ambiguous: true };
  return { setText, reply: await replyForCaller(conn, reply, { from: onsitePhone, role }), ambiguous: false };
}

function setTextOptions() {
  return SET_TEXT_KINDS.map((kind) => ({ kind, label: SET_TEXTS[kind].label }));
}

function onSiteSetTextOptions() {
  return ONSITE_SET_TEXT_KINDS.map((kind) => ({ kind, label: SET_TEXTS[kind].label }));
}

module.exports = {
  SET_TEXT_KINDS,
  ONSITE_SET_TEXT_KINDS,
  isSetTextKind,
  isOnSiteSetTextKind,
  setTextLabel,
  setTextOptions,
  onSiteSetTextOptions,
  renderSetText,
  setTextClaimKey,
  openSetTextVisit,
  setTextReply,
  setTextReplyForOnSite,
  _test: { greeting, REPLY_WINDOW_MS },
};
