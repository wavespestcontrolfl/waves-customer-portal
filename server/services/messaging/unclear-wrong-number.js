'use strict';

// "Sorry wrong number" from a customer on file (owner 2026-12-24, "build the opt out fix"): most often the customer
// texted the wrong person, so their texts stay on and one office alert asks a person to check the number.
//
// The webhook decides this ONCE, here, and stamps the saved text (sms_log.metadata.wrong_number_unclear). Every later
// reader of a saved text asks loggedOptCommand below, so none of them re-applies an opt-out the webhook let through.
// detectSmsOptCommand itself is unchanged by this module: a caller that does not know the sender still reads an opt-out.
//
// Anything not plainly the sender's own slip stays an opt-out, for everyone (when unsure, unsubscribe).

const db = require('../../models/db');
const logger = require('../logger');
const { detectSmsOptCommand } = require('./opt-out-detector');

const NONE = Object.freeze({ action: null });

// Words around "wrong number" that say nothing about whose number it is.
const FILLER = /\b(?:(?:i\s+)?(?:didn'?t|did\s+not)\s+mean\s+to\s+(?:text|message|call|bother)\s+(?:you|u)|so|very|sorry|apologies|my\s+(?:bad|mistake|apologies)|oops|whoops|oh|ok|okay|hi|hello|hey|lol|haha|thanks|thank\s+you|please|(?:no|don'?t)\s+worry|no\s+(?:worries|problem)|never\s*mind|nvm|disregard|ignore)\b/gi;
// The clause itself, once the filler is gone: the two words alone, or the sender's own call or text.
const BARE = /^wrong number$/;
const OWN_SLIP = /^(?:(?:just|think|must|may|might|have|had|got|accidentally|mistakenly|i|we)\s+)*(?:called|dialed|dialled|rang|texted|messaged)\s+(?:a\s+|the\s+)?wrong number$/;
const I_HAVE_IT = /^(?:i|we)\s+(?:(?:just|think|must|may|might|i|we)\s+)*(?:have|had|got)\s+(?:a\s+|the\s+)?wrong number$/;
// Anywhere else in the message, any of these leaves the text an opt-out: stop wording, a denial, a question about who
// is texting, words to or about us, or words about the phone itself.
const ANY_DOUBT = new RegExp([
  'stop\\w*', 'quit', 'cancel\\w*', 'end', 'remove\\w*', 'delete\\w*', 'block\\w*', 'unsub\\w*', 'opt\\s*out', 'revoke',
  'leave\\s+me', 'lose\\s+(?:my|this)', '(?:me|this)\\s+off', 'list', 'report\\w*', 'spam', 'scam',
  'not', 'never', 'no\\s*one', 'nobody', 'none', 'no\\s+(?:\\w+\\s+){1,3}here', 'no\\s+longer', "\\w+n't", '(?:do|does|did|is|was|are|ai|ca|wo)nt',
  'who(?:s|se|m)?', 'wrong', 'person', 'name\\w*', 'you', 'your', 'yours', 'u', 'ur', "y'?all", 'waves',
  'this\\s+is', 'number\\w*', 'phone', 'cell', 'line', 'new\\s+owner', 'changed?', 'used\\s+to', 'belong\\w*', 'moved', 'sold',
  'numero', 'equivocad\\w*', 'soy',
].map((word) => `\\b(?:${word})\\b`).join('|'), 'i');

const plain = (text) => String(text || '').replace(/[\u2018\u2019]/g, "'").replace(/[^\p{L}\p{N}'"\u201C\u201D]+/gu, ' ').trim();
const withoutFiller = (clause) => plain(plain(clause).replace(FILLER, ' ')).toLowerCase();
const isOwnSlip = (clause) => [BARE, OWN_SLIP, I_HAVE_IT].some((shape) => shape.test(clause));

// True when the text only says the sender reached the wrong number, and nothing else in it casts doubt.
function isUnclearWrongNumber(body) {
  const clauses = String(body || '').split(/[.!?;:,\n\r\u2013\u2014]+|\s-+\s|\s+(?=(?:ok|okay|but)\b)/i).map(withoutFiller).filter(Boolean);
  const rest = clauses.filter((clause) => !isOwnSlip(clause));
  if (rest.length === clauses.length) return false;
  return !ANY_DOUBT.test(rest.join(' . ')) && detectSmsOptCommand(rest.join('. ')).action !== 'opt_out';
}

// The one live customer this phone names, in any of their phone fields, when Waves is texting them now; else null. A
// shared phone, an applicant's phone, a number a text linked by itself that no one confirmed, or texts already off is null.
async function customerWithTextsOn(customer, from) {
  if (customer?.sharedPhoneLinked) return null;
  const knownCaller = require('../../utils/known-caller-phone');
  const onFile = await knownCaller.findOnlyKnownCallerCustomer(db, from, ['id', 'first_name', 'last_name']);
  if (!onFile || (customer && String(onFile.id) !== String(customer.id))) return null;
  if (!customer && !(await knownCaller.findOnlyVoiceKnownCallerCustomer(db, from))) return null;
  if (await require('../../utils/recruiting-thread-scope').isRecruitingPhone(from)) return null;
  const suppressed = await db('messaging_suppression').where({ phone: require('../../utils/phone').toE164(from), active: true }).first('phone');
  if (suppressed) return null;
  const prefs = await db('notification_prefs').where({ customer_id: onFile.id }).first('sms_enabled');
  return prefs?.sms_enabled === false ? null : onFile;
}

/**
 * The webhook's one opt-command decision: the command, the customer to check when the text was let through as an
 * unclear wrong number, and what its sms_log row must carry so later readers agree. A failed lookup reads as today (opt out).
 */
async function decideOptCommand({ body, from, customer, isReaction, standaloneReply }) {
  const asBefore = { command: detectSmsOptCommand(body), unclearWrongNumber: null, logMetadata: {} };
  if (isReaction || standaloneReply || !isUnclearWrongNumber(body)) return asBefore;
  try {
    const onFile = await customerWithTextsOn(customer, from);
    if (onFile) return { command: NONE, unclearWrongNumber: onFile, logMetadata: { wrong_number_unclear: true } };
  } catch (err) {
    logger.warn(`[sms-compliance] unclear wrong-number lookup failed (${err?.code || err?.name || 'error'}); keeping the opt-out`);
  }
  return asBefore;
}

// The opt command of a SAVED text (sms_log message_body + metadata), honoring the webhook's decision.
function loggedOptCommand(row) {
  let meta = row?.metadata;
  if (typeof meta === 'string') {
    try { meta = JSON.parse(meta); } catch { meta = null; }
  }
  return meta?.wrong_number_unclear === true ? NONE : detectSmsOptCommand(row?.message_body || '');
}

function buildWhy(body) {
  const { breaksAlertRules } = require('../admin-alert-compose');
  const { redactedWords, whyWithQuote } = require('../admin-alert-names');
  const said = redactedWords(body).replace(/!+/g, '.').replace(/[.\s]+$/u, '');
  const quoted = whyWithQuote({ lead: 'They texted ', quote: said, tail: '; their texts are still on.' });
  return breaksAlertRules(quoted) ? 'They texted that this is a wrong number; their texts are still on.' : quoted;
}

/**
 * The office alert for a text decideOptCommand let through. One per message, so a webhook replay adds none. It stays
 * open until a person closes it or the number is suppressed (admin-alert-sms-consent-relevance.js). `alreadyAlerted`:
 * it stands, so the ordinary text alert only rings the phones, as `bellCustomer`. Never throws.
 */
async function raiseWrongNumberCheck({ unclearWrongNumber: onFile, customer, body, messageSid }) {
  if (!onFile) return { alreadyAlerted: false, bellCustomer: customer };
  try {
    const { raiseAdminAlert, breaksAlertRules } = require('../admin-alert-compose');
    const { fitAction, fullName, redactedWords } = require('../admin-alert-names');
    const named = fitAction('Comms', fullName(onFile) || 'a customer', customer
      ? [(n) => `check if ${n} changed numbers`, (n) => `check ${n} number`]
      : [(n) => `check the second phone for ${n}`, (n) => `check ${n} second phone`]);
    const written = await raiseAdminAlert('inbound_sms', {
      area: 'Comms',
      action: breaksAlertRules(named) ? 'check if a customer changed numbers' : named,
      why: buildWhy(body),
      severity: 'needs-you',
      // A second phone's texts are not in the customer's own thread.
      link: `/admin/communications?${customer ? `thread=${customer.id}&` : ''}message=${encodeURIComponent(messageSid)}`,
      subject: { type: 'customer', id: String(onFile.id) },
      doneWhen: 'wrong_number_checked',
      who: 'person',
      contact: true,
      ...require('../alert-call-button').callButtonField({ smsSid: messageSid, close: 'handled' }),
    }, {
      bell: true,
      dedupeKey: `sms-wrong-number:${messageSid}`,
      detail: `Message: "${redactedWords(body).slice(0, 500)}"\nTheir texts are still on. If someone else has this number now, change it on the customer's record.`,
      metadata: { customerId: onFile.id, messageSid },
    });
    if (written?.id || written?.suppressed || written?.deduped) return { alreadyAlerted: true, bellCustomer: onFile };
  } catch (err) {
    logger.warn(`[twilio-webhook] wrong-number check alert failed (${err.code || err.name})`);
  }
  return { alreadyAlerted: false, bellCustomer: customer };
}

module.exports = { isUnclearWrongNumber, decideOptCommand, loggedOptCommand, raiseWrongNumberCheck };
