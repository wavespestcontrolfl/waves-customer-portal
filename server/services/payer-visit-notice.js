/**
 * "Email and text payer" on New Appointment (owner 2026-12-30, GATE_PAYER_VISIT_NOTICE): the person who pays for a visit is
 * told once, when it is booked. It goes to the payer's AP email and AP phone, whichever they have, and never to the customer.
 * It never carries a price, the customer's name or number, notes, codes or a link.
 *
 * askForPayerNotice writes the ask with the booking, in its transaction (payer_visit_notices, one row a booking and channel,
 * on its first visit). sendPayerVisitNotice sends them after the save. A payer reached by neither rings a bell
 * (PAYER_NOT_TOLD_KIND); nothing is sent again, because nobody can tell whether an unclear one arrived.
 *
 * Moved and canceled visits send nothing: the office tells the payer.
 */
const crypto = require('node:crypto');
const db = require('../models/db');
const logger = require('./logger');
const { fitAction } = require('./admin-alert-names');
const { excludeHeld } = require('./visit-hold');
const { isRecognizedSwflTown } = require('./address-validation/shared-resolver');
const { nextSendWindowOpenET } = require('./messaging/send-window');
const { etDateString, dateOnlyString, sameDayWindowElapsed } = require('../utils/datetime-et');
const { googleMailboxIdentity, withSmsConsentLock } = require('../utils/customer-comms-lock');
const { arrivalWindowRange, formatSmsTimeRange } = require('../utils/sms-time-format');
const { STREET_SPLIT_SUFFIXES, splitStreetLineUnit, splitUnitFirstLine } = require('../utils/address-normalizer');
const { PAYER_VISIT_NOTICE_CATEGORY } = require('../constants/email-replay-exclusions');

const TABLE = 'payer_visit_notices';
const TEMPLATE_KEY = 'payer.visit_booked';
const PURPOSE = 'payer_visit_notice';
const DEFERRED_ENTRY_POINT = 'payer_visit_notice_deferred';
const OPEN_STATUSES = ['pending', 'confirmed', 'en_route', 'on_site'];

const gateLive = () => require('../config/feature-gates').payerVisitNoticeLive();
const clean = (value) => String(value ?? '').trim();
const last10 = (value) => clean(value).replace(/\D/g, '').slice(-10);

// Who pays for this visit, by the rule its invoice will use; null when the customer does. A failed read throws.
async function payerOf(conn, visit) {
  const payers = require('./payer');
  const { payerId } = await payers.resolveForInvoice({ database: conn, customerId: visit.customer_id, scheduledServiceId: visit.id, throwOnError: true });
  return payerId ? payers.getPayer(payerId, conn) : null;
}

const NOT_TOLD = 'The payer was not told about this visit';

// The same mailbox, also when Google reads two spellings as one (dots, +tag, googlemail.com).
const sameInbox = (a, b) => a === b || (googleMailboxIdentity(a) !== null && googleMailboxIdentity(a) === googleMailboxIdentity(b));

// The payer's address on this channel, or '' when there is none to use. The customer's own never counts, however it was typed.
function addressOf(channel, payer, customer) {
  if (channel === 'text') {
    const { to = '' } = require('./messaging/validators/payer-recipient').payerTextNumber(payer, customer);
    return last10(to) === last10(customer.secondary_phone) ? '' : to;
  }
  const email = clean(payer.ap_email).toLowerCase();
  return sameInbox(email, clean(customer.email).toLowerCase()) ? '' : email;
}

// Does this visit's completion bill the payer? The rules completion itself uses: the amount, and whether an invoice is made at all.
function billsPayer(visit, customer) {
  const lane = require('./billing-lane');
  const mode = customer.billing_mode;
  const visitFacts = { serviceType: visit.service_type, isCallback: visit.is_callback === true };
  const { kind, amount } = lane.predictCompletionBilling({
    ...visitFacts, lane: lane.resolveBillingLane(customer).mode, billingMode: mode, payerBilled: true,
    estimatedPrice: visit.estimated_price, primaryLinePrice: visit.primary_line_price, isRecurring: visit.is_recurring === true,
    monthlyRate: customer.monthly_rate, perApplicationFee: customer.per_application_fee,
  });
  return kind === 'payer' && Number(amount) > 0 && require('./complete-scheduled-service').shouldAutoInvoiceCompletion({
    ...visitFacts, invoiceAmount: Number(amount), hasVisitPrice: Number(visit.estimated_price) > 0,
    createInvoiceOnComplete: visit.create_invoice_on_complete === true, waveguardTier: customer.waveguard_tier,
    explicitMembership: mode === 'monthly_membership', explicitPerVisitLane: ['per_visit', 'one_time'].includes(mode),
    perApplicationBilling: mode === 'per_application', annualPrepayBilling: mode === 'annual_prepay',
    autoInvoicePricedVisits: process.env.GATE_AUTOINVOICE_PRICED_VISITS === 'true',
  });
}

// The street is typed text, and what follows it can be a unit, a code or "key under mat". Only a plain street line is ever said:
// a house number, a name of one to four words, a street type, a direction. Every number after the first is part of the road's name.
const TYPES = new Set([...STREET_SPLIT_SUFFIXES, 'bend', 'crescent', 'isle', 'square', 'view']);
const FULL_TYPES = new Set(['street', 'st', 'avenue', 'ave', 'road', 'rd', 'drive', 'dr', 'boulevard', 'blvd', 'lane', 'ln', 'court', 'ct', 'circle', 'cir',
  'way', 'place', 'pl', 'terrace', 'ter', 'trail', 'trl', 'parkway', 'pkwy', 'highway', 'hwy', 'loop', 'lp']);
const ACCESS_WORD = /\b(code|combo|pin|keypad|lockbox|passcode|password|in|on|at|by|under|behind|through|inside|outside|enter|use|rear)\b/i;
const DIRECTION = /^(n|s|e|w|ne|nw|se|sw|north|south|east|west)\.?$/i;
function isPlainStreet(street) {
  const [, road] = street.match(/^\d+[A-Z]?\s+(.+)$/i) || [];
  if (!road || ACCESS_WORD.test(road)) return false;
  const words = road
    .replace(/\b(state road|county road|us highway|us hwy|highway|hwy|sr|cr|us)[\s-]*\d{1,3}\b/gi, 'Numbered Road')
    .replace(/\b\d{1,3}(st|nd|rd|th)\b/gi, 'Numbered').split(/\s+/);
  while (words.length > 1 && DIRECTION.test(words[0])) words.shift();
  while (words.length > 1 && DIRECTION.test(words[words.length - 1])) words.pop();
  const plain = words.map((word) => word.toLowerCase().replace(/\.$/, ''));
  return plain.length >= 2 && plain.length <= 5 && plain.every((word) => /^[a-z]+(['-][a-z]+)*$/.test(word))
    && TYPES.has(plain[plain.length - 1])
    && !plain.slice(1, -1).some((word) => FULL_TYPES.has(word)) // nothing after "Sample Lane"
    && !plain.slice(1, -2).some((word) => TYPES.has(word)); // "Palm Cove Cir" is a street, "Palm Cove key on walk" is not
}

// Why the notice may not go for this visit as it is now, or null. It says a visit is coming and that its bill goes to the payer.
function refusalOf({ visit, customer, payer, facts, payerId, to }) {
  if (!payer || String(payer.id) !== String(payerId)) return `${NOT_TOLD}: who pays changed while you were booking.`;
  const day = dateOnlyString(visit.scheduled_date);
  if (day < etDateString() || sameDayWindowElapsed(day, visit.window_end || visit.window_start)) return `${NOT_TOLD}: its time has passed.`;
  if (!billsPayer(visit, customer)) return `${NOT_TOLD}: no bill will go to them.`;
  if (!facts.service || !isPlainStreet(facts.street)) return `${NOT_TOLD}: check the address and service name.`;
  return to ? null : `${NOT_TOLD}: they have no email or phone of their own.`;
}

// What is said and to whom, as one hash. `start` stands for the arrival time, because whether it is said can change until it goes.
function wordsOf({ visit, customer, channel, to, facts: { arrival: _said, street, property, home, ...fixed } }) {
  const half = (parts) => crypto.createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32);
  return half([channel, to, customer.id, dateOnlyString(visit.scheduled_date), fixed]) + half([street, property, home]);
}

/**
 * In the booking's transaction. The form sends the id of the payer it showed, never an address. It also says which ways its
 * switch named (notifyPayerBy), and no other is used. Only a signed-in admin's own request counts: a booking another tool makes has no techRole. What will be said, and to whom, is fixed here (notice_key), so a
 * change made before it goes out stops it. Whatever goes wrong here goes to `warnings`; the booking stands.
 */
async function askForPayerNotice(trx, { req, visit, warnings }) {
  const payerId = req.body.notifyPayerId;
  if (!payerId || req.techRole !== 'admin' || !gateLive()) return;
  try {
    await trx.transaction(async (savepoint) => {
      const customer = await savepoint('customers').where({ id: visit.customer_id }).first();
      const payer = await payerOf(savepoint, visit);
      const facts = await factsOf({ visit, customer }, savepoint);
      const notices = payer ? ['email', 'text'].filter((channel) => [].concat(req.body.notifyPayerBy).includes(channel)).map((channel) => ({ visit, customer, facts, channel, to: addressOf(channel, payer, customer) })).filter(({ to }) => to) : [];
      const refusal = refusalOf({ visit, customer, payer, facts, payerId, to: notices.length });
      if (refusal) warnings.push(refusal);
      else await savepoint(TABLE).insert(notices.map((notice) => ({ scheduled_service_id: visit.id, channel: notice.channel, payer_id: payer.id, notice_key: wordsOf(notice) })));
    });
  } catch (err) {
    logger.error(`[payer-visit-notice] ask for visit ${visit.id} not saved: ${err.code || err.name}`);
    warnings.push(`${NOT_TOLD}.`);
  }
}

// A booking answered by moving a plan visit creates nothing, so there is nothing to tell the payer about on its own.
function movedVisitAnswer(req, answer) {
  if (!req.body.notifyPayerId || !gateLive()) return answer;
  return { ...answer, warnings: [...(answer.warnings || []), `${NOT_TOLD}: their next visit moved instead.`] };
}

// What this visit's payer would be told now, or null when the customer pays.
async function noticeOf(conn, visit, channel) {
  const customer = await conn('customers').where({ id: visit.customer_id }).first();
  const payer = await payerOf(conn, visit);
  return payer && { visit, customer, payer, channel, to: addressOf(channel, payer, customer), facts: await factsOf({ visit, customer }, conn) };
}

// The notice of a visit that is still on and still bills this payer, as it would be said now.
async function standingNotice(conn, visitId, channel, payerId) {
  const visit = await excludeHeld(conn('scheduled_services').where({ id: visitId }).whereIn('status', OPEN_STATUSES)).first();
  const notice = visit && await noticeOf(conn, visit, channel);
  return notice && !refusalOf({ ...notice, payerId }) ? notice : null;
}

/**
 * The unsent notice of this visit on this channel when it still says what was fixed at the booking, to the same address; else
 * null. Read before the send and again at the provider: the visit moved, was canceled or put on hold, the payer or their address
 * changed, or the gate went off, and it does not go.
 */
async function loadNotice(visitId, channel, conn = db) {
  if (!gateLive() || !visitId) return null;
  const row = await conn(TABLE).where({ scheduled_service_id: visitId, channel }).whereNull('sent_at').first('payer_id', 'notice_key');
  const notice = row && await standingNotice(conn, visitId, channel, row.payer_id);
  if (!notice) return null;
  // An attached estimate can set the visit's address right after the booking saves, so the address counts once the key is claimed.
  const [fixed, claimed] = row.notice_key.split(':');
  const counts = claimed ? 64 : 32;
  return wordsOf(notice).slice(0, counts) === fixed.slice(0, counts) ? { ...notice, key: row.notice_key } : null;
}

// "8:00 to 10:00 AM", "11:00 AM to 1:00 PM"; '' when the visit has no set time.
function arrivalText(start) {
  const range = arrivalWindowRange(start);
  if (!range) return '';
  const [from, to] = formatSmsTimeRange(range).split(' - ');
  return `${from.slice(-2) === to.slice(-2) ? from.slice(0, -3) : from} to ${to}`;
}

// "1200 Sample Lane" from "1200 Sample Lane Apt 4" and "Apt 4, 1200 Sample Lane": a unit can hold a code, so none is named.
const streetOf = (line) => splitStreetLineUnit(splitUnitFirstLine(line)?.rest || line).street;

// May the arrival time be said? By the rule for the customer's own screens; a failed read says only the day.
async function customerHasTime(conn, visit) {
  const verdict = (await require('./time-promise').loadTimeDisplay(conn, [visit])).get(visit.id);
  return verdict?.showHour === true && !verdict.failed;
}

// The visit's facts as the payer reads them: the service only by a name from our own list ('' when it is typed text), the home as
// the technician's stop shows it, the arrival time only when the customer is told one too.
async function factsOf({ visit, customer }, conn = db) {
  const home = require('./service-report/report-identity-snapshot').resolveVisitAddress({ visit, customer });
  const start = await require('./reservation-arrival').arrivalStartForService(conn, visit);
  const street = streetOf(clean(home.line1));
  const service = clean(visit.service_type).replace(/ Service$/, ''); // "Quarterly Pest Control", as approved
  const listed = service && await conn('services').whereIn('name', [service, `${service} Service`]).first('id');
  return {
    service: listed ? service : '',
    street,
    property: /^[a-z .'-]+$/i.test(clean(home.city)) && isRecognizedSwflTown(home.city) ? `${street}, ${clean(home.city)}` : street,
    dateLabel: visit.is_recurring ? 'First visit' : 'Date',
    date: new Date(`${dateOnlyString(visit.scheduled_date)}T12:00:00Z`)
      .toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', timeZone: 'UTC' }),
    arrival: await customerHasTime(conn, visit) ? arrivalText(start) : '',
    start, // not said as such: `arrival` says it, when it may
    home, // not said: tells two units of one street address apart
  };
}

const textBody = ({ service, street, dateLabel, date, arrival }) => `Hello! Waves booked ${service} at ${street}. `
  + `${dateLabel}: ${date}${arrival && `, arriving ${arrival}`}. The bill comes to you. Questions? Reply here.`;

const emailPayload = ({ service, street, property, dateLabel, date, arrival }) => ({
  street, service_name: service, property, arrival,
  first_visit: dateLabel === 'First visit' ? date : '', visit_date: dateLabel === 'Date' ? date : '',
});

// The same words to the same person are one notice, so a second tap, or Save again after a lost answer, never repeats it. A visit
// booked again after the first was canceled, moved or given to another payer is news, so each such one starts a new key.
async function claimKey(notice) {
  const words = wordsOf(notice);
  const same = await db(`${TABLE} as n`).join('scheduled_services as v', 'v.id', 'n.scheduled_service_id').where('n.notice_key', 'like', `${words}:%`)
    .select('v.id', 'n.notice_key');
  let key = `${words}:${same.length}`;
  for (const { id, notice_key: used } of same) {
    const other = await standingNotice(db, id, notice.channel, notice.payer.id);
    if (other && wordsOf(other) === words) key = used; // that booking still stands and says the same
  }
  await db(TABLE).where({ scheduled_service_id: notice.visit.id, channel: notice.channel }).update({ notice_key: key });
  return key;
}

const CHANGED = { ok: false, code: 'PAYER_VISIT_NOTICE_CHANGED', reason: 'the visit or its payer changed' };

// The last step before a provider, in `trx`: the customer, payer and visit rows are held until the provider has answered, so none
// can change between this check and the send. The notice still stands, and a time it says may still be said.
async function whileItStands({ visit, customer, payer, channel, facts }, trx, send) {
  await trx('customers').where({ id: customer.id }).forShare().first('id');
  await trx('payers').where({ id: payer.id }).forShare().first('id');
  await trx('scheduled_services').where({ id: visit.id }).forShare().first('id');
  const now = await loadNotice(visit.id, channel, trx);
  if (!now || (facts.arrival && now.facts.arrival !== facts.arrival)) return CHANGED;
  return send();
}

async function sendEmail(notice, key) {
  const { visit, payer, to, facts } = notice;
  const result = await require('./email-template-library').sendTemplate({
    templateKey: TEMPLATE_KEY, to, payload: emailPayload(facts), recipientType: 'payer', recipientId: String(payer.id),
    triggerEventId: `${PURPOSE}:${visit.id}`, idempotencyKey: `${PURPOSE}:${key}`, suppressProviderErrorLog: true,
    categories: [PAYER_VISIT_NOTICE_CATEGORY],
    withProviderHandoff: (dispatch) => db.transaction((trx) => whileItStands(notice, trx, async () => {
      await dispatch(trx);
      return { ok: true };
    })),
  });
  return result?.sent === true;
}

// Sent by the save, not by hand, so it keeps to 8 AM to 8 PM, whatever the shared window's own gate says (send-window.js
// ALWAYS_IN_WINDOW). The visit rides in metadata: `appointmentId` would record the arrival time as promised to the customer.
function sendText(notice, key, scheduledSmsLogId) {
  const { visit, customer, to, facts } = notice;
  return require('./messaging/send-customer-message').sendCustomerMessage({
    to, body: textBody(facts), channel: 'sms', audience: 'customer', purpose: PURPOSE, customerId: customer.id, entryPoint: PURPOSE,
    metadata: {
      original_message_type: PURPOSE, notificationEventKey: `${PURPOSE}:${key}`, payer_visit_id: visit.id,
      ...(scheduledSmsLogId ? { scheduled_sms_log_id: scheduledSmsLogId } : {}), // how the queue finds its own delivery
    },
    // Under the lock a STOP takes, so one that lands first is seen.
    withSmsHandoff: (dispatch) => withSmsConsentLock(db, { phone: to, customerId: customer.id }, (trx) => whileItStands(notice, trx, () => dispatch(trx))),
  });
}

const accepted = (outcome) => outcome?.sent === true && outcome.deliveryOutcome === 'accepted';
const markSent = (visitId, channel) => db(TABLE).where({ scheduled_service_id: visitId, channel }).update({ sent_at: db.fn.now() });

// Booked at night: the text waits on the scheduled-text queue for the window to open, and the bell waits half an hour more.
async function holdText({ visit, customer, to, facts }, nextAllowedAt) {
  const at = new Date(nextAllowedAt);
  await db.transaction(async (trx) => {
    await trx('sms_log').insert({
      customer_id: customer.id, direction: 'outbound', from_phone: require('../config/twilio-numbers').getOutboundNumber(), to_phone: to,
      message_body: textBody(facts), status: 'scheduled', scheduled_for: at, message_type: PURPOSE,
      metadata: JSON.stringify({ entry_point: DEFERRED_ENTRY_POINT, requires_registered_dispatch: true, replay_purpose: PURPOSE, original_message_type: PURPOSE, payer_visit_id: visit.id }),
    });
    await trx(TABLE).where({ scheduled_service_id: visit.id, channel: 'text' }).update({ due_at: new Date(at.getTime() + 30 * 60000) });
  });
}

/** messaging/deferred-replay-registry.js: the held text when the window opens, read and checked again, under the same key. */
async function replayHeldText({ payer_visit_id: visitId, scheduled_sms_log_id: scheduledSmsLogId }) {
  const notSent = (code, retryable) => ({ sent: false, blocked: true, deliveryOutcome: 'not_sent', code, reason: code, retryable });
  let notice;
  try {
    notice = await loadNotice(visitId, 'text');
    if (notice && await toldAlready(visitId, 'text', notice.key)) return notSent('PAYER_VISIT_NOTICE_ALREADY_SENT', false);
  } catch (err) {
    logger.warn(`[payer-visit-notice] visit ${visitId} held text not re-read: ${err.code || err.name}`);
    return notSent('PAYER_VISIT_NOTICE_CHECK_FAILED', true);
  }
  if (!notice) return notSent('PAYER_VISIT_NOTICE_CHANGED', false);
  const outcome = await sendText(notice, notice.key, scheduledSmsLogId);
  if (accepted(outcome)) await markSent(visitId, 'text');
  return outcome;
}

// The same notice already accepted by the provider, for this booking or one saved twice: never again, even if it was later undelivered.
async function toldAlready(visitId, channel, key) {
  if (!await db(TABLE).where({ notice_key: key, channel }).whereNotNull('sent_at').first('sent_at')) return false;
  await markSent(visitId, channel);
  return true;
}

async function sendOn(channel, visitId) {
  try {
    const notice = await loadNotice(visitId, channel);
    if (!notice) return;
    const key = await claimKey(notice);
    if (await toldAlready(visitId, channel, key)) return;
    const outcome = channel === 'email' ? null : await sendText(notice, key);
    // A hold at the provider itself, as the window closes, carries no time.
    if (outcome?.code === 'QUIET_HOURS_HOLD') await holdText(notice, outcome.nextAllowedAt || nextSendWindowOpenET());
    if (outcome ? accepted(outcome) : await sendEmail(notice, key)) await markSent(visitId, channel);
  } catch (err) {
    logger.warn(`[payer-visit-notice] visit ${visitId} ${channel} not sent: ${err.code || err.name || 'error'}`); // never the address
  }
}

/** After the booking is saved, one at a time: each holds a connection while it sends. One failing never stops the other; a payer
 *  reached by neither rings the bell. */
async function sendPayerVisitNotice(visitId) {
  await sendOn('email', visitId);
  await sendOn('text', visitId);
}

/** messaging/validators/payer-recipient.js, at the pipeline and again at the provider: is `to` this notice's payer? */
async function isNoticePhone({ to, customerId, metadata }, conn) {
  const notice = await loadNotice(metadata?.payer_visit_id, 'text', conn);
  return notice !== null && String(notice.customer.id) === String(customerId) && last10(notice.to) === last10(to);
}

// Asked for, two minutes past due and not known to have reached the payer either way, while they still pay for it. A second save
// of the same booking is told by the first one's notice.
async function loadNotTold() {
  const visits = await excludeHeld(db('scheduled_services as v'), 'v')
    .whereIn('v.status', OPEN_STATUSES).where('v.scheduled_date', '>=', etDateString())
    .whereRaw(`EXISTS (SELECT 1 FROM ${TABLE} n WHERE n.scheduled_service_id = v.id)`)
    .whereRaw(`NOT EXISTS (SELECT 1 FROM ${TABLE} n WHERE n.scheduled_service_id = v.id AND n.due_at >= now() - interval '2 minutes')`)
    .whereRaw(`NOT EXISTS (SELECT 1 FROM ${TABLE} s JOIN ${TABLE} own ON own.scheduled_service_id = v.id
      WHERE s.sent_at IS NOT NULL AND (s.scheduled_service_id = v.id OR s.notice_key = own.notice_key))`)
    .select('v.*', db.raw("to_char(v.scheduled_date, 'YYYY-MM-DD') as day"),
      db.raw(`(SELECT min(n.payer_id) FROM ${TABLE} n WHERE n.scheduled_service_id = v.id) as told_payer_id`));
  const rows = [];
  for (const visit of visits) {
    const payer = await payerOf(db, visit);
    const customer = await db('customers').where({ id: visit.customer_id }).first();
    if (payer && String(payer.id) === String(visit.told_payer_id) && billsPayer(visit, customer)) rows.push({ ...visit, display_name: payer.display_name });
  }
  return rows.map((row) => ({
    id: String(row.id),
    metadata: { customerId: row.customer_id, scheduledServiceId: String(row.id), dueDate: row.day },
    spec: {
      area: 'Schedule', severity: 'needs-you', who: 'person', doneWhen: 'payer_told',
      action: fitAction('Schedule', row.display_name, [(who) => `tell ${who} about a booked visit`, () => 'tell a payer about a booked visit']),
      why: 'They pay for it, and their notice may not have gone out.',
      link: `/admin/schedule?date=${row.day}&appointment=${row.id}`, subject: { type: 'visit', id: String(row.id) },
    },
  }));
}

const PAYER_NOT_TOLD_KIND = {
  prefix: 'payer-not-told:', category: 'schedule', load: loadNotTold, done: 'The payer was told, or the visit is over or canceled',
};

module.exports = { askForPayerNotice, movedVisitAnswer, sendPayerVisitNotice, replayHeldText, isNoticePhone, PAYER_NOT_TOLD_KIND, PURPOSE, TEMPLATE_KEY };
