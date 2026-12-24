// Shared delivery lifecycle for inbound SMS alerts and durable recovery.
const crypto = require('crypto');
const db = require('../models/db');
const logger = require('./logger');

// Reserve briefly; confirm four hours only after a durable delivery receipt.
const UNKNOWN_SENDER_ALERT_WINDOW_MS = 4 * 60 * 60 * 1000;
const UNKNOWN_SENDER_ALERT_LEASE_MS = 2 * 60 * 1000;
async function claimUnknownSenderAlertWindow(From) {
  try {
    const now = new Date();
    const leaseExpiresAt = new Date(now.getTime() + UNKNOWN_SENDER_ALERT_LEASE_MS);
    const result = await db.raw(
      `INSERT INTO sms_reply_alert_claims (phone, expires_at)
       VALUES (?, ?)
       ON CONFLICT (phone) DO UPDATE SET expires_at = EXCLUDED.expires_at
       WHERE sms_reply_alert_claims.expires_at < ?
       RETURNING phone`,
      [From, leaseExpiresAt, now],
    );
    const claimed = (result?.rows || []).length > 0;
    return { claimed, token: claimed ? leaseExpiresAt : null };
  } catch (e) {
    logger.warn('[twilio-webhook] alert-window claim failed; proceeding unfenced', { code: e.code || 'unknown' });
    return { claimed: true, token: null };
  }
}
async function confirmUnknownSenderAlertWindow(From, token, deliveredAt = new Date()) {
  if (!token) return;
  try {
    await db('sms_reply_alert_claims').where({ phone: From, expires_at: token })
      .update({ expires_at: new Date(new Date(deliveredAt).getTime() + UNKNOWN_SENDER_ALERT_WINDOW_MS) });
  } catch (e) {
    logger.warn('[twilio-webhook] alert-window claim confirm failed', { code: e.code || 'unknown' });
  }
}
async function releaseUnknownSenderAlertClaim(From, token) {
  if (!token) return;
  try {
    await db('sms_reply_alert_claims').where({ phone: From, expires_at: token }).del();
  } catch (e) {
    logger.warn('[twilio-webhook] alert-window claim release failed', { code: e.code || 'unknown' });
  }
}
async function renewUnknownSenderAlertLease(From, lease) {
  if (!lease.token) return false;
  const next = new Date(Date.now() + UNKNOWN_SENDER_ALERT_LEASE_MS);
  try {
    const updated = await db('sms_reply_alert_claims').where({ phone: From, expires_at: lease.token }).update({ expires_at: next });
    if (updated > 0) lease.token = next;
    return updated > 0;
  } catch (e) {
    logger.warn('[twilio-webhook] alert-window lease renew failed', { code: e.code || 'unknown' });
    return false;
  }
}
// Push fan-out is serial and unbounded, so a fixed lease can expire while
// delivery runs. Renew it on a heartbeat and wait for any in-flight renewal
// so confirm and release always address the current token.
async function withLeaseHeartbeat(From, lease, work) {
  if (!lease.token) return work();
  let inflight = Promise.resolve(false);
  const timer = setInterval(() => {
    inflight = inflight.then(() => renewUnknownSenderAlertLease(From, lease)).catch(() => false);
  }, UNKNOWN_SENDER_ALERT_LEASE_MS / 2);
  if (typeof timer.unref === 'function') timer.unref();
  try { return await work(); } finally { clearInterval(timer); await inflight; }
}
// One bell row per customer conversation (owner 2026-10-01: ten texts in twelve
// minutes rang ten rows). The row is keyed on the customer, so notifyAdmin's
// refreshOnDedupe rewrites it for each new text — latest text as the body, a
// running count in the title, unread again, bumped to the top — instead of
// inserting another. The link keeps the `?thread=<customerId>` prefix that
// markInboundSmsReadAdmin and inbound-sms-read match on.
const threadBellKey = (customerId) => `sms-thread:${customerId}`;

// Decided INSIDE notifyAdmin's keyed lock (standingRefresh), against the row as
// it stands then, so two texts processed at once cannot race: both used to read
// the row before the lock, and the older one could win the lock second and
// overwrite the newer text.
//   - How many texts the open row stands for: count + 1. It restarts at 1 once
//     the row was read or done (that thread was dealt with), and a replay of the
//     text already on the row (a webhook retry) leaves it as it was.
//   - Which message is newer: by the time the text arrived (payload.receivedAtMs,
//     ties by sid). An OLDER text only moves the count; the row keeps the newer
//     text, sid, link and place in the list (keepContent).
const isOlderMessage = (ms, sid, base) => {
  const other = Number(base.receivedAtMs);
  if (!Number.isFinite(other)) return false;
  return ms < other || (ms === other && String(sid) < String(base.twilioSid || ''));
};
const positiveMs = (value) => {
  const ms = typeof value === 'string' ? Date.parse(value) : Number(value);
  return Number.isFinite(ms) && ms > 0 ? ms : 0;
};
const priorLatest = (base) => {
  const latestMs = positiveMs(base.latestInboundAtMs);
  const recvMs = positiveMs(base.receivedAtMs);
  if (latestMs >= recvMs && base.latestInboundSid) return { ms: latestMs, sid: String(base.latestInboundSid) };
  return { ms: Math.max(latestMs, recvMs), sid: String(base.twilioSid || '') };
};
const isNewerInbound = (ms, sid, prior) => ms > prior.ms
  || (ms === prior.ms && String(sid || '') > prior.sid);
const threadRefresh = (MessageSid, receivedAtMs, { isReaction = false } = {}) => (existing, base, existingMeta = null) => {
  const count = Math.max(1, Math.floor(Number(base.textCount)) || 1);
  if (base.twilioSid === MessageSid) return { payload: { textCount: count } };
  if (base.latestInboundSid === MessageSid) return { payload: { textCount: count }, keepContent: true };
  if (existing.read_at || existing.done_at) return { payload: { textCount: 1 } };
  const { isSmsReaction } = require('./sms-intent');
  const standingIsReaction = Boolean(base.isReaction || isSmsReaction(base.message || existing.body));
  const incomingMs = positiveMs(receivedAtMs);
  const prior = priorLatest(base);
  const incomingIsNewer = isNewerInbound(incomingMs, MessageSid, prior);
  // Real customer texts always take precedence over loud tapback reactions
  // regardless of webhook arrival or processing order. Keep the newest inbound
  // SID and observedAt independently of which message supplies the preview.
  const keepContent = isReaction !== standingIsReaction
    ? Boolean(isReaction)
    : isOlderMessage(receivedAtMs, MessageSid, base);
  const payload = { textCount: count + 1 };
  if (keepContent) {
    const metadata = incomingMs > prior.ms
      ? { metadata: { observedAt: new Date(Math.max(incomingMs, positiveMs(existingMeta?.observedAt))).toISOString() } }
      : {};
    if (incomingIsNewer) Object.assign(payload, { latestInboundSid: MessageSid, latestInboundAtMs: incomingMs });
    return { payload, keepContent: true, ...metadata };
  }
  if (!incomingIsNewer && prior.sid) {
    Object.assign(payload, { latestInboundSid: prior.sid, latestInboundAtMs: prior.ms });
  }
  return { payload, keepContent: false };
};

function reactionLeadWord(emojiToken) {
  if (/[\u2753\u2754]/.test(emojiToken)) return 'Questioned';
  if (/\u{1F44E}/u.test(emojiToken)) return 'Disliked';
  if (/\u{1F44D}/u.test(emojiToken)) return 'Liked';
  if (/[\u2764\u2665\u{1F9E1}\u{1F49B}\u{1F49A}\u{1F499}\u{1F49C}]/u.test(emojiToken)) return 'Loved';
  if (/[\u{1F602}\u{1F923}\u{1F606}]/u.test(emojiToken)) return 'Laughed at';
  if (/[\u2757\u203C\u26A0\u{1F6A8}]/u.test(emojiToken)) return 'Flagged';
  return 'Reacted to';
}

// Match the same emoji + zero-width padding grammar as sms-intent.js so reactions like
// `❓\u200bto “Still coming?”` or `Reacted ❓ to “...”` keep their meaning after stripEmoji.
const REACTION_EMOJI_SEQ_RE = '(?:\\p{Extended_Pictographic}|\\p{Emoji_Modifier}|\\u200d|\\ufe0f|\\p{Regional_Indicator}|[0-9#*]\\ufe0f?\\u20e3|[\\u{E0020}-\\u{E007F}])+';
const REACTION_PAD_RE = '[\\s\\u200b\\u200c\\ufeff]';
const REACTION_TARGET_RE = '(?:[\\u201c"][\\s\\S]+[\\u201d"]|an?\\s+(?:image|photo|video|audio message|attachment|message))';
const EMOJI_REACTION_PREVIEW_RE = new RegExp(`^${REACTION_PAD_RE}*(?:reacted\\s+)?(${REACTION_EMOJI_SEQ_RE})${REACTION_PAD_RE}*to\\s+(${REACTION_TARGET_RE})$`, 'iu');

// Rewrite emoji-led loud tapbacks (Android `<emoji> to “...”` and iOS `Reacted <emoji> to “...”`)
// into plain English before stripEmoji strips the leading emoji into a bare `"to “...”"` fragment.
function formatLoudReactionPreview(body) {
  const raw = String(body || '');
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 4000) return raw;
  const match = EMOJI_REACTION_PREVIEW_RE.exec(trimmed);
  if (!match) return raw;
  return `${reactionLeadWord(match[1])} ${match[2]}`;
}

// When the text reached us: the unified message row's own time, else now.
async function receivedAtMs(MessageSid) {
  try {
    const row = await db('messages').where({ channel: 'sms', twilio_sid: MessageSid }).first('created_at');
    const ms = row?.created_at ? new Date(row.created_at).getTime() : NaN;
    return Number.isFinite(ms) ? ms : Date.now();
  } catch (e) {
    return Date.now();
  }
}

// One bell row per unknown sender on a website or van-wrap tracking line (owner screenshot 2026-11-04: two texts
// from one number rang two "New text from wavespestcontrol.com" rows four minutes apart). It is the thread row a
// known customer's texts get (threadRefresh above): a new text rewrites it with the latest text and a running count,
// unread again and back on top, and still pushes. Keyed on a hash of the sender's number, so the row's metadata
// never holds the number in the clear. Still the new_lead bell (admin role only), as before. The key must never merge
// two senders: a sender with no digits keys on its raw value, and a text with no sender at all on itself.
const trackingThreadBellKey = (From, MessageSid) => {
  const raw = String(From || '').trim();
  const sender = raw.replace(/\D/g, '') || raw || `message:${MessageSid}`;
  return `sms-tracking-thread:${crypto.createHash('sha256').update(sender).digest('hex').slice(0, 32)}`;
};

async function resolveUnknownSenderBellName({ displayNameOverride, From, toPhone, message, MessageSid, skipHouseholdLink }) {
  if (displayNameOverride || skipHouseholdLink || !From) return displayNameOverride || null;
  const hh = await require('./sms-household-link')
    .resolveOrAutoLinkHouseholdForInbound(db, { phone: From, toPhone, body: message, smsSid: MessageSid })
    .catch(() => null);
  return hh?.displayLabel || await require('./admin-alert-names').nameOnFileForPhone(db, From).catch(() => null);
}

async function ringTrackingLineTextBell({
  From, To = null, toPhone, MessageSid, source, message, arrivedAtMs: precomputedArrivedAtMs = null, displayNameOverride = null, skipHouseholdLink = false,
}) {
  if (From && require('./internal-test-customers').isInternalTestContact({ phone: From })) {
    return { bellWritten: false, push: null, suppressed: true };
  }
  const arrivedAtMs = precomputedArrivedAtMs ?? await receivedAtMs(MessageSid);
  const resolvedSource = To ? await resolveUnknownOfficeSource(From, To, source, arrivedAtMs) : source;
  const { triggerNotification } = require('./notification-triggers');
  const name = await resolveUnknownSenderBellName({ displayNameOverride, From, toPhone: To || toPhone || null, message, MessageSid, skipHouseholdLink });
  return triggerNotification('new_lead', {
    name,
    twilioSid: MessageSid,
    phone: From,
    message: message || '',
    source: resolvedSource,
    textCount: 1,
    receivedAtMs: arrivedAtMs,
    // The unknown sender's thread, named by the message (no phone in a link).
    link: `/admin/communications?message=${encodeURIComponent(MessageSid)}`,
  }, { dedupeKey: trackingThreadBellKey(From, MessageSid), refreshOnDedupe: true, bumpOnRefresh: true, refreshPayload: threadRefresh(MessageSid, arrivedAtMs) });
}

// Owner 2026-11-04, "ring new": a text from a number with no customer record to a customer-facing
// office line (a location line or a Google Business Profile tracking line) rings the SAME one-row-per-sender new_lead
// bell as a website or van-wrap line, and pushes. Before this it wrote only a quiet Activity row (owner-alerts
// inbound-text), so 32 such texts from 16 numbers in 30 days never reached the owner's phone.
// Not rung: the AI assistant line (it answers strangers by design), a tech line, the internal alert line, a staff
// sender, a reaction, a courtesy closer, a text a spam screen judged a sales pitch, a text with no words and no photo.
// Website and van-wrap tracking lines ring directly via ringTrackingLineTextBell
// earlier in POST /sms, so ringUnknownOfficeText skips them to avoid double-ringing.
const DIRECT_TRACKING_LINE_TYPES = new Set(['domain_tracking', 'van_tracking']);

// The line in plain words for the bell title ("New text from the Parrish (Pest) line",
// or "New text from the Waves Main Line" without doubling the word "line").
function officeLineWords(numberConfig) {
  if (numberConfig.type === 'gbp_tracking') {
    const base = String(numberConfig.area || numberConfig.label || 'Google profile').trim();
    return /\bline$/i.test(base) ? `the ${base}` : `the ${base} Google profile line`;
  }
  const label = String(numberConfig.label || 'office').trim();
  return /\bline$/i.test(label) ? `the ${label}` : `the ${label} line`;
}

// Default-ring unknown senders on every customer-facing office, GBP, or paid-ad line
// (owner rulings 2026-11-04 "ring new" + 2026-12-06 default-ring minus exclusions).
// Not rung here: known customers (covered by ringSmsReplyBell), staff senders, internal test/owner phones,
// reactions, courtesy closers, the AI assistant line, tech lines, internal/unassigned lines,
// domain/van tracking lines (already rung via ringTrackingLineTextBell), and empty texts.
function isRingableUnknownText({ From, customer, staffSender, smsReaction, courtesyOnly, isAiNumber, numberConfig, To, message, mediaCount, allowTrackingLines = false }) {
  if (customer || staffSender || smsReaction || courtesyOnly || isAiNumber) return false;
  if (From && require('./internal-test-customers').isInternalTestContact({ phone: From })) return false;
  if (!(message || mediaCount) || (!allowTrackingLines && DIRECT_TRACKING_LINE_TYPES.has(numberConfig?.type))) return false;
  const TWILIO_NUMBERS = require('../config/twilio-numbers');
  return TWILIO_NUMBERS.isCustomerFacingSmsLine(numberConfig, To) && !TWILIO_NUMBERS.isTechLine(To);
}

function isBellDelivered(stats) {
  return Boolean(stats && !stats.error && (stats.bellWritten || Number(stats.push?.sent || 0) > 0));
}

// Shared automated-SMS senders (configured TWILIO_PHONE_NUMBER, main line, and
// Bradenton office line) can receive replies from prospects who originally
// called another Waves office. When a reply arrives on one of those shared
// senders after a delivered automated text from it, attribute the bell to the
// office line of their preceding inbound call.
const CALL_ORIGIN_ATTRIBUTION_DAYS = 30;

const last10Digits = (value) => String(value || '').replace(/\D/g, '').slice(-10);

function sharedAutoSmsLast10Set() {
  const TWILIO_NUMBERS = require('../config/twilio-numbers');
  const config = require('../config');
  return new Set(
    [config?.twilio?.phoneNumber, TWILIO_NUMBERS.getOutboundNumber(), TWILIO_NUMBERS.locations?.bradenton?.number]
      .map(last10Digits)
      .filter((d) => d.length === 10),
  );
}

function precedingOtherOfficeLocation(call, priorAuto, toLast10) {
  if (!call?.created_at || !priorAuto?.created_at) return '';
  if (new Date(call.created_at).getTime() > new Date(priorAuto.created_at).getTime()) return '';
  return last10Digits(call.to_phone) !== toLast10 ? String(call.location || '').trim() : '';
}

async function resolveUnknownOfficeSource(From, To, fallbackSource, arrivedAtMs = Date.now()) {
  const toLast10 = last10Digits(To);
  const fromDigits = last10Digits(From);
  if (!sharedAutoSmsLast10Set().has(toLast10) || fromDigits.length !== 10) return fallbackSource;
  try {
    const { excludeUnresolvedSendReservations } = require('./messaging/review-ask-reservation');
    const { whereNotSandboxCall } = require('./voice-agent/relay-protocol');
    const upperBound = new Date(Number.isFinite(arrivedAtMs) ? arrivedAtMs : Date.now());
    const since = new Date(upperBound.getTime() - CALL_ORIGIN_ATTRIBUTION_DAYS * 24 * 60 * 60 * 1000);
    const priorAuto = await db('sms_log')
      .where({ direction: 'outbound' })
      .where('created_at', '>=', since)
      .where('created_at', '<=', upperBound)
      .whereRaw("NOT (COALESCE(metadata->>'human_authored', '') = 'true' OR admin_user_id IS NOT NULL)")
      .whereRaw("RIGHT(regexp_replace(COALESCE(from_phone, ''), '[^0-9]', '', 'g'), 10) = ?", [toLast10])
      .whereRaw("RIGHT(regexp_replace(COALESCE(to_phone, ''), '[^0-9]', '', 'g'), 10) = ?", [fromDigits])
      .whereRaw("COALESCE(twilio_sid, '') ~ '^(SM|MM)'")
      .whereRaw("COALESCE(status, '') NOT IN ('failed', 'undelivered', 'canceled')")
      .modify(excludeUnresolvedSendReservations)
      .orderBy('created_at', 'desc')
      .first('id', 'created_at');
    if (!priorAuto) return fallbackSource;

    const callUpperBound = new Date(priorAuto.created_at);
    const call = await whereNotSandboxCall(db('call_log'))
      .where('direction', 'inbound')
      .where('created_at', '>=', since)
      .where('created_at', '<=', Number.isFinite(callUpperBound.getTime()) ? callUpperBound : upperBound)
      .whereRaw("RIGHT(regexp_replace(COALESCE(from_phone, ''), '[^0-9]', '', 'g'), 10) = ?", [fromDigits])
      .orderBy('created_at', 'desc')
      .first('to_phone', 'created_at', db.raw("metadata->>'location' AS location"));
    const loc = precedingOtherOfficeLocation(call, priorAuto, toLast10);
    if (loc) return /\bline$/i.test(loc) ? `the ${loc}` : `the ${loc} line`;
  } catch (err) {
    logger.warn('[twilio-webhook] unknown office source lookup failed', { code: err?.code || err?.name || 'error' });
  }
  return fallbackSource;
}

// True when handled (bell/push landed, OR suppressed for an internal test/owner phone
// so ringInboundNotifications does not fall through to the Activity alert).
// False when the text is not eligible, or the ring failed (quiet fallback stays).
// Never throws.
async function ringUnknownOfficeText(args) {
  const { From, MessageSid, message, mediaCount, displayNameOverride, skipHouseholdLink, allowTrackingLines, ...rest } = args;
  try {
    if (!rest.customer && From && require('./internal-test-customers').isInternalTestContact({ phone: From })) return true;
    if (!isRingableUnknownText({ ...rest, From, message, mediaCount, allowTrackingLines })) return false;
    const arrivedAtMs = await receivedAtMs(MessageSid);
    const source = await resolveUnknownOfficeSource(From, rest.To, officeLineWords(rest.numberConfig), arrivedAtMs);
    const stats = await ringTrackingLineTextBell({ From, toPhone: rest.To, MessageSid, source, message, arrivedAtMs, displayNameOverride, skipHouseholdLink });
    return isBellDelivered(stats);
  } catch (err) {
    logger.warn('[twilio-webhook] unknown office text ring failed', { code: err?.code || err?.name || 'error' });
    return false;
  }
}

// pushOnly: another alert row already carries this text, so only the phones ring.
async function ringSmsReplyBell({ customer, From, MessageSid, message, afterRead, leadPreference, isReaction, techLine, pushOnly }) {
  if (!customer && typeof afterRead !== 'function') throw new Error('Unknown SMS delivery requires read reconciliation');
  const { triggerNotification } = require('./notification-triggers');
  const unifiedStillUnread = () => db('messages').where({ channel: 'sms', twilio_sid: MessageSid }).first('is_read')
    .then((r) => r?.is_read !== true).catch(() => true);
  if (!(await unifiedStillUnread())) throw Object.assign(new Error('thread already read'), { alreadyRead: true });
  // A committed bell is delivery evidence even if its legacy receipt failed.
  // Keep identity outside the mutable payload: reads can retarget that payload.
  let dedupeKey = `sms-reply:${MessageSid}`;
  let existingBell = null;
  const payload = { fromName: null, fromPhone: From, message, threadId: null, twilioSid: MessageSid, leadPreference };
  // One piece of a longer number (a card sent in parts) is marked here: the alert sees only this one text.
  payload.billing = await require('./tech-visit-texts').isPieceOfNumber(db, { from: From, body: message, messageSid: MessageSid });
  if (isReaction) {
    payload.message = formatLoudReactionPreview(message);
    payload.isReaction = true;
  }
  const triggerOpts = { beforePush: unifiedStillUnread, dedupeKey, techLine, pushOnly };
  if (customer) {
    dedupeKey = threadBellKey(customer.id);
    const arrivedAtMs = await receivedAtMs(MessageSid);
    Object.assign(payload, { fromName: `${customer.first_name} ${customer.last_name}`, threadId: customer.id, textCount: 1, receivedAtMs: arrivedAtMs });
    Object.assign(triggerOpts, {
      dedupeKey, refreshOnDedupe: true, bumpOnRefresh: true,
      refreshPayload: threadRefresh(MessageSid, arrivedAtMs, { isReaction: Boolean(isReaction) }),
    });
  } else {
    existingBell = await db('notifications')
      .where({ recipient_type: 'admin' }).whereRaw("metadata->>'dedupeKey' = ?", [dedupeKey]).first('id', 'created_at');
  }
  const stats = existingBell
    ? { bellWritten: true, push: null, deduped: true }
    : await triggerNotification('sms_reply', payload, triggerOpts);
  let receiptWritten = false;
  if (!customer && isBellDelivered(stats)) {
    stats.deliveredAt = existingBell?.created_at || new Date();
    const writeReceipt = () => db('sms_log').where({ direction: 'inbound', twilio_sid: MessageSid }).update({
      metadata: db.raw("COALESCE(metadata, '{}'::jsonb) || ?::jsonb", [JSON.stringify({ sms_reply_alerted: true })]),
      updated_at: stats.deliveredAt,
    });
    receiptWritten = await writeReceipt()
      .then((updated) => updated > 0)
      .catch(() => writeReceipt().then((updated) => updated > 0))
      .catch((err) => {
        logger.warn('[notifications] SMS alert receipt failed', { code: err.code || 'unknown' });
        return false;
      });
  }
  if (stats && typeof stats === 'object') stats.receiptWritten = receiptWritten;
  try {
    if (!(await unifiedStillUnread())) {
      await (customer
        ? require('./notification-service').markInboundSmsReadAdmin({ customerId: customer.id, twilioSid: MessageSid })
        : afterRead({ From, MessageSid }));
    }
  } catch (e) { logger.warn('[notifications] sms_reply post-check failed', { code: e.code || 'unknown' }); }
  return stats;
}

// Durable per-message outcome markers; recovery treats each terminal one as
// settled. Resolves true only when the row was updated, after one retry, so a
// caller never reports a terminal outcome that was not recorded.
async function stampInboundSmsMeta(MessageSid, patch, label) {
  const write = () => db('sms_log').where({ direction: 'inbound', twilio_sid: MessageSid })
    .update({ metadata: db.raw("COALESCE(metadata, '{}'::jsonb) || ?::jsonb", [JSON.stringify(patch)]) });
  return write().then((updated) => updated > 0)
    .catch(() => write().then((updated) => updated > 0))
    .catch((err) => {
      logger.warn(`[twilio-webhook] sms_reply ${label} stamp failed`, { code: err.code || 'unknown' });
      return false;
    });
}

// A previous delivered receipt can cover this phone independent of claim state.
async function hasRecentUnknownSenderReceipt(From, excludeSid) {
  try {
    const prior = await db('sms_log')
      .where({ direction: 'inbound', from_phone: From })
      .whereRaw("metadata->>'sms_reply_alerted' = 'true'")
      .where('updated_at', '>', new Date(Date.now() - UNKNOWN_SENDER_ALERT_WINDOW_MS))
      .whereNot('twilio_sid', excludeSid)
      .first('id');
    return Boolean(prior);
  } catch (e) {
    logger.warn('[twilio-webhook] repeat-sender check failed', { code: e.code || 'unknown' });
    return false;
  }
}

// Use the same fenced lifecycle for webhooks and process-independent recovery.
async function dispatchUnknownSenderAlert({ From, MessageSid, message, recovery = false, afterRead }) {
  // Without a recorded eligibility marker a failed delivery would be invisible
  // to recovery; report unhandled before claiming so the caller keeps the message.
  if (!recovery && !(await stampInboundSmsMeta(MessageSid, { sms_reply_eligible: true }, 'eligibility'))) return false;
  const lease = await claimUnknownSenderAlertWindow(From);
  if (!lease.claimed) {
    // Another owner holds this sender. A confirmed receipt covers this message
    // terminally; an in-progress lease leaves it eligible for recovery.
    if (!(await hasRecentUnknownSenderReceipt(From, MessageSid))) return true;
    return stampInboundSmsMeta(MessageSid, { sms_reply_covered: true }, 'coverage');
  }
  if (recovery) {
    const row = await db('sms_log').where({ direction: 'inbound', twilio_sid: MessageSid }).first('metadata')
      .catch(() => null);
    const meta = row?.metadata || {};
    if (meta.sms_reply_eligible !== true
      || [meta.sms_reply_alerted, meta.sms_reply_covered, meta.sms_reply_read, meta.sms_reply_suppressed, meta.sms_reply_ai_answered].includes(true)
      || (meta.sms_reply_processing_until
      && new Date(meta.sms_reply_processing_until).getTime() > Date.now())) {
      await releaseUnknownSenderAlertClaim(From, lease.token);
      return false;
    }
  }
  if (await hasRecentUnknownSenderReceipt(From, MessageSid)) {
    // Coverage is a terminal outcome: recovery must not re-alert this message
    // once the covering receipt ages out. Unrecorded coverage is not handled.
    const covered = await stampInboundSmsMeta(MessageSid, { sms_reply_covered: true }, 'coverage');
    await releaseUnknownSenderAlertClaim(From, lease.token);
    return covered;
  }
  let delivered = false;
  let suppressed = false;
  let stats = {};
  let alreadyRead = false;
  try {
    stats = await withLeaseHeartbeat(From, lease, () => ringSmsReplyBell({ customer: null, From, MessageSid, message, afterRead })) || {};
    const { error, bellWritten, push } = stats;
    delivered = !error && Boolean(bellWritten || Number(push?.sent) > 0);
    suppressed = Boolean(stats.suppressed || stats.policySilenced);
  } catch (e) {
    if (e.alreadyRead) { alreadyRead = true; logger.info('[notifications] sms_reply skipped — thread read before the bell'); }
    else logger.error('[notifications] unknown-sender sms_reply trigger failed', { code: e.code || 'unknown' });
  }
  if (delivered && stats.receiptWritten !== false) {
    await confirmUnknownSenderAlertWindow(From, lease.token, stats.deliveredAt);
  } else {
    await releaseUnknownSenderAlertClaim(From, lease.token);
    // Suppression and read-before-bell are terminal only once their marker is recorded.
    if (suppressed) suppressed = await stampInboundSmsMeta(MessageSid, { sms_reply_suppressed: true }, 'suppression');
    if (alreadyRead) alreadyRead = await stampInboundSmsMeta(MessageSid, { sms_reply_read: true }, 'read');
  }
  return delivered || suppressed || alreadyRead;
}

module.exports = { ringSmsReplyBell, ringTrackingLineTextBell, ringUnknownOfficeText, resolveUnknownOfficeSource, dispatchUnknownSenderAlert, claimUnknownSenderAlertWindow, confirmUnknownSenderAlertWindow, releaseUnknownSenderAlertClaim, formatLoudReactionPreview };
