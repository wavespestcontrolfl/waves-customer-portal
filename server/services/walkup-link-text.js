/**
 * Text me the link (owner 2026-12-21 "ok go, build"; GATE_WALKUP_LINK_TEXT, dark). A person types their own number on
 * a staff phone and gets one text with the link of the Quote code's page, to fill in later.
 *
 * The screen is theirs to read, so every refusal is the same line: it never says whether a number is a customer, has
 * opted out or already asked. The number alone makes no customer and no lead. The link names no technician, so a
 * forwarded one credits nobody. A contact a technician typed stays email only (messaging/validators/walkup-email-only.js
 * looks the number up because of this entry point).
 */
const db = require('../models/db');
const logger = require('./logger');
const { toE164, isValidNanpNumber } = require('../utils/phone');
const { lockSmsPhone } = require('../utils/customer-comms-lock');
const { isWithinSendWindowET } = require('./messaging/send-window');
const { isRealProviderSend } = require('./sms-auto-send');
const { holderTurnedTextsOff } = require('./assessment-report-text');

const DAY_MS = 24 * 60 * 60 * 1000;
const STAFF_DAILY_LIMIT = 20;
const FIRST_REPLY_STANDS_DOWN_MS = 14 * DAY_MS;
const CREDIT_MS = 14 * DAY_MS;
const MESSAGE_TYPE = 'walkup_quote_link';
const LINK = 'https://www.wavespestcontrol.com/walkup/?utm_source=tech_walkup&utm_medium=sms';
const BODY = `Waves: here is the quote link you asked for: ${LINK} Reply STOP to opt out.`;
const CONSENT_TEXT = 'By tapping Text me the link, you ask Waves to send one text with your quote link. Message and data rates may apply.';

class LinkTextRefusal extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const cannotText = () => new LinkTextRefusal(409, 'We could not text that number. Scan the code instead.');

// A claim nobody settled may have gone out, so it counts like a sent one.
const asked = (database, sinceMs) => database('walkup_link_texts').whereIn('outcome', ['claimed', 'sent'])
  .where('created_at', '>=', new Date(Date.now() - sinceMs));

async function claim(staff, phone, textsOff) {
  return db.transaction(async (trx) => {
    await lockSmsPhone(trx, phone); // the lock the form's automatic reply takes, so the two never both go
    // One staff member's tries go one by one. Each counts, refused ones too, so the screen is no way to test numbers.
    await trx('technicians').where({ id: staff.technicianId }).forNoKeyUpdate().first('id');
    const [{ count }] = await trx('walkup_link_texts').where({ requested_by: staff.technicianId })
      .where('created_at', '>=', new Date(Date.now() - DAY_MS)).count('id as count');
    if (Number(count) >= STAFF_DAILY_LIMIT) return null;
    const refused = textsOff || await asked(trx, DAY_MS).where({ phone }).first('id');
    const [row] = await trx('walkup_link_texts').insert({
      phone,
      requested_by: staff.technicianId,
      technician_id: staff.techRole === 'technician' ? staff.technicianId : null,
      consent_text: CONSENT_TEXT,
      outcome: refused ? 'failed' : 'claimed',
    }).returning('id');
    return refused ? null : row.id;
  });
}

const settle = (id, patch) => db('walkup_link_texts').where({ id }).update(patch);

async function deliver(id, phone) {
  try {
    return await require('./messaging/send-customer-message').sendCustomerMessage({
      to: phone,
      body: BODY,
      channel: 'sms',
      audience: 'lead',
      purpose: 'missed_call_followup',
      identityTrustLevel: 'phone_provided_unverified',
      consentBasis: { status: 'transactional_allowed', source: 'walkup_link_text' },
      entryPoint: 'walkup_link_text',
      metadata: { original_message_type: MESSAGE_TYPE, walkup_link_text_id: id },
      // Again at the last step: they may have turned texts off since the first look.
      preDispatchCheck: async () => (await holderTurnedTextsOff(phone) ? { ok: false, code: 'SMS_OPTED_OUT', reason: 'texts are off' } : { ok: true }),
    });
  } catch (err) {
    logger.warn(`[walkup-link-text] send failed: ${err.code || err.name || 'error'}`);
    return err.providerOutcome || { sent: false, deliveryOutcome: 'uncertain' };
  }
}

/** One text to the number the person typed. `staff` is the signed-in request (technicianId, techRole). */
async function sendLink(staff, { phone: typed }) {
  if (!isValidNanpNumber(typed)) throw new LinkTextRefusal(422, 'Check the number. It needs 10 digits.');
  const phone = toE164(typed); // after the check: it would quietly drop an extra digit
  if (!isWithinSendWindowET(new Date())) throw cannotText();
  const id = await claim(staff, phone, await holderTurnedTextsOff(phone));
  if (!id) throw cannotText();
  const result = await deliver(id, phone);
  if (isRealProviderSend(result)) {
    await settle(id, { outcome: 'sent', sent_at: new Date() });
    return { sent: true };
  }
  // Proved unsent (texting switched off answers sent with no outcome): the number may try again. No clear answer: the
  // claim stays and nothing is sent twice.
  if (result.deliveryOutcome === 'not_sent' || (result.sent && !result.deliveryOutcome)) {
    await settle(id, { outcome: 'failed' });
    throw cannotText();
  }
  throw new LinkTextRefusal(502, 'We are not sure it went. Check your phone, or scan the code.');
}

/** True while the form's automatic first text must stay quiet: this number just got, or may have got, a link text. */
async function hasRecentLinkText(phone, database = db) {
  const normalized = toE164(phone);
  return Boolean(normalized && await asked(database, FIRST_REPLY_STANDS_DOWN_MS).where({ phone: normalized }).first('id'));
}

/**
 * The technician whose phone texted this number its quote link: { id, name, role, via: 'text', late }, or null. The
 * newest text decides, also when an office login sent it or its outcome is unknown: those credit nobody. A sent text
 * counts for 14 days (owner 2026-12-21), measured when the form arrived; after that `late` is true and the office decides.
 * A failed lookup is null.
 */
async function technicianOfLinkText(phone, { database = db, receivedAt = new Date() } = {}) {
  if (!isValidNanpNumber(phone)) return null; // toE164 would cut a longer number down to somebody else's
  const normalized = toE164(phone);
  try {
    const newest = await database('walkup_link_texts').where({ phone: normalized }).whereIn('outcome', ['claimed', 'sent'])
      .where('created_at', '<=', receivedAt).orderBy('created_at', 'desc').first('technician_id', 'outcome', 'sent_at');
    if (newest?.outcome !== 'sent' || !newest.technician_id || newest.sent_at > receivedAt) return null;
    const tech = await require('./lead-webhook-intake').resolveWalkupTech(newest.technician_id, { database });
    return tech && { ...tech, via: 'text', late: receivedAt - new Date(newest.sent_at) > CREDIT_MS };
  } catch (err) {
    logger.warn(`[walkup-link-text] technician lookup failed: ${err.code || err.name || 'error'}`);
    return null;
  }
}

module.exports = { sendLink, hasRecentLinkText, technicianOfLinkText, LinkTextRefusal, CONSENT_TEXT, BODY, STAFF_DAILY_LIMIT };
