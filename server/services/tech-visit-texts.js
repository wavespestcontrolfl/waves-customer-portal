/**
 * Technician Visit Brief: the customer's texts since the last visit (GATE_TECH_VISIT_TEXTS).
 *
 * Read-only. One customer, one window (textWindowStart: ET midnight of the day of the customer's last completed visit, or of 7
 * days before the visit date when that reaches further back, never more than 120 days; up to now), sms_log only: no call_log,
 * no transcript, no model call. Every row is sorted into one of three bins by textVerdict():
 *   show    a plain customer reply, or an office text of a visit-related type with no money word in it;
 *   hidden  money or unknown: counted, the body never leaves this module;
 *   skip    noise the technician does not need (reminders, tapbacks, opt-in words, failed sends): not counted.
 * A card number, a labeled card / bank detail or a link hides the whole text. An outbound type that is in neither list is hidden, so a type added later stays out until someone lists it here.
 */
const { addETDays, etDateString, parseETDateTime } = require('../utils/datetime-et');
const { dateOnlyString } = require('../utils/date-only');
const { scrubPansDetailed, scrubSegments, luhnValid } = require('../utils/pan-scrub');
const { scrubNoteText } = require('../utils/note-secret-scrubber');
const { scrubSecretText } = require('../utils/secret-text-scrubber');
const { isSmsReaction } = require('./sms-intent');
const { excludeRecruitingSmsLog } = require('../utils/recruiting-thread-scope');
const { excludeUnresolvedSendReservations } = require('./messaging/review-ask-reservation');
const { isPaymentScopedText } = require('./payment-status-contract');
const { findShortenerHost } = require('./comms-lint');
const { normalizeForLinkCheck } = require('./messaging/sms-link-policy');
const psl = require('psl');
const TWILIO_NUMBERS = require('../config/twilio-numbers');

const WINDOW_DAYS = 7;
// Owner 2026-11-27: "any text from the last visit or 7 days before the visit". The window never reaches past this.
const MAX_WINDOW_DAYS = 120;
const MAX_TEXTS = 40;
const PAGE_SIZE = 200;
const MAX_PAGES = 5;
// Only these image types are ever signed: a PDF or any other document is never linked.
const IMAGE_TYPES = new Set(['image/jpeg', 'image/jpg', 'image/png', 'image/webp', 'image/heic', 'image/heif', 'image/gif']);

const SHOW_INBOUND_TYPES = new Set(['inbound', 'domain_lead', 'van_lead', 'reschedule_reply']);
const SHOW_OUTBOUND_TYPES = new Set([
  'manual', 'ai_approved', 'ai_revised', 'ai_autosent', 'ai_assistant_reply', 'auto_reply', 'customer_reply',
  'appointment_rescheduled', 'appointment_cancelled', 'reschedule_reply', 'reschedule_series_confirmation',
  'rain_out_moved_v2', 'rain_out_moved_v3', 'rain_out_moved_v4', 'rain_out_moved_day_v1', 'rain_out_moved_day_v2',
  'rain_out_moved_custom_v1', 'rain_out_moved_custom_v2', 'rain_out_customer_pick_v1', 'rain_out_customer_pick_v2',
  'prep_info', 'prep_guide', 'lawn_watering_instruction',
]);
// Not money, and not worth a technician's attention: dropped without a count.
const QUIET_TYPES = new Set([
  'sms_reaction', 'opt_in', 'opt_out', 'help_request', 'recipient_optin_request',
  'appointment_reminder', 'appointment_reminder_72h', 'reminder', 'reminder_24h', 'reminder_72h',
  'confirmation', 'appointment_confirmation', 'tech_en_route', 'review_request', 'review', 'review_followup',
]);
// Statuses an outbound text may carry once it left (customer-activity-timeline.js OUTBOUND_LEFT).
const OUTBOUND_LEFT = ['', 'sent', 'queued', 'accepted', 'delivered', 'read', 'failed', 'undelivered'];
// An outbound text is shown only in a state that reached the customer: the timeline's list without its two failure states and without
// the blank legacy status (a blank status proves nothing reached anyone).
const SENT_STATUSES = new Set(OUTBOUND_LEFT.filter((status) => status !== '' && status !== 'failed' && status !== 'undelivered'));

// bill, invoice, charge, card, payment, pay, paid, refund, price, cost, balance, owe, a dollar amount; plus the plain
// forms of the same words a customer types (autopay, receipt, deposit, cash, venmo, zelle, fee).
const MONEY_WORDS = /\b(bills?|billed|billing|invoices?|invoiced|charges?|charged|charging|cards?|payments?|pay|pays|paying|paid|payable|refunds?|refunded|prices?|priced|pricing|costs?|balance|balances|owe|owes|owed|owing|autopay|receipts?|deposits?|cash|venmo|zelle|fees?)\b/i;
const DOLLAR_AMOUNT = /\$\s?\d|\b\d[\d,]*(\.\d{1,2})?\s*(dollars?|bucks)\b/i;

// Card or bank details a customer may text: a labeled CVV / security code / expiry, a routing or account number.
const CREDENTIAL_WORDS = /\b(?:cvv2?|cvc2?|cid|security code|card code|expir(?:y|es|ation|ing)|exp\.? date|valid (?:thru|through)|routing)\b|\bexp\b\.?[^\n]{0,12}?\d{1,2}\s*[/-]\s*\d{2,4}|\b(?:account|acct|acc|bank|checking|savings)\b[^\n]{0,24}?\d(?:[\s.-]?\d){5,}|\b(?:account|acct)\.?\s*(?:number|no\.?|#)|\b\d{8,17}\b/i;
// A link: a customer-action link (reschedule, pay, estimate, portal) works without a login, and a technician must never
// read one that belongs to another visit of the customer. Any text carrying a URL, a www. address or a short link is held back.
const LINK = /https?:\/\/|\bwww\.|\b[a-z0-9-]+\.(?:com|net|org|io|co|us|app|link|ly|me|info|biz)\b/i;

function hasMoneyWords(body) {
  const text = String(body || '');
  return MONEY_WORDS.test(text) || DOLLAR_AMOUNT.test(text);
}

// A card number (the repo's PAN detector, spoken and spaced forms included) or a labeled card / bank detail.
// A scheme-less address on any real public suffix (photos.example.dev/yard, example.dev): every dotted host-shaped token, read from a
// normalized copy (full-width dots, zero-width joins, percent-encoding), is checked against the public suffix list. A token whose last
// label is not a listed suffix ("done.Thanks") is prose. Over-hiding a sentence that glues two words around a real suffix is accepted.
function hasPublicHost(body) {
  const lower = normalizeForLinkCheck(String(body || '')).toLowerCase();
  const hosts = lower.match(/(?:[a-z0-9][a-z0-9-]*\.)+[a-z]{2,}/g) || [];
  return hosts.some((host) => psl.parse(host).listed);
}

function hasLink(body) {
  // A bare shortened link (is.gd/abc, rb.gy/x) has no scheme and may sit outside the list below: the repo's shortener recognizer
  // (comms-lint.js: its host list plus the short-host fingerprint) covers the rest.
  return LINK.test(String(body || '')) || Boolean(findShortenerHost(body)) || hasPublicHost(body);
}

// A sign-in or verification code (a bank, Google, a login): the access-code reader's own verification wording, plus login and
// passcode forms it does not list. A gate or door code ("gate code is 1234") is not one of these.
const SIGN_IN_CODE = /\botp\b|\b(?:log[- ]?in|sign[- ]?in|passcode|pass code|login)\b[^.?!\n]{0,24}\bcodes?\b|\bpasscodes?\b|\bcodes?\b[^.?!\n]{0,24}\b(?:log[- ]?in|sign[- ]?in)\b/i;
function hasSignInCode(body) {
  const text = String(body || '');
  return SIGN_IN_CODE.test(text) || require('./access-code-capture').VERIFICATION_CONTEXT.test(text);
}

// Any Unicode decimal digit (Arabic-Indic, Devanagari, full-width, ...) as its ASCII digit: Nd characters sit in contiguous sets of ten
// starting at zero, so the value is the distance from the start of the run, modulo ten.
function asciiDigit(ch) {
  const cp = ch.codePointAt(0);
  let start = cp;
  while (/\p{Nd}/u.test(String.fromCodePoint(start - 1))) start -= 1;
  return String((cp - start) % 10);
}

// One reading of a body for every number screen: NFKC (full-width digits and letters), zero-width characters removed, typographic
// dashes as "-".
function normalizedBody(body) {
  return String(body || '').normalize('NFKC').replace(/[\u00ad\u200b-\u200f\u2060\ufeff]/g, '').replace(/[\u2010-\u2015\u2212]/g, '-')
    .replace(/\p{Nd}/gu, asciiDigit);
}

// What cannot be a credential: a clock time (h:mm, h:mm am/pm), a numeric date (11/26, 11/26/2026) and a month-name date (Nov 26).
// "1030am" is not exempt.
const TIME_OF_DAY = /\b\d{1,2}:\d{2}(?:\s?[ap]\.?m\.?)?(?!\d)/gi;
const NUMERIC_DATE = /\b\d{1,2}\/\d{1,2}(?:\/\d{2,4})?(?!\d)/g;
const NAMED_DATE = /\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+\d{1,2}(?:st|nd|rd|th)?(?!\d)/gi;

// A run of 3 or more digits, spaces, dashes and dots between digits collapsed first ("12 34", "1-2-3"). A gate or door code, a house
// number, a phone number or a ZIP all land here: the texts list never carries a number that could open something, and the brief's own
// access block (which enforces property and visit) is where a technician gets a code.
function hasNumberRun(body) {
  const text = normalizedBody(body).replace(NAMED_DATE, ' x ').replace(NUMERIC_DATE, ' x ').replace(TIME_OF_DAY, ' x ');
  return /\p{Nd}{3,}/u.test(text.replace(/(?<=\p{Nd})[\s.-]{1,3}(?=\p{Nd})/gu, ''));
}

function hasCardCredentials(body) {
  // Typographic dashes and full-width digits read as the plain ones, as the card and SSN screens expect.
  const text = normalizedBody(body);
  // scrubNoteText reads a normalized copy (typographic dashes, full-width digits) and also finds SSNs, tokens and keys.
  // scrubSecretText: labelled secrets in prose ("My OTP is 123456", "password: x", a PIN) and known secret formats.
  return CREDENTIAL_WORDS.test(text) || hasSignInCode(text) || scrubSecretText(text).removed > 0 || scrubPansDetailed(text).count > 0 || scrubNoteText(text).removed > 0;
}

// Payment talk the two checks above miss: a check, PayPal, past due, a transfer, and Spanish, French or Portuguese words.
const PAYMENT_PHRASES = /\b(?:auto[- ]?pay|pay\s?pal|cash\s?app|money|transactions?|(?:my|our)\s+che(?:ck|que)s?(?![- ]?(?:in(?!\s+(?:the|your|an?)\b)|up|ups|list|lists)\b)|past\s+due|overdue|delinquent|collections?|ach|e-?check|bank\s+transfer|wire\s+transfer|direct\s+debit|credit\s+memo|stripe|quickbooks|dues|(?:take|accept)\s+(?:(?:a|the|my|our|your)\s+)?che(?:ck|que)s?\s+for|(?:paper|personal|business|cashier'?s?)\s+check|check\s+(?:payment|number|#|in\s+the\s+mail|is\s+in\s+the\s+mail|mailed|cleared|bounced|returned|payable|for\s+\$)|(?:mail(?:ed|ing)?|send(?:ing)?|sent|wrote|write|writing|left|leave|drop(?:ped|ping)?|deposit(?:ed|ing)?|cash(?:ed|ing)?)\s+(?:a\s+|the\s+|my\s+|our\s+|your\s+)?checks?)\b/i;
// A check given, taken or received ("do you take checks", "did you receive the check"), and not one to do on the visit ("get the
// check done", "swing by, check the trap", "give it a check for ants").
const CHECK_TENDERED = new RegExp([
  /\b(?:take|accept|giv(?:e|en|ing)|gave|put|bring|brought|hand(?:ed)?|receiv(?:e|ed|ing)|g[eo]t|gotten|by|with|via)\s+/,
  /(?:(?:you|u|him|her|them)\s+)?(?:(?:a|the|my|our|your|another|that)\s+)?che(?:ck|que)s?\b/,
  /(?![-\s]*(?:in\b(?!\s+(?:the|your|my|an?)\b)|ups?\b|lists?\b|valves?\b|marks?\b|done\b|finished\b|scheduled\b|engine\b|out\b|of\b|around\b|inside\b|outside\b|behind\b|the\b|my\b|our\b|it\b|if\b|on\s+(?!the\s+(?:door|porch|counter|table)\b)|for\s+(?!\$|\d{2,}|the\s+(?:service|visit|bill|balance|month|quarter)\b|your\b|this\b|last\b)))/,
].map((part) => part.source).join(''), 'i');
const FOREIGN_MONEY_WORDS = /(?<![\p{L}])(?:pag(?:o|os|ar|ue|u[eé]|ó|amos|aron|ado|ada|amento|amentos|ou|uei)|paiements?|pay[ée]e?s?|factura|facturas|fatura|faturas|facture|factures|saldo|saldos|solde|dinero|dinheiro|argent|cobr(?:o|os|ar|amos|aron|ado|ada|anza|é|ó)|tarjeta|cart[aã]o|deuda|d[ií]vida|dette|reembols\p{L}*|rembours\p{L}*)(?![\p{L}])/iu;

// The one rule for a text a technician never reads (owner 2026-11-29): Messages, the notification card and the lock screen.
function isBillingBody(body) {
  const text = String(body || '');
  return hasMoneyWords(text) || hasCardCredentials(text) || PAYMENT_PHRASES.test(text) || CHECK_TENDERED.test(text) || FOREIGN_MONEY_WORDS.test(text);
}

// Kinds of text about money. The same words filter the SQL readers of `messages`.
const TECH_HIDDEN_BILLING_TYPE_RE = '(invoice|payment|billing|autopay|dunning|collection|receipt|balance|card_on_file|card_request|card_expir|card_declin|card_fail|card_enroll|prepay|setup_fee|refund|charge|statement|payer|bank_verif|ach_|late_payment)';
const HIDDEN_BILLING_TYPE = new RegExp(TECH_HIDDEN_BILLING_TYPE_RE, 'i');

function isTechnicianHiddenBillingMessage(row) {
  const meta = row?.metadata && typeof row.metadata === 'object' ? row.metadata : {};
  if (HIDDEN_BILLING_TYPE.test(String(row?.message_type || '')) || HIDDEN_BILLING_TYPE.test(String(meta.original_message_type || ''))) return true;
  if (meta.billingDeliveryCategory) return true;
  const body = String(row?.body || '');
  return Boolean(body) && isBillingBody(body);
}

// A record id or a phone number on its own can look like a card number.
const BARE_ID_OR_PHONE = /^(\+?\d{10,11}|[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i;

// Is a suggested reply, or anything sent along with it, about money? Every string in it is read, so the text it
// answers and the notes beside it count too. `kinds` are its intent or purpose, such as "billing_question".
function isBillingDraft(draft, ...kinds) {
  if (kinds.some((kind) => HIDDEN_BILLING_TYPE.test(String(kind || '')))) return true;
  if (typeof draft === 'string') return !BARE_ID_OR_PHONE.test(draft) && isBillingBody(draft);
  return Boolean(draft) && typeof draft === 'object' && Object.values(draft).some((part) => isBillingDraft(part));
}

// What a technician reads in place of such a text. An admin who holds a technician line reads the text itself.
const BILLING_NOTE = 'A billing message. The office has it.';
const textForTechnician = (body, role) => (role !== 'admin' && isBillingBody(body) ? BILLING_NOTE : String(body || '').trim());

// A card number can come as several short texts, and no one of them reads as a card. Read with the same phone's other texts within
// half an hour, a text is such a piece when together they hold a card number (sequenceHeldIds, or the digits of texts in a row with
// any words between them), or when it is numbers only and another one is too or names card details ("CVV is"). One numbers-only
// text alone (a gate code) is not a piece.
const NUMBERS_NEAR_MS = 30 * 60 * 1000;
const HAS_NUMBER = /\d|\b(?:zero|oh|one|two|three|four|five|six|seven|eight|nine)\b/i;
function isNumbersOnly(body) {
  const text = normalizedBody(body).trim();
  return /^[\d\s./#*-]+$/.test(text) && text.replace(/\D/g, '').length >= 3;
}

const digitsKey = (phone) => String(phone || '').replace(/\D/g, '').slice(-10);
const phoneForms = (phone) => [String(phone), `+1${digitsKey(phone)}`];

// The logged texts near one text, without that text itself: by its sid, or with no sid (a saved card, trimmed and cut) the first with the same words.
function nearbyTexts(text, logged) {
  const near = logged.filter((row) => digitsKey(row.from_phone) === digitsKey(text.from)
    && Math.abs(new Date(row.created_at) - new Date(text.at)) <= NUMBERS_NEAR_MS && !(text.sid && row.twilio_sid === text.sid));
  const own = text.sid ? -1 : near.findIndex((row) => String(row.message_body || '').trim().startsWith(String(text.body || '').trim()));
  return near.filter((_row, i) => i !== own);
}

// The digits of consecutive number-carrying texts, this one among them, make a card number (19 digits at most).
function digitsJoinToCard(rows) {
  const digits = rows.map((row) => ({ own: row.id === 'this', text: normalizedBody(row.message_body).replace(/\D/g, '') })).filter((row) => row.text);
  const own = digits.findIndex((row) => row.own);
  if (own < 0) return false;
  for (let from = Math.max(0, own - 18); from <= own; from += 1) {
    let joined = '';
    for (let to = from; to < digits.length && joined.length < 19; to += 1) {
      joined += digits[to].text;
      if (to > from && to >= own && /^[2-6]\d{12,18}$/.test(joined) && luhnValid(joined)) return true;
    }
  }
  return false;
}

function isPieceNear(text, logged) {
  const others = nearbyTexts(text, logged);
  if (isNumbersOnly(text.body) && others.some((row) => isNumbersOnly(row.message_body) || hasCardCredentials(row.message_body))) return true;
  const asRow = (id, body, at) => ({ id, direction: 'inbound', message_body: body, created_at: new Date(at) });
  const rows = [...others.map((row, i) => asRow(i, row.message_body, row.created_at)), asRow('this', text.body, text.at)].sort((a, b) => a.created_at - b.created_at);
  return sequenceHeldIds(rows).has('this') || digitsJoinToCard(rows);
}

// Which of `texts` ({ from, body, at, sid }) are such pieces, as a list of true / false. Read from the text log and not from the
// list at hand: the other pieces can be on another page, on another Waves number, or outside a search. A failed read counts every
// text with a number in it as a piece.
async function numberPieces(conn, texts) {
  const asked = texts.filter((text) => text.from && HAS_NUMBER.test(normalizedBody(text.body)));
  if (!asked.length) return texts.map(() => false);
  const times = asked.map((text) => new Date(text.at).getTime());
  try {
    const logged = await conn('sms_log').where({ direction: 'inbound' }).whereIn('from_phone', [...new Set(asked.flatMap((text) => phoneForms(text.from)))])
      .whereBetween('created_at', [new Date(Math.min(...times) - NUMBERS_NEAR_MS), new Date(Math.max(...times) + NUMBERS_NEAR_MS)])
      .select('from_phone', 'message_body', 'created_at', 'twilio_sid');
    return texts.map((text) => asked.includes(text) && isPieceNear(text, logged));
  } catch {
    return texts.map((text) => asked.includes(text));
  }
}

// The same answer for texts known by an id (a saved alert holds only cleaned words): the ids that are pieces. `column` is
// 'twilio_sid' or 'id'.
async function numberPieceIds(conn, column, ids) {
  if (!ids.length) return new Set();
  try {
    const rows = await conn('sms_log').where({ direction: 'inbound' }).whereIn(column, ids).select('id', 'from_phone', 'message_body', 'created_at', 'twilio_sid');
    const pieces = await numberPieces(conn, rows.map((row) => ({ from: row.from_phone, body: row.message_body, at: row.created_at, sid: row.twilio_sid })));
    return new Set(rows.filter((_row, i) => pieces[i]).map((row) => String(row[column])));
  } catch {
    return new Set(ids);
  }
}

async function isPieceOfNumber(conn, { from, body, messageSid }) {
  // An incoming text may not be in the log yet, so it never counts itself ('none' matches no logged sid).
  const [piece] = await numberPieces(conn, [{ from, body, at: new Date(), sid: messageSid || 'none' }]);
  return piece;
}

async function incomingTextForTechnician(conn, text, role) {
  return role !== 'admin' && await isPieceOfNumber(conn, text) ? BILLING_NOTE : textForTechnician(text.body, role);
}

function parseMetadata(value) {
  if (!value) return {};
  if (typeof value === 'object') return value;
  try { return JSON.parse(value) || {}; } catch { return {}; }
}

function mediaOf(row) {
  const media = parseMetadata(row.metadata).media;
  return Array.isArray(media) ? media : [];
}

const isImageType = (type) => IMAGE_TYPES.has(String(type || '').split(';')[0].trim().toLowerCase());

// The customer's image attachments, counted by content type even when the upload left no stored object, so a missing photo is
// reported. Only an item with a stored key can be signed (signedPhotos).
function photosOf(row) {
  if (row.direction !== 'inbound') return [];
  return mediaOf(row).filter((item) => item && isImageType(item.contentType));
}

// An app notification a device accepted is logged in sms_log (status 'sent', from_phone 'push', metadata.channel 'push'): it is
// not a text, so it is neither shown nor counted (the same check customer-activity-timeline.js makes).
function isPushProof(row) {
  return String(row.from_phone || '').toLowerCase() === 'push' || String(parseMetadata(row.metadata).channel || '').toLowerCase() === 'push';
}

// The tech-line composer (services/tech-line-texts.js) sends 'manual' from the technician's own line with his id as the sender
// (sms_log.admin_user_id), and leaves no metadata mark on the row. Both of those are what the row records, and an automated
// send of type 'manual' has no technician id: so a manual text with a sender id from a registered technician line is his own.
const isTechLineText = (row) => Boolean(row.admin_user_id) && TWILIO_NUMBERS.fieldTech.some((line) => line.number === row.from_phone);

const isEnforcedSpam = (row) => parseMetadata(row.metadata).spam_verdict?.enforced === true;

// Noise that is neither shown nor counted: quiet types, push records, tapbacks, screened spam, texts that never left.
function isNoise(row) {
  const inbound = row.direction === 'inbound';
  if (QUIET_TYPES.has(row.message_type || '') || isPushProof(row)) return true;
  if (inbound) return isSmsReaction(row.message_body) || isEnforcedSpam(row);
  if (!SENT_STATUSES.has(String(row.status || '').toLowerCase())) return true;
  // 'manual' is also what marketing, retention and follow-up sends are stored as: it counts as written by a person only with the
  // composer's metadata.human_authored stamp (as sms-gratitude-context.js reads it) or as a technician's own text from his line.
  return (row.message_type || '') === 'manual' && parseMetadata(row.metadata).human_authored !== true && !isTechLineText(row);
}

// Held back and counted: a type off the allow-list, money, card or bank details, a number, a link, or one of the customer's STORED
// access codes (every property's). `codes` is the list of stored codes, normalized (NFKC, digits as ASCII, lowercase).
// A code matches when it stands alone: a non-letter, non-digit character or the edge of the text on both sides ("gate is 12.",
// "(ab7)", "'blue'"); a code of 1 character is ignored. A code stored with punctuation also matches without it ("1234#" as "1234").
function normalizedCode(code) {
  return normalizedBody(code).toLowerCase().trim();
}

function matcherFor(codes) {
  const esc = (c) => c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const terms = new Set();
  for (const code of codes.map(normalizedCode)) {
    if (code.length > 1) terms.add(code);
    const bare = code.replace(/[^\p{L}\p{N}]/gu, '');
    if (bare.length > 1) terms.add(bare);
  }
  if (!terms.size) return null;
  return new RegExp(`(?<![\\p{L}\\p{N}])(?:${[...terms].map(esc).join('|')})(?![\\p{L}\\p{N}])`, 'u');
}

function mentionsStoredCode(body, codes) {
  return Boolean(codes) && codes.test(normalizedBody(body).toLowerCase());
}

// The one body screen for any free text a technician may read (the texts here, and the Visit Brief's "Customer asked" items):
// a billing text (isBillingBody), card / bank / credential / sign-in / secret cues, a run of 3+ digits (times and dates exempt), a link, payment-scoped
// text, and the customer's stored access codes. 'held' = never shown; 'ok' = passed every screen. `codes` is readStoredCodes' matcher.
function screenBodyForTechnician(body, { codes = null } = {}) {
  const held = isBillingBody(body) || hasNumberRun(body) || hasLink(body) || isPaymentScopedText(body) || mentionsStoredCode(body, codes);
  return held ? 'held' : 'ok';
}

function isHeldBack(row, codes = null) {
  if (!(row.direction === 'inbound' ? SHOW_INBOUND_TYPES : SHOW_OUTBOUND_TYPES).has(row.message_type || '')) return true;
  return screenBodyForTechnician(row.message_body, { codes }) === 'held';
}

// 'show' | 'hidden' | 'skip' for one sms_log row ({ direction, message_type, status, message_body, metadata }).
// `withPhotos` (GATE_TECH_VISIT_TEXT_PHOTOS): a customer's photo with no words shows, as its image only.
function textVerdict(row, { withPhotos = false, codes = null } = {}) {
  if (isNoise(row)) return 'skip';
  if (isHeldBack(row, codes)) return 'hidden';
  // No words: shown only as a customer's image, and only with the photo switch on. Words that a screen above hid keep the row hidden.
  if (!String(row.message_body || '').trim()) return withPhotos && photosOf(row).length ? 'show' : 'skip';
  return 'show';
}

// ET midnight, 7 ET calendar days before the visit's scheduled date. Never a fixed UTC offset.
function windowStart(scheduledDate) {
  const day = dateOnlyString(scheduledDate);
  if (!day) return null;
  const noon = parseETDateTime(`${day}T12:00`);
  return parseETDateTime(`${etDateString(addETDays(noon, -WINDOW_DAYS))}T00:00`);
}

// Where the texts start (owner 2026-11-27): ET midnight of the customer's last completed visit before the viewed day (a
// completed record or a completed appointment, the later of the two), or the 7-day start when that is earlier, never earlier than MAX_WINDOW_DAYS before the visit. A record of the viewed day is not "the
// last visit". No earlier visit, or a failed read, keeps the 7-day start.
async function textWindowStart(db, svc) {
  const sevenDay = windowStart(svc.scheduled_date);
  if (!sevenDay || !svc.customer_id) return sevenDay;
  const day = dateOnlyString(svc.scheduled_date);
  const noon = parseETDateTime(`${day}T12:00`);
  const floor = parseETDateTime(`${etDateString(addETDays(noon, -MAX_WINDOW_DAYS))}T00:00`);
  // Two sources: a completed record, and a completed appointment (one can exist without the other). The later day wins.
  // Either read failing keeps the 7-day start: a partial answer could name an older day and widen the window.
  let failed = false;
  const lastOf = async (read) => {
    try {
      const row = await read();
      return row?.last ? dateOnlyString(row.last) : null;
    } catch {
      failed = true;
      return null;
    }
  };
  const fromRecords = await lastOf(() => db('service_records')
    .where('customer_id', svc.customer_id)
    .whereRaw("COALESCE(status, 'completed') = 'completed'")
    .where('service_date', '<', day)
    .max('service_date as last')
    .first());
  const fromVisits = await lastOf(() => db('scheduled_services')
    .where('customer_id', svc.customer_id)
    .where('status', 'completed')
    .where('scheduled_date', '<', day)
    .max('scheduled_date as last')
    .first());
  if (failed) return sevenDay;
  const last = [fromRecords, fromVisits].filter(Boolean).sort().pop() || null;
  if (!last) return sevenDay;
  const lastStart = parseETDateTime(`${last}T00:00`);
  if (!(lastStart < sevenDay)) return sevenDay;
  return lastStart < floor ? floor : lastStart;
}

// The photos the customer sent (GATE_TECH_VISIT_TEXT_PHOTOS), as short-lived signed links. Only a stored object (S3 key) is
// ever linked: a provider URL is never returned, and a photo that cannot be signed is left out.
async function signedPhotos(row, sign) {
  const media = photosOf(row).filter((item) => item.key);
  if (!media.length) return [];
  // Stored objects only: any url / providerUrl on the item is dropped first, so a failed signature can never fall back to one.
  const signed = await sign(media.map(({ url, providerUrl, ...stored }) => stored));
  return signed
    .filter((item) => item.url)
    .map((item) => ({ url: item.url, contentType: item.contentType || null }));
}

// A scheduled send is two rows: the queue parent (promoted to 'sent' when the text leaves) and the provider row that names
// it in metadata.scheduled_sms_log_id (as customer-activity-timeline.js). Keep the provider row, drop the parent.
function withoutQueueParents(rows) {
  const parents = new Set(rows.map((row) => parseMetadata(row.metadata).scheduled_sms_log_id).filter(Boolean).map(String));
  return rows.filter((row) => !parents.has(String(row.id)));
}

// One customer's sms_log rows in the window, the way every sms_log reader builds them: no recruiting threads, no unresolved
// send reservations, and a scheduled send's queue parent left out when its provider row is there.
function visibleWindowQuery(db, customerId, start, now) {
  const query = db('sms_log as sl')
    .where('sl.customer_id', customerId)
    .where('sl.created_at', '>=', start)
    .where('sl.created_at', '<=', now)
    .whereNotExists(function providerTwin() {
      this.select(1).from('sms_log as twin')
        .where('twin.direction', 'outbound')
        .whereRaw('twin.customer_id = sl.customer_id')
        .whereRaw('twin.id <> sl.id')
        .whereRaw("twin.metadata->>'scheduled_sms_log_id' = sl.id::text")
        .whereRaw(`LOWER(COALESCE(twin.status, '')) IN (${OUTBOUND_LEFT.map(() => '?').join(', ')})`, OUTBOUND_LEFT)
        .modify((q) => excludeUnresolvedSendReservations(q, 'twin'));
    });
  return excludeUnresolvedSendReservations(excludeRecruitingSmsLog(query, 'sl.message_type'), 'sl');
}

// The window's rows, newest first, read in pages (at most MAX_PAGES x PAGE_SIZE) so a run of reminders newer than a
// customer's instruction cannot push it out of view. Classification happens after, over every row read.
async function windowRows(db, customerId, start, now) {
  const rows = [];
  const seen = new Set();
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const batch = await visibleWindowQuery(db, customerId, start, now)
      .orderBy('sl.created_at', 'desc')
      .orderBy('sl.id', 'desc')
      .limit(PAGE_SIZE)
      .offset(page * PAGE_SIZE)
      .select('sl.id', 'sl.direction', 'sl.message_body', 'sl.message_type', 'sl.status', 'sl.from_phone', 'sl.admin_user_id', 'sl.metadata', 'sl.created_at');
    for (const row of batch) if (!seen.has(row.id)) { seen.add(row.id); rows.push(row); }
    if (batch.length < PAGE_SIZE) break;
  }
  return withoutQueueParents(rows);
}

// Inbound texts that must be withheld because of the texts around them: a card number sent a few digits at a time (the repo's
// cross-segment detector reads the customer's inbound texts in order, on normalized bodies; each text it masks or empties took part), and
// a reply of only 1-2 digits right after an inbound text that a credential, secret, sign-in, card or number screen held back ("my
// verification code is" ... "48").
const SHORT_DIGITS_ONLY = /^[^\p{L}\p{N}]*\p{Nd}{1,2}[^\p{L}\p{N}]*$/u;
function sequenceHeldIds(rows) {
  const inbound = rows
    .filter((row) => row.direction === 'inbound' && typeof row.message_body === 'string' && row.message_body)
    .sort((a, b) => (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0) || String(a.id).localeCompare(String(b.id)));
  const bodies = inbound.map((row) => normalizedBody(row.message_body));
  const { segments } = scrubSegments(bodies.map((text) => ({ text })));
  const held = new Set();
  let previousHeld = false;
  inbound.forEach((row, i) => {
    const sequence = segments[i].text !== bodies[i] || (SHORT_DIGITS_ONLY.test(bodies[i]) && previousHeld);
    if (sequence) held.add(row.id);
    previousHeld = sequence || hasCardCredentials(bodies[i]) || hasNumberRun(bodies[i]);
  });
  return held;
}

// The customer's stored access codes: every property's gate, garage and lockbox codes (property_preferences, all rows) and every code
// filed in customer_access_codes (any status: a dismissed code is still a code). Returns the matcher (null = none stored), or false when
// either read failed: then nothing about the customer's texts is returned at all.
async function readStoredCodes(db, customerId) {
  try {
    const prefs = await db('property_preferences').where({ customer_id: customerId })
      .select('neighborhood_gate_code', 'property_gate_code', 'garage_code', 'lockbox_code');
    const filed = await db('customer_access_codes').where({ customer_id: customerId }).whereNotNull('code').select('code');
    return matcherFor(prefs.flatMap((row) => Object.values(row)).concat(filed.map((row) => row.code)).filter(Boolean));
  } catch {
    return false;
  }
}

async function visitTexts(db, svc, { now = new Date(), sign = null, withPhotos = false } = {}) {
  if (!svc.customer_id || !windowStart(svc.scheduled_date)) return { texts: [], hidden: 0 };
  const signer = sign || ((media) => require('./sms-media').signMediaForClient(media));
  // The stored codes first: when they cannot be read, no text is read, shown or signed.
  const codes = await readStoredCodes(db, svc.customer_id);
  if (codes === false) return { unavailable: true, texts: [], hidden: 0 };
  const start = await textWindowStart(db, svc);
  const rows = await windowRows(db, svc.customer_id, start, now);
  let hidden = 0;
  const shown = [];
  const sequenceRows = sequenceHeldIds(rows);
  for (const row of rows) {
    const verdict = sequenceRows.has(row.id) ? 'hidden' : textVerdict(row, { withPhotos, codes });
    if (verdict === 'hidden') hidden += 1;
    else if (verdict === 'show') shown.push(row);
  }
  const texts = await Promise.all(shown.slice(0, MAX_TEXTS).reverse().map(async (row) => ({
    id: row.id,
    direction: row.direction,
    at: row.created_at,
    body: row.message_body || '',
    photos: withPhotos ? await signedPhotos(row, signer) : [],
    photoCount: photosOf(row).length,
  })));
  return { texts, hidden, since: etDateString(start) };
}

module.exports = { TECH_HIDDEN_BILLING_TYPE_RE, isTechnicianHiddenBillingMessage, isBillingDraft, sequenceHeldIds, screenBodyForTechnician, readStoredCodes, textVerdict, hasMoneyWords, hasCardCredentials, isBillingBody, BILLING_NOTE, textForTechnician, isPieceOfNumber, incomingTextForTechnician, numberPieces, numberPieceIds, hasLink, hasNumberRun, windowStart, textWindowStart, visitTexts, WINDOW_DAYS, MAX_WINDOW_DAYS, MAX_TEXTS, MAX_PAGES, PAGE_SIZE };
