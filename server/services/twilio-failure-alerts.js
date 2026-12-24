const db = require('../models/db');
const crypto = require('crypto');
const logger = require('./logger');
const { triggerNotification } = require('./notification-triggers');
const { toE164, isLikelyE164, phoneMatchDigits } = require('../utils/phone');
const { OPEN_LEAD_STATUSES } = require('./lead-statuses');
const { isInternalTestCustomerId } = require('./internal-test-customers');

const FAILURE_STATUSES = new Set([
  'failed',
  'undelivered',
  'delivery_unknown',
  'busy',
  'no-answer',
  'canceled',
]);

const CARRIER_FILTER_ERROR_CODE = '30007';
const CARRIER_FILTER_CLOSE_BY = 'system:twilio-30007-autoclose';
const CARRIER_FILTER_EMAIL_WINDOW_MS = 24 * 60 * 60 * 1000;
const DELIVERED_SMS_TERMINAL_STATUSES = new Set(['delivered', 'read']);
const SERVICE_REPORT_IDEMPOTENCY_RE = /^service_report_ready:([^:]+):/;
// Non-invoice, non-receipt post-visit completion texts covered by a delivered
// service report email. Invoice-bearing (`*_with_invoice`) and receipt-bearing
// (`service_complete_paid_receipt`) texts stay open unless a later SMS delivers.
const SERVICE_REPORT_EMAIL_COVERED_SMS_TYPES = Object.freeze([
  'service_complete',
  'service_complete_prepaid',
  'service_complete_annual_prepay',
  'service_complete_annual_prepay_after_first_visit',
  'service_report_v1',
]);

// One alert per dedupe key per rolling window.
const DEDUPE_WINDOW_HOURS = 24;
// A claim whose delivery was never confirmed (process died mid-dispatch)
// only suppresses duplicates this long before it can be re-claimed.
const DEDUPE_PENDING_LEASE_MINUTES = 5;
// Rows whose window ended this long ago are dead state — prune opportunistically.
const DEDUPE_PRUNE_DAYS = 30;
// Slack added past lease expiry before a blocked caller retries its claim.
const DEDUPE_RETRY_BUFFER_MS = 5000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function maskPhone(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  return digits.length >= 4 ? `***${digits.slice(-4)}` : '***';
}

function maskSid(sid) {
  const value = String(sid || '');
  if (!value) return 'none';
  return value.length <= 8 ? `${value.slice(0, 2)}...` : `${value.slice(0, 2)}...${value.slice(-6)}`;
}

function sanitizeFailureText(value) {
  return String(value || '')
    .replace(/https:\/\/lookups\.twilio\.com\/v2\/PhoneNumbers\/[^?\s)]+/gi, 'https://lookups.twilio.com/v2/PhoneNumbers/[phone]')
    .replace(/%2B\d{10,15}/gi, '[phone]')
    .replace(/\+\d{10,15}\b/g, '[phone]')
    .replace(/\b\d{10,15}\b/g, '[phone]')
    .replace(/\b[A-Z]{2}[a-f0-9]{32}\b/gi, (sid) => maskSid(sid))
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[email]');
}

function publicDedupeKey(rawKey) {
  const digest = crypto.createHash('sha256').update(String(rawKey || '')).digest('hex').slice(0, 16);
  return `twilio:${digest}`;
}

function hashSid(sid) {
  const value = String(sid || '').trim();
  return value ? crypto.createHash('sha256').update(value).digest('hex') : null;
}

function isFailureStatus(status) {
  return FAILURE_STATUSES.has(String(status || '').toLowerCase());
}

function cleanFallbackEmail(value) {
  const email = typeof value === 'string' ? value.trim() : '';
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : null;
}

function parseAlertPhoneDigits(raw) {
  const trimmed = String(raw || '').trim();
  const digits = trimmed.replace(/\D/g, '');
  if (!digits) return { matchDigits: [], partyKey: null, kind: null };
  if (trimmed.startsWith('+')) {
    const e164 = toE164(trimmed);
    if (!e164 || !isLikelyE164(e164)) return { matchDigits: [], partyKey: null, kind: null };
    const isNanp = /^\+1\d{10}$/.test(e164);
    return { matchDigits: phoneMatchDigits(e164), partyKey: e164.slice(1), kind: isNanp ? 'nanp' : 'international' };
  }
  if (trimmed.startsWith('00') && /^00[1-9]\d{7,14}$/.test(digits)) {
    const intlDigits = digits.slice(2);
    const e164 = `+${intlDigits}`;
    const isNanp = /^1\d{10}$/.test(intlDigits);
    return { matchDigits: phoneMatchDigits(e164), partyKey: intlDigits, kind: isNanp ? 'nanp' : 'international' };
  }
  if (/^0\d{9,14}$/.test(digits)) {
    return { matchDigits: [digits], partyKey: digits, kind: 'trunk_zero' };
  }
  if ((digits.length >= 11 && digits.length <= 15 && /^[2-9]/.test(digits)) || (digits.length >= 12 && digits.length <= 15 && digits[0] === '1')) {
    return { matchDigits: [digits], partyKey: digits, kind: 'international' };
  }
  const e164 = toE164(trimmed);
  if (!e164 || !isLikelyE164(e164)) return { matchDigits: [], partyKey: null, kind: null };
  return { matchDigits: phoneMatchDigits(e164), partyKey: e164.slice(1), kind: 'nanp' };
}

function phoneColumnMatchSql(col, kind) {
  const digitsExpr = `regexp_replace(COALESCE(${col}, ''), '[^0-9]', '', 'g')`;
  const trimExpr = `TRIM(COALESCE(${col}, ''))`;
  if (kind === 'nanp') {
    return `${digitsExpr} = ANY(?) AND (${trimExpr} NOT LIKE '+%' OR ${trimExpr} LIKE '+1%') AND ${trimExpr} NOT LIKE '0%'`;
  }
  if (kind === 'trunk_zero') {
    return `${digitsExpr} = ANY(?) AND ${trimExpr} LIKE '0%'`;
  }
  return `${digitsExpr} = ANY(?) AND ((${trimExpr} LIKE '+%' AND ${trimExpr} NOT LIKE '+1%') OR ${trimExpr} LIKE '00%' OR (length(${digitsExpr}) >= 11 AND ${trimExpr} NOT LIKE '+1%' AND ${trimExpr} NOT LIKE '0%'))`;
}

function lookupMatchDigits(raw) {
  return parseAlertPhoneDigits(raw).matchDigits;
}

// The party we might be spamming Adam about. Inbound traffic carries the
// caller in `from` and one of our own business lines in `to` — keying on `to`
// would collapse EVERY inbound failure into one key and a single webhook
// error would suppress unrelated customers' alerts for a day. Outbound is the
// reverse: the customer is `to`. Only an EXPLICIT direction picks a side —
// some error paths (voice /call-status catch) pass direction 'unknown', and
// guessing outbound there would key unrelated inbound callers on our own
// line; unknown direction takes the per-event fallback instead.
function remotePartyDigits(direction, from, to) {
  const dir = String(direction || '').toLowerCase();
  if (dir !== 'inbound' && dir !== 'outbound') return null;
  const raw = dir === 'inbound' ? from : to;
  return raw ? parseAlertPhoneDigits(raw).partyKey : null;
}

const CUSTOMER_PHONE_COLS = [
  'phone',
  'secondary_phone',
  'service_contact_phone',
  'service_contact2_phone',
  'service_contact3_phone',
];

async function findSingleLiveCustomerByDigits(parsed) {
  const { whereLiveCustomer } = require('./customer-stages');
  const matches = await whereLiveCustomer(db('customers'))
    .where(function anyContactSlot() {
      for (const col of CUSTOMER_PHONE_COLS) {
        this.orWhereRaw(phoneColumnMatchSql(col, parsed.kind), [parsed.matchDigits]);
      }
    })
    .orderBy('updated_at', 'desc')
    .limit(2);
  if (!Array.isArray(matches)) return { status: 'none' };
  if (matches.length > 1) return { status: 'ambiguous' };
  if (matches.length === 0) return { status: 'none' };
  const row = matches[0];
  // Offer the account's primary email ONLY when the failed SMS targeted the
  // account's primary phone (same country identity and digits) — a failure on a
  // secondary/service-contact phone (e.g. a tenant) must not email the owner.
  const primaryParsed = parseAlertPhoneDigits(row.phone);
  const primaryMatched = Boolean(primaryParsed.partyKey && primaryParsed.kind === parsed.kind && primaryParsed.partyKey === parsed.partyKey);
  return {
    status: 'matched',
    party: {
      name: [row.first_name, row.last_name].filter(Boolean).join(' ') || null,
      customerId: row.id || null,
      leadId: null,
      email: primaryMatched ? cleanFallbackEmail(row.email) : null,
    },
  };
}

async function findSingleOpenLeadByDigits(parsed) {
  const matches = await db('leads')
    .whereNull('deleted_at')
    .whereNull('converted_at')
    .whereIn('status', OPEN_LEAD_STATUSES)
    .whereRaw(phoneColumnMatchSql('phone', parsed.kind), [parsed.matchDigits])
    .orderBy('updated_at', 'desc')
    .limit(2);
  if (!Array.isArray(matches) || matches.length !== 1) return null;
  const lead = matches[0];
  return {
    name: [lead.first_name, lead.last_name].filter(Boolean).join(' ') || null,
    customerId: null,
    leadId: lead.id || null,
    email: cleanFallbackEmail(lead.email),
  };
}

// Who is on the other end of the failed call/message. Owner ruling (Adam,
// 2026-07-30): the admin bell must show the real number and, when the phone
// maps to exactly one live customer (or, failing that, one unambiguous open
// lead), their name, record id, and email fallback when SMS cannot reach the
// number. Full digit-set + country-identity matching prevents international
// numbers (including 10-digit foreign numbers) from colliding with domestic
// accounts. Any lookup error degrades to a nameless alert, never a suppressed
// or misdirected one.
async function resolveRemoteParty(direction, from, to) {
  const empty = { name: null, customerId: null, leadId: null, email: null };
  const dir = String(direction || '').toLowerCase();
  if (dir !== 'inbound' && dir !== 'outbound') return empty;
  const raw = dir === 'inbound' ? from : to;
  const parsed = parseAlertPhoneDigits(raw);
  if (!parsed.matchDigits.length) return empty;
  try {
    const customerHit = await findSingleLiveCustomerByDigits(parsed);
    if (customerHit.status === 'matched') return customerHit.party;
    if (customerHit.status === 'ambiguous') return empty;
  } catch (err) {
    // Fail closed on customer lookup error: do not fall through to leads when
    // customer ownership could not be verified.
    logger.warn(`[twilio-alerts] remote-party customer lookup failed: ${err.message}`);
    return empty;
  }
  try {
    const leadParty = await findSingleOpenLeadByDigits(parsed);
    if (leadParty) return leadParty;
  } catch (err) {
    logger.warn(`[twilio-alerts] remote-party lead lookup failed: ${err.message}`);
  }
  return empty;
}

// Atomically claim the alert window for this key. Exactly one concurrent
// caller gets a row back; everyone else is inside an open window and skips.
// Any DB error fails OPEN — a broken dedupe layer must never eat a failure
// alert, only ever allow a duplicate. `owned` distinguishes "we hold the row"
// from "we're alerting despite a broken claim": only an owned claim may be
// released later, otherwise a dispatch failure here could delete a valid
// in-window row established by an earlier, successfully delivered alert.
// Two-phase: a fresh claim starts as a short pending lease (delivered_at
// NULL); only after a channel actually receives the alert is it confirmed to
// the full window. A process that dies between claim and delivery therefore
// suppresses duplicates for minutes, not 24 hours.
// The claimed timestamp doubles as a claim token: confirm and release match
// on it, so a stale process whose lease was re-claimed by a newer one can no
// longer confirm or delete the newer claim. Round-tripped as ::text — the pg
// driver parses timestamptz into a millisecond Date, which would drop the
// microseconds and never match again.
async function claimAlertWindow(dedupeKey) {
  try {
    const result = await db.raw(
      `INSERT INTO twilio_alert_dedupe (dedupe_key, last_alerted_at, delivered_at)
       VALUES (?, now(), NULL)
       ON CONFLICT (dedupe_key) DO UPDATE
         SET last_alerted_at = now(), delivered_at = NULL
         WHERE (twilio_alert_dedupe.delivered_at IS NOT NULL
                AND twilio_alert_dedupe.last_alerted_at <= now() - (? * interval '1 hour'))
            OR (twilio_alert_dedupe.delivered_at IS NULL
                AND twilio_alert_dedupe.last_alerted_at <= now() - (? * interval '1 minute'))
       RETURNING dedupe_key, last_alerted_at::text AS claimed_at`,
      [dedupeKey, DEDUPE_WINDOW_HOURS, DEDUPE_PENDING_LEASE_MINUTES]
    );
    const row = (result.rows || [])[0];
    return row
      ? { claimed: true, owned: true, claimedAt: row.claimed_at }
      : { claimed: false, owned: false, claimedAt: null };
  } catch (err) {
    logger.warn(`[twilio-alerts] dedupe claim failed (alerting anyway): ${err.message}`);
    return { claimed: true, owned: false, claimedAt: null };
  }
}

// When a claim is refused, tell a delivered duplicate (suppress) apart from
// another process's still-pending lease (worth retrying — the owner may have
// crashed or its dispatch may fail). Row already gone → it was released →
// retry immediately. Unknown state → treat as duplicate: the claim was
// refused by an in-window row, which is overwhelmingly a delivered one.
async function pendingLeaseState(dedupeKey) {
  try {
    const result = await db.raw(
      `SELECT (delivered_at IS NULL) AS pending,
              GREATEST(0, EXTRACT(EPOCH FROM (last_alerted_at + (? * interval '1 minute') - now()))) AS retry_in_s
       FROM twilio_alert_dedupe
       WHERE dedupe_key = ?`,
      [DEDUPE_PENDING_LEASE_MINUTES, dedupeKey]
    );
    const row = (result.rows || [])[0];
    if (!row) return { pending: true, retryInMs: 0 };
    return { pending: !!row.pending, retryInMs: Math.ceil(Number(row.retry_in_s || 0) * 1000) };
  } catch (err) {
    logger.warn(`[twilio-alerts] pending-lease check failed: ${err.message}`);
    return { pending: false, retryInMs: 0 };
  }
}

// Confirm the lease to the full window once a channel received the alert —
// but only OUR lease: a newer claim (different last_alerted_at) is left
// untouched. On error the row stays pending and expires after the lease —
// the failure direction is an extra alert, never a suppressed one.
async function confirmAlertDelivered(dedupeKey, claimedAt) {
  try {
    await db('twilio_alert_dedupe')
      .where({ dedupe_key: dedupeKey })
      .whereRaw('last_alerted_at = ?::timestamptz', [claimedAt])
      .whereNull('delivered_at')
      .update({ delivered_at: db.fn.now() });
  } catch (err) {
    logger.warn(`[twilio-alerts] dedupe confirm failed: ${err.message}`);
  }
}

// If the notification itself failed after we claimed the window, give the
// window back so the next occurrence still alerts — but only OUR claim.
// Deleting the row fails toward alerting, same as claimAlertWindow's error
// path.
async function releaseAlertWindow(dedupeKey, claimedAt) {
  try {
    await db('twilio_alert_dedupe')
      .where({ dedupe_key: dedupeKey })
      .whereRaw('last_alerted_at = ?::timestamptz', [claimedAt])
      .whereNull('delivered_at')
      .del();
  } catch (err) {
    logger.warn(`[twilio-alerts] dedupe release failed: ${err.message}`);
  }
}

function pruneStaleDedupeRows() {
  db('twilio_alert_dedupe')
    .where('last_alerted_at', '<', db.raw(`now() - (? * interval '1 day')`, [DEDUPE_PRUNE_DAYS]))
    .del()
    .catch((err) => {
      logger.warn(`[twilio-alerts] dedupe prune failed: ${err.message}`);
    });
}

// In-flight work by dedupe key, so an overlapping same-key caller observes
// the outcome instead of returning "duplicate" against a claim whose delivery
// later fails and gets released. Callers CHAIN onto the tail promise
// synchronously — before any await — so two events arriving in the same tick
// still serialize (an async-checked map would let both pass the check first).
const pendingDispatches = new Map();

// Codes about one phone number (dead, landline, opted out): each needs its own fix and stays its own alert.
const ONE_NUMBER_CODES = ['21211', '21610', '21614', '30003', '30005', '30006'];
// The other person's phone was busy or rang out: Twilio did its job.
const UNANSWERED_STATUSES = ['busy', 'no-answer', 'canceled'];
const OUTAGE_AFTER = 3;
const OUTAGE_MS = 6 * 3600e3;

const mayBeOutage = ({ channel, direction, status, errorCode, customerId }) => Boolean(channel) && direction === 'outbound'
  && !ONE_NUMBER_CODES.includes(errorCode) && !UNANSWERED_STATUSES.includes(status) && !isInternalTestCustomerId(customerId);

const failureAlerts = () => db('notifications').where({ recipient_type: 'admin' }).whereRaw("metadata->>'triggerKey' = 'twilio_failure'");

// How many different numbers this hour's failures reached for, this one included.
async function numbersThisHour(channel, toPhone) {
  const row = await failureAlerts().whereRaw("created_at > now() - interval '1 hour'")
    .whereRaw("metadata->'payload'->>'channel' = ? AND metadata->'payload'->>'direction' = 'outbound'", [channel])
    .whereRaw("COALESCE(metadata->'payload'->>'errorCode', '') <> ALL(?::text[])", [ONE_NUMBER_CODES])
    .whereRaw("COALESCE(metadata->'payload'->>'status', '') <> ALL(?::text[])", [UNANSWERED_STATUSES])
    .whereRaw("metadata->'payload'->>'toPhone' IS DISTINCT FROM ?", [toPhone])
    .first(db.raw("count(DISTINCT metadata->'payload'->>'toPhone') AS n"));
  return Number(row.n) + 1;
}

// One alert per outage (owner 2026-12-24). The third number we cannot reach within an hour opens it; every later failure
// adds to its count without ringing, until a person marks it done or 6 hours pass. Null = this failure alerts by itself.
// A new outage is keyed on the one before it, so failures arriving together agree on the key and share one row.
async function outageAlert(failure) {
  if (!mayBeOutage(failure)) return null;
  const { channel, direction, status, link, toPhone } = failure;
  const prefix = `twilio-outage:${channel}:`;
  try {
    const last = await failureAlerts().whereRaw("metadata->>'dedupeKey' LIKE ?", [`${prefix}%`]).orderBy('created_at', 'desc').first('id', 'done_at', 'created_at', 'metadata');
    const open = last && !last.done_at && Date.now() - new Date(last.created_at) < OUTAGE_MS;
    const failed = open ? 1 : await numbersThisHour(channel, toPhone);
    if (!open && failed < OUTAGE_AFTER) return null;
    let joined = false; // it added to a standing alert, which already rang
    // Asked of the row itself too: when nobody keeps this alert in their list, no row is refreshed.
    const stillOpen = () => failureAlerts().where({ id: last.id }).whereNull('done_at').first('id');
    return {
      payload: { channel, direction, status, link, outageCount: failed },
      options: { dedupeKey: open ? last.metadata.dedupeKey : `${prefix}${last?.id || 'first'}`, refreshOnDedupe: true, beforePush: async () => !joined && !(open && await stillOpen()),
        refreshPayload: (_row, before) => {
          joined = true;
          return { payload: { outageCount: Number(before.outageCount) + 1 }, keepContent: true };
        } },
    };
  } catch (err) {
    logger.warn(`[twilio-alerts] outage check failed (alerting by itself): ${err.code || err.name}`);
    return null;
  }
}

async function runAlert(dedupeKey, notification, attempt = 0) {
  const claim = await claimAlertWindow(dedupeKey);
  if (!claim.claimed) {
    // Same-process callers never reach here while a dispatch is in flight
    // (they chain on pendingDispatches) — a refused claim on a PENDING row
    // means another process holds the lease. Wait it out and retry once: if
    // the owner delivered, the retry sees a delivered duplicate; if it
    // crashed or failed, the retry claims the expired lease and alerts.
    const state = await pendingLeaseState(dedupeKey);
    if (!state.pending) return { skipped: true, reason: 'duplicate' };
    if (attempt >= 1) {
      logger.warn('[twilio-alerts] pending lease still contested after retry — skipping');
      return { skipped: true, reason: 'pending_conflict' };
    }
    await sleep(state.retryInMs + DEDUPE_RETRY_BUFFER_MS);
    return runAlert(dedupeKey, notification, attempt + 1);
  }
  pruneStaleDedupeRows();

  logger.warn(notification.logLine);

  let result;
  try {
    const outage = await outageAlert(notification.payload);
    result = await triggerNotification('twilio_failure', outage?.payload || notification.payload, ...(outage ? [outage.options] : []));
  } catch (err) {
    if (claim.owned) await releaseAlertWindow(dedupeKey, claim.claimedAt);
    throw err;
  }

  // triggerNotification never throws — dispatch failures come back as
  // { bellWritten: false, push: null, error }. If the alert reached no
  // channel, give the window back so the next occurrence still alerts.
  // A deliberate internal-test suppression or a bell-policy silence counts as
  // handled, not failed: releasing the window would re-run the alert each time.
  const delivered = !!result && (
    result.suppressed === true ||
    result.policySilenced === true ||
    result.bellWritten === true ||
    Number(result.push?.sent || 0) > 0
  );
  if (claim.owned) {
    if (delivered) await confirmAlertDelivered(dedupeKey, claim.claimedAt);
    else await releaseAlertWindow(dedupeKey, claim.claimedAt);
  }
  return result;
}

const DEAD_NUMBER_COVERED_CODES = new Set(['30003', '30005']);

// Suppress a duplicate generic twilio_failure bell when an open dead-number
// bell already covers this recipient phone (owner 2026-12-02). Fails open on
// any DB error so an unread table never swallows a genuine alert.
async function hasOpenDeadNumberAlert(remoteDigits) {
  const digits = String(remoteDigits || '').replace(/\D/g, '');
  const last10 = digits.length >= 10 ? digits.slice(-10) : '';
  if (!last10) return false;
  try {
    const open = await db('notifications')
      .where({ recipient_type: 'admin' })
      .whereNull('done_at')
      .whereRaw("metadata->>'dedupeKey' LIKE ?", [`dead-number:%:${last10}`])
      .first('id');
    return Boolean(open);
  } catch (err) {
    logger.warn(`[twilio-alerts] dead-number dedupe probe failed (alerting anyway): ${err.message}`);
    return false;
  }
}

async function isCoveredByOpenDeadNumberAlert({ channel, direction, normalizedCode, remoteDigits }) {
  if (
    String(channel || '').toLowerCase() !== 'sms'
    || String(direction || '').toLowerCase() !== 'outbound'
    || !normalizedCode
    || !DEAD_NUMBER_COVERED_CODES.has(normalizedCode)
    || !remoteDigits
  ) return false;
  return hasOpenDeadNumberAlert(remoteDigits);
}

async function alertTwilioFailure(input = {}) {
  const {
    channel,
    direction,
    phase,
    status,
    sid,
    errorCode,
    errorMessage,
    from,
    to,
    link,
  } = input;

  const normalizedCode = errorCode == null || errorCode === '' ? undefined : String(errorCode);
  const normalizedStatus = String(status || 'failed').toLowerCase();
  // Key on the remote party, not the event: repeat failures reaching the same
  // number collapse to one alert per window regardless of SID (a fresh SID per
  // send is exactly why the old per-SID key never deduped anything). Only when
  // no phone is available fall back to the per-event key, which fails toward
  // alerting rather than suppressing.
  const remoteDigits = remotePartyDigits(direction, from, to);
  if (await isCoveredByOpenDeadNumberAlert({ channel, direction, normalizedCode, remoteDigits })) {
    return { skipped: true, reason: 'covered_by_dead_number_alert' };
  }
  // With neither a phone nor a SID there is no event identity at all (e.g. a
  // malformed webhook with an empty body) — a constant key would classify
  // every later such failure as a duplicate for 24h. A per-call nonce keeps
  // those alerting every time, which is the fail-open direction.
  const eventId = sid || `evt:${crypto.randomUUID()}`;
  const rawDedupeKey = input.dedupeKey || (remoteDigits
    ? ['twilio', channel || 'unknown', direction || 'unknown', `party:${remoteDigits}`, normalizedCode || 'no-code'].join(':')
    : ['twilio', channel || 'unknown', direction || 'unknown', phase || 'unknown', eventId, normalizedStatus, normalizedCode || 'no-code'].join(':'));
  const dedupeKey = publicDedupeKey(rawDedupeKey);
  if (await isReplayedAutoClosedCarrierFilter({ channel, direction, normalizedCode, dedupeKey, sid })) {
    return { skipped: true, reason: 'already_auto_closed' };
  }
  const safeErrorMessage = sanitizeFailureText(errorMessage);
  const remote = await resolveRemoteParty(direction, from, to);

  const notification = {
    logLine:
      `[twilio-alerts] channel=${channel || 'unknown'} direction=${direction || 'unknown'} phase=${phase || 'unknown'} ` +
      `status=${normalizedStatus} sid=${maskSid(sid)} errorCode=${normalizedCode || 'none'} ` +
      `from=${maskPhone(from)} to=${maskPhone(to)}`,
    payload: {
      channel,
      direction,
      phase,
      status: normalizedStatus,
      sidMasked: maskSid(sid),
      sidHash: hashSid(sid),
      errorCode: normalizedCode,
      errorMessage: safeErrorMessage,
      fromMasked: maskPhone(from),
      toMasked: maskPhone(to),
      fromPhone: from || null,
      toPhone: to || null,
      remoteName: remote.name,
      customerId: remote.customerId,
      leadId: remote.leadId,
      fallbackEmail: remote.email,
      link,
      dedupeKey,
    },
  };

  // Chain onto any same-key work already in flight — registered here
  // SYNCHRONOUSLY, so an event arriving in the same tick serializes behind us
  // and sees the true claim state (delivered → duplicate; released → it takes
  // over). Cross-process overlap still resolves through the atomic claim; the
  // portal runs as a single service instance.
  const prior = pendingDispatches.get(dedupeKey) || Promise.resolve();
  const task = prior.catch(() => {}).then(() => runAlert(dedupeKey, notification));
  pendingDispatches.set(dedupeKey, task);
  const cleanup = () => {
    if (pendingDispatches.get(dedupeKey) === task) pendingDispatches.delete(dedupeKey);
  };
  task.then(cleanup, cleanup);
  return task;
}

function extractServiceReportRecordId(emailMessage) {
  const key = String(emailMessage?.idempotency_key || emailMessage?.trigger_event_id || '');
  const match = SERVICE_REPORT_IDEMPOTENCY_RE.exec(key);
  return match ? match[1] : null;
}

function isServiceReportEmailMessage(emailMessage) {
  if (!emailMessage || emailMessage.recipient_type !== 'customer' || !emailMessage.recipient_id) {
    return false;
  }
  if (!extractServiceReportRecordId(emailMessage)) return false;
  if (String(emailMessage.template_key || '').startsWith('service.report_ready')) {
    return true;
  }
  let categories = emailMessage.categories;
  if (typeof categories === 'string') {
    try {
      categories = JSON.parse(categories);
    } catch {
      categories = [];
    }
  }
  return Array.isArray(categories) && categories.includes('service_report_v1');
}

// Replay guard for auto-closed 30007 alerts: releasing twilio_alert_dedupe lets
// a distinct later 30007 alert immediately, while a callback replay for the
// exact same SID stays suppressed.
async function isReplayedAutoClosedCarrierFilter({ channel, direction, normalizedCode, dedupeKey, sid } = {}) {
  if (channel !== 'sms' || direction !== 'outbound' || normalizedCode !== CARRIER_FILTER_ERROR_CODE || !sid) {
    return false;
  }
  const sidDigest = hashSid(sid);
  if (!sidDigest) return false;
  try {
    const cutoff = new Date(Date.now() - DEDUPE_WINDOW_HOURS * 60 * 60 * 1000);
    const prior = await db('notifications')
      .where({ recipient_type: 'admin', done_by: CARRIER_FILTER_CLOSE_BY })
      .whereRaw("metadata->>'triggerKey' = 'twilio_failure'")
      .whereRaw("metadata->'payload'->>'dedupeKey' = ?", [dedupeKey])
      .whereRaw("metadata->'payload'->>'sidHash' = ?", [sidDigest])
      .where('done_at', '>=', cutoff)
      .first('id');
    return Boolean(prior);
  } catch (err) {
    logger.warn(`[twilio-alerts] 30007 replay check failed (alerting anyway): ${err.message}`);
    return false;
  }
}

async function clearAutoClosedDedupeKey(conn, dedupeKey, alertedAtCeiling) {
  if (!dedupeKey || !alertedAtCeiling) return;
  try {
    await conn('twilio_alert_dedupe')
      .where({ dedupe_key: dedupeKey })
      .where('last_alerted_at', '<=', alertedAtCeiling)
      .del();
  } catch (err) {
    logger.warn(`[twilio-alerts] 30007 dedupe release failed: ${err.message}`);
  }
}

// Auto-close an open 30007 (carrier filter) bell once a later outbound SMS to
// the same phone is recorded as delivered/read and no newer 30007 failure sits
// after it in sms_log.
async function closeCarrierFilterAlertOnSmsDelivery({ sid, status, to } = {}) {
  try {
    if (!sid || !DELIVERED_SMS_TERMINAL_STATUSES.has(String(status || '').toLowerCase())) return 0;
    const row = await db('sms_log')
      .where({ twilio_sid: sid })
      .first('direction', 'status', 'to_phone', 'created_at');
    if (!row || row.direction !== 'outbound' || !row.created_at) return 0;
    if (!DELIVERED_SMS_TERMINAL_STATUSES.has(String(row.status || '').toLowerCase())) return 0;
    const targetPhone = row.to_phone || to;
    const partyKey = remotePartyDigits('outbound', null, targetPhone);
    if (!partyKey) return 0;

    // If a newer 30007 failure for this phone was sent after this delivered SMS,
    // keep the alert open so the newer failure is never silenced.
    const newerFailure = await db('sms_log')
      .where({ direction: 'outbound', to_phone: targetPhone })
      .whereIn('status', ['undelivered', 'failed'])
      .whereRaw("metadata->>'twilio_error_code' = ?", [CARRIER_FILTER_ERROR_CODE])
      .where('created_at', '>', row.created_at)
      .first('id');
    if (newerFailure) return 0;

    const dedupeKey = publicDedupeKey(
      ['twilio', 'sms', 'outbound', `party:${partyKey}`, CARRIER_FILTER_ERROR_CODE].join(':')
    );
    const openRows = await db('notifications')
      .where({ recipient_type: 'admin' })
      .whereNull('done_at')
      .whereRaw("metadata->>'triggerKey' = 'twilio_failure'")
      .whereRaw("metadata->'payload'->>'errorCode' = ?", [CARRIER_FILTER_ERROR_CODE])
      .whereRaw("metadata->'payload'->>'dedupeKey' = ?", [dedupeKey])
      .where('created_at', '<=', row.created_at)
      .select('id', 'created_at');
    if (!Array.isArray(openRows) || openRows.length === 0) return 0;

    const closed = await db('notifications')
      .whereIn('id', openRows.map((r) => r.id))
      .whereNull('done_at')
      .update({
        done_at: new Date(),
        done_by: CARRIER_FILTER_CLOSE_BY,
        resolution: 'A later text to this number was delivered',
      });
    const closedCount = Number(closed) || 0;
    if (closedCount > 0) {
      const latestAlertAt = openRows.reduce((max, r) => (new Date(r.created_at) > max ? new Date(r.created_at) : max), new Date(0));
      await clearAutoClosedDedupeKey(db, dedupeKey, latestAlertAt);
    }
    return closedCount;
  } catch (err) {
    logger.warn(`[twilio-alerts] 30007 SMS-delivery auto-close failed: ${err.message}`);
    return 0;
  }
}

// Auto-close an open 30007 bell when the customer's service report email
// delivers to the account's primary email, ONLY when the blocked SMS (matched
// by full-SID digest + service_record_id) was a non-invoice, non-receipt
// completion text and no other unresolved 30007 failure sits in the same window.
async function closeCarrierFilterAlertOnServiceReportEmailDelivery(emailMessage, { deliveredAt = null } = {}) {
  try {
    if (!isServiceReportEmailMessage(emailMessage)) return 0;
    const recipientEmail = cleanFallbackEmail(emailMessage.recipient_email_snapshot)?.toLowerCase();
    const serviceRecordId = extractServiceReportRecordId(emailMessage);
    if (!recipientEmail || !serviceRecordId) return 0;

    const customerId = String(emailMessage.recipient_id);
    const emailAt = new Date(deliveredAt || emailMessage.delivered_at || Date.now());
    if (Number.isNaN(emailAt.getTime())) return 0;
    const windowStart = new Date(emailAt.getTime() - CARRIER_FILTER_EMAIL_WINDOW_MS);
    // SendGrid timestamps carry whole-second precision (ending in .000 ms), so
    // fence through the end of that second while still excluding later seconds.
    const emailFenceAt = new Date(emailAt.getTime() + 999);

    const openNotifs = await db('notifications')
      .where({ recipient_type: 'admin' })
      .whereNull('done_at')
      .whereRaw("metadata->>'triggerKey' = 'twilio_failure'")
      .whereRaw("metadata->'payload'->>'errorCode' = ?", [CARRIER_FILTER_ERROR_CODE])
      .whereRaw("metadata->'payload'->>'customerId' = ?", [customerId])
      .where('created_at', '>=', windowStart)
      .where('created_at', '<=', emailFenceAt)
      .select('id', 'created_at', 'metadata');
    if (!Array.isArray(openNotifs) || openNotifs.length === 0) return 0;

    const recipientMatches = openNotifs.filter((n) => {
      const fallback = cleanFallbackEmail(n?.metadata?.payload?.fallbackEmail)?.toLowerCase();
      return Boolean(fallback && fallback === recipientEmail);
    });
    if (recipientMatches.length === 0) return 0;

    const recordSms = await db('messaging_audit_log')
      .where({ customer_id: customerId, channel: 'sms' })
      .whereRaw("metadata->>'service_record_id' = ?", [serviceRecordId])
      .whereRaw("metadata->>'original_message_type' = ANY(?)", [SERVICE_REPORT_EMAIL_COVERED_SMS_TYPES])
      .where('created_at', '>=', windowStart)
      .where('created_at', '<=', emailFenceAt)
      .select('provider_message_id');
    const coveredSids = new Set((recordSms || []).map((r) => r.provider_message_id).filter(Boolean));
    const coveredHashes = new Set([...coveredSids].map((s) => hashSid(s)).filter(Boolean));
    if (coveredHashes.size === 0) return 0;

    // Keep the alert open if any uncovered 30007 failure for this customer sits
    // from windowStart through reconciliation time (including after emailAt).
    const windowFailures = await db('sms_log')
      .where({ customer_id: customerId, direction: 'outbound' })
      .whereIn('status', ['undelivered', 'failed'])
      .whereRaw("metadata->>'twilio_error_code' = ?", [CARRIER_FILTER_ERROR_CODE])
      .where('created_at', '>=', windowStart)
      .select('twilio_sid');
    if ((windowFailures || []).some((r) => !coveredSids.has(r.twilio_sid))) return 0;

    const matchingNotifs = recipientMatches.filter((n) => coveredHashes.has(n?.metadata?.payload?.sidHash));
    if (matchingNotifs.length === 0) return 0;

    const closed = await db('notifications')
      .whereIn('id', matchingNotifs.map((n) => n.id))
      .whereNull('done_at')
      .update({
        done_at: new Date(),
        done_by: CARRIER_FILTER_CLOSE_BY,
        resolution: 'Service report email delivered to customer',
      });
    const closedCount = Number(closed) || 0;
    if (closedCount > 0) {
      for (const n of matchingNotifs) {
        await clearAutoClosedDedupeKey(db, n?.metadata?.payload?.dedupeKey, new Date(n.created_at));
      }
    }
    return closedCount;
  } catch (err) {
    logger.warn(`[twilio-alerts] 30007 email-delivery auto-close failed: ${err.message}`);
    return 0;
  }
}

module.exports = {
  alertTwilioFailure,
  closeCarrierFilterAlertOnSmsDelivery,
  closeCarrierFilterAlertOnServiceReportEmailDelivery,
  hashSid,
  isFailureStatus,
  maskSid,
  maskPhone,
  publicDedupeKey,
  sanitizeFailureText,
  _test: {
    lookupMatchDigits,
    outageAlert,
    resolveRemoteParty,
    isServiceReportEmailMessage,
    extractServiceReportRecordId,
    SERVICE_REPORT_EMAIL_COVERED_SMS_TYPES,
  },
};
