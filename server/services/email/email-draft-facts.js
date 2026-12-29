/**
 * Facts for the Gmail auto-draft reply.
 *
 * The draft model only sees the customer's email, so it wrote blanks such as
 * [STATUS UPDATE] and [PHONE NUMBER] and quoted a visit date that had moved.
 * This module computes the answers from our own records, as plain text for the
 * TRUSTED system channel. The model writes sentences around the facts.
 *
 * Reads only (never writes): visits, the Waves line, and texts Waves already
 * sent. It never includes customer-written text (notes, inbound texts, access or
 * gate codes). It states no future contact promise ("we will text you"): whether
 * a text reaches someone depends on the en-route sender's whole recipient chain,
 * so the prompt rules forbid any contact promise the facts do not state.
 * Fail-soft: any error logs a warning and returns '' so the draft goes ahead
 * without facts.
 */
const defaultDb = require('../../models/db');
const logger = require('../logger');
const {
  parseETDateTime, formatETDay, formatETDate, formatETDayDate, formatETTime, etCalendarDayOf, etDateString, addETDays,
} = require('../../utils/datetime-et');

const VISIT_LOOKBACK_DAYS = 2;
const VISIT_LOOKAHEAD_DAYS = 21;
const VISIT_LIMIT = 6;
const SMS_LOOKBACK_HOURS = 72;
const SMS_LIMIT = 5;
const SMS_BODY_MAX = 240;
// A cancelled visit is a fact only when it was cancelled recently; older cancellations are housekeeping (a consolidated
// duplicate, a hygiene close-out) and would only confuse the reply.
const RECENT_CANCEL_DAYS = 7;

function etTime(value) {
  if (!value) return '';
  const at = value instanceof Date ? value : new Date(value);
  return Number.isNaN(at.getTime()) ? '' : formatETTime(at);
}

function etWhen(value) {
  const at = value instanceof Date ? value : new Date(value);
  return `${formatETDayDate(at)}, ${formatETTime(at)}`;
}

// Plain-words status. A moment is appended only when the row carries one.
function statusWords(row) {
  const status = String(row.status || '').toLowerCase();
  const since = (label, stamp) => {
    const t = etTime(stamp);
    return t ? `${label} ${t}` : '';
  };
  let words;
  switch (status) {
    case 'pending':
    case 'confirmed':
      return 'scheduled';
    case 'en_route':
      words = ['technician on the way', since('since', row.en_route_at)];
      break;
    case 'on_site':
      words = ['technician on site', since('since', row.arrived_at)];
      break;
    case 'completed':
      words = ['completed', since('at', row.completed_at)];
      break;
    case 'cancelled':
      return 'cancelled';
    default:
      return String(row.status || 'unknown');
  }
  return words.filter(Boolean).join(' ');
}

function isRelevantVisit(row) {
  if (String(row.status || '').toLowerCase() !== 'cancelled') return true;
  const at = row.cancelled_at ? new Date(row.cancelled_at) : null;
  return !!at && !Number.isNaN(at.getTime()) && Date.now() - at.getTime() <= RECENT_CANCEL_DAYS * 86400000;
}

function firstToken(name) {
  return String(name || '').trim().split(/\s+/)[0] || '';
}

async function arrivalPhrase(conn, row) {
  const { arrivalStartForService } = require('../reservation-arrival');
  const { spokenArrivalWindow } = require('../../utils/sms-time-format');
  const start = await arrivalStartForService(conn, row);
  return spokenArrivalWindow(String(start || '').slice(0, 5));
}

// The visits in the window, old housekeeping cancellations left out IN THE QUERY (before the limit), so they can never
// crowd a live appointment out of the six rows. isRelevantVisit repeats the rule on the rows read.
async function fetchVisits(conn, customerId, receivedAt) {
  const from = etDateString(addETDays(receivedAt, -VISIT_LOOKBACK_DAYS));
  const to = etDateString(addETDays(receivedAt, VISIT_LOOKAHEAD_DAYS));
  const cancelCutoff = new Date(Date.now() - RECENT_CANCEL_DAYS * 86400000);
  const rows = await conn('scheduled_services as ss')
    .leftJoin('technicians as t', 'ss.technician_id', 't.id')
    .where('ss.customer_id', customerId)
    .whereBetween('ss.scheduled_date', [from, to])
    .where(function recentOrNotCancelled() {
      this.whereNot('ss.status', 'cancelled').orWhere('ss.cancelled_at', '>=', cancelCutoff);
    })
    .orderBy('ss.scheduled_date')
    .orderBy('ss.window_start')
    .limit(VISIT_LIMIT)
    .select(
      'ss.id', 'ss.service_type', 'ss.scheduled_date', 'ss.window_start', 'ss.reservation_service_mix',
      'ss.status', 'ss.en_route_at', 'ss.arrived_at', 'ss.completed_at', 'ss.cancelled_at', 't.name as tech_name',
    );
  return require('../scheduling/told-window').atToldStart(conn, rows.filter(isRelevantVisit));
}

async function visitLine(conn, row) {
  let arrival = '';
  try { arrival = await arrivalPhrase(conn, row); } catch { arrival = ''; }
  const day = parseETDateTime(`${etCalendarDayOf(row.scheduled_date)}T12:00`);
  const tech = firstToken(row.tech_name);
  const parts = [
    row.service_type || 'Service visit',
    `${formatETDay(day)}, ${formatETDate(day)}`,
    arrival,
    statusWords(row),
    tech ? `technician ${tech}` : '',
  ].filter(Boolean);
  return `- ${parts.join(' | ')}`;
}

async function visitLines(conn, rows) {
  const lines = [];
  for (const row of rows) lines.push(await visitLine(conn, row));
  return lines;
}

function formatPhone(number) {
  const TWILIO_NUMBERS = require('../../config/twilio-numbers');
  const listed = TWILIO_NUMBERS.findByNumber?.(number)?.formatted
    || (TWILIO_NUMBERS.mainLine.number === number ? TWILIO_NUMBERS.mainLine.formatted : '');
  if (listed) return listed;
  const d = String(number || '').replace(/\D/g, '').slice(-10);
  return d.length === 10 ? `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}` : '';
}

// Fail-soft on its own: a failed line lookup drops only this fact, never the visits or texts.
// The drafter passes the customer's full row: deriveOutboundNumber reads its location from that row instead of a
// second read whose failure would silently answer the default office line.
async function wavesLine(customer) {
  try {
    const number = await require('../twilio').deriveOutboundNumber({ customerId: customer.id, customer });
    return formatPhone(number);
  } catch (e) {
    logger.warn(`[email-draft-facts] Waves line unavailable: ${e.message}`);
    return '';
  }
}

// Links leave the facts in every form our texts use: with a scheme, www., or a bare host with a path
// ("portal.wavespestcontrol.com/l/abc123", the form most Waves texts carry).
const SCHEME_LINK_RE = /https?:\/\/\S+/gi;
const WWW_LINK_RE = /\bwww\.\S+/gi;
const BARE_HOST_PATH_RE = /\b(?:[a-z0-9-]+\.)+[a-z]{2,24}\/\S*/gi;

function cleanTextBody(body) {
  const text = String(body || '')
    .replace(SCHEME_LINK_RE, '')
    .replace(WWW_LINK_RE, '')
    .replace(BARE_HOST_PATH_RE, '')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > SMS_BODY_MAX ? `${text.slice(0, SMS_BODY_MAX - 1).trimEnd()}…` : text;
}

// The window ends NOW, not at the email time: staff may text the customer after the email arrives and before the draft runs.
async function sentTextLines(conn, customerId) {
  const { excludeUnresolvedSendReservations } = require('../messaging/review-ask-reservation');
  const since = new Date(Date.now() - SMS_LOOKBACK_HOURS * 3600000);
  const query = conn('sms_log')
    .where({ customer_id: customerId, direction: 'outbound' })
    .whereIn('status', ['sent', 'delivered'])
    .where('created_at', '>=', since);
  const rows = await excludeUnresolvedSendReservations(query)
    .orderBy('created_at', 'desc')
    .limit(SMS_LIMIT)
    .select('created_at', 'message_body');
  // A text that carries a gate, door or lockbox code never reaches the model (same detector as the report copy).
  const { containsReportAccessCode } = require('../service-report/technician-report-copy');
  return rows.reverse()
    .filter((r) => !containsReportAccessCode(String(r.message_body || '')))
    .map((r) => ({ at: r.created_at, body: cleanTextBody(r.message_body) }))
    .filter((r) => r.body)
    .map((r) => `- ${etWhen(r.at)}: ${r.body}`);
}

async function section(title, work) {
  const lines = await work();
  return lines.length ? [title, ...lines].join('\n') : '';
}

async function bounceStatusLines(conn, customer) {
  if (!customer?.email) return [];
  try {
    const status = await require('../email-bounce-notice').bounceStatus(customer.email, { dbh: conn });
    if (!status?.bounced) return [];
    return [`- The email on file (${status.maskedEmail}) previously bounced; ask the customer to confirm their best email address.`];
  } catch {
    return [];
  }
}

function parsePaymentMetaObject(raw) {
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  try { return JSON.parse(raw) || {}; } catch { return {}; }
}

function formatPaymentDayText(paymentDate) {
  const dayStr = etCalendarDayOf(paymentDate);
  if (!dayStr) return null;
  return formatETDate(parseETDateTime(`${dayStr}T12:00`));
}

async function findOwnDiagnosableFailedPayment(conn, customerId) {
  const linkage = await require('../payer-linkage').loadLivePayerLinkage(customerId, conn);
  if (!linkage || linkage.failed === true) return null;
  const since = new Date(Date.now() - 14 * 86400000);
  const rows = await conn('payments')
    .where({ customer_id: customerId, status: 'failed' })
    .whereNull('payer_id')
    .whereNull('superseded_by_payment_id')
    .where('created_at', '>=', since)
    .orderBy('created_at', 'desc')
    .limit(5)
    .select('id', 'amount', 'payment_date', 'metadata', 'payer_id', 'stripe_payment_intent_id', 'stripe_charge_id', 'description');
  const { isReceiptRow } = require('../payment-status-contract');
  // Inspect ONLY the single newest own receipt failure so an un-diagnosed newer failure
  // can never accidentally surface an older attempt's decline reason (including low funds).
  const newestOwnFailure = (Array.isArray(rows) ? rows : []).find((r) => (
    !linkage.isPayerLinked(r) && isReceiptRow(r)
  ));
  if (!newestOwnFailure) return null;
  return parsePaymentMetaObject(newestOwnFailure.metadata).stripe_decline ? newestOwnFailure : null;
}

async function failedPaymentDiagnosisLines(conn, customer, { spfDkimPass = false, senderMatchesPayer = false, customerAskedWhy = false } = {}) {
  if (!require('../../config/feature-gates').paymentDeclineDiagnosisLive()) return [];
  if (spfDkimPass !== true || senderMatchesPayer !== true) return [];
  try {
    const ownRow = await findOwnDiagnosableFailedPayment(conn, customer.id);
    if (!ownRow) return [];
    const stripeDecline = parsePaymentMetaObject(ownRow.metadata).stripe_decline;
    const { renderPaymentDeclineReply, notifyClassCDeclineAlert } = require('../payment-decline-diagnosis');
    const rendered = renderPaymentDeclineReply({
      amount: ownRow.amount,
      paymentDate: formatPaymentDayText(ownRow.payment_date),
      decline: stripeDecline,
      channel: 'email_staff_reply',
      contactRole: 'payer',
      payerVerified: true,
      customerAskedWhy: Boolean(customerAskedWhy),
      spfDkimPass: true,
      senderMatchesPayer: true,
    });
    if (rendered.raiseAdminAlert) {
      await notifyClassCDeclineAlert({
        customerId: customer.id,
        paymentId: ownRow.id,
        declineCode: stripeDecline.decline_code || stripeDecline.code,
      });
    }
    return rendered.allowed && rendered.text ? [`- ${rendered.text}`] : [];
  } catch {
    return [];
  }
}

async function buildEmailDraftFacts({
  customer, receivedAt, conn = defaultDb,
  spfDkimPass = false, senderMatchesPayer = false, customerAskedWhy = false,
} = {}) {
  if (!customer?.id) return '';
  try {
    const at = receivedAt ? new Date(receivedAt) : new Date();
    const when = Number.isNaN(at.getTime()) ? new Date() : at;
    const blocks = [];
    const visits = await fetchVisits(conn, customer.id, when);
    blocks.push(await section('Visits:', () => visitLines(conn, visits)));
    const phone = await wavesLine(customer);
    if (phone) blocks.push(`Phone for this customer to call or text Waves: ${phone}`);
    blocks.push(await section(
      `Texts Waves already sent this customer in the last ${SMS_LOOKBACK_HOURS} hours (oldest first, ET):`,
      () => sentTextLines(conn, customer.id),
    ));
    blocks.push(await section('Email delivery notice:', () => bounceStatusLines(conn, customer)));
    blocks.push(await section(
      'Payment decline diagnosis (verified payer):',
      () => failedPaymentDiagnosisLines(conn, customer, { spfDkimPass, senderMatchesPayer, customerAskedWhy }),
    ));
    return blocks.filter(Boolean).join('\n');
  } catch (e) {
    logger.warn(`[email-draft-facts] facts unavailable, drafting without them: ${e.message}`);
    return '';
  }
}

module.exports = { buildEmailDraftFacts, failedPaymentDiagnosisLines };
