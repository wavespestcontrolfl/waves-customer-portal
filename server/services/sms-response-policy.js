const { isCourtesyOnly, outboundAsksForReply } = require('./sms-intent');
const { phoneIdentityKey } = require('../utils/phone');

// Keep this list aligned with the unanswered-communications watcher. These
// are the outbound SMS types that represent a real answer to the customer;
// reminders, receipts, review asks, and other automated sends do not.
const HUMAN_REPLY_TYPES = Object.freeze([
  'manual',
  'ai_approved',
  'ai_revised',
  'ai_assistant',
  'ai_assistant_reply',
]);
const DRAFT_REPLY_TYPES = Object.freeze(['ai_approved', 'ai_revised']);

// Owner ruling 2026-12-19: portal confirmation texts sent when staff reschedules,
// cancels, places a recurring visit, or sends an estimate clear an unanswered
// inbound text (within 72h). Timer/route texts (reminders, en-route, receipts,
// review asks, rain-out moves) never clear an unanswered customer question.
const STAFF_ACTION_CONFIRMATION_SMS_TYPES = Object.freeze([
  'appointment_rescheduled',
  'reschedule_series_confirmation',
  'appointment_recurring_placement_confirmed',
  'service_cancellation_confirmation',
  'service_cancellation_scoped_confirmation',
  'service_cancellation_end_of_term_confirmation',
  'estimate_sent',
  'estimate_updated',
  'estimate_sent_move',
  'estimate_sent_yard_finding',
  'estimate_sent_yard_finding_photo',
]);

const NON_ACTIONABLE_INBOUND_TYPES = Object.freeze([
  'opt_out',
  'opt_in',
  'sms_reaction',
  'help_request',
  'reschedule_reply',
  // A new-home postcard text the portal answered itself with the home's link (routes/twilio-webhook.js, services/mail/
  // home-text-to-book.js): the automated reply is not a human answer, so the text must not sit in the needs-reply queue.
  'mail_home_text_to_book',
  // Exact 1/2 reply consumed by Phase 2a wide-net slot booking (services/call-wide-net-slot-reply.js).
  'call_wide_net_slot_reply',
]);

function phoneIdentitySql(column) {
  const trimmed = String(column || '').trim();
  const expr = /^[a-z_][a-z0-9_.]*$/i.test(trimmed) ? trimmed : `(${column})`;
  const digits = `REGEXP_REPLACE(COALESCE(${expr}, ''), '[^0-9]', '', 'g')`;
  return `(CASE WHEN LENGTH(${expr}) = 12 AND LEFT(${expr}, 2) = '+1' AND TRANSLATE(SUBSTRING(${expr}, 3), '0123456789', '') = '' THEN SUBSTRING(${expr}, 3)
    WHEN LENGTH(${expr}) = 10 AND TRANSLATE(${expr}, '0123456789', '') = '' THEN ${expr}
    WHEN LENGTH(${expr}) = 11 AND LEFT(${expr}, 1) = '1' AND TRANSLATE(${expr}, '0123456789', '') = '' THEN SUBSTRING(${expr}, 2)
    WHEN ${digits} = '' THEN ''
    WHEN ${digits} ~ '^1[0-9]{10}$' THEN RIGHT(${digits}, 10)
    WHEN ${digits} ~ '^[0-9]{10}$' AND COALESCE(${expr}, '') NOT LIKE '+%' THEN ${digits}
    ELSE '+' || ${digits} END)`;
}

function assertSqlAliases(aliases) {
  for (const identifier of aliases) {
    if (!/^[a-z_][a-z0-9_]*$/i.test(identifier || '')) throw new Error('Invalid SMS SQL alias');
  }
}

// Immutable canonical event addresses fall back through message metadata
// before the mutable thread/customer records. Webhook writes stamp both
// metadata fields, while older backfills may only have the thread/customer.
function canonicalSmsFallbackAddressSql({ messageAlias, conversationAlias, customerAlias }) {
  assertSqlAliases([messageAlias, conversationAlias, customerAlias]);
  return {
    contactPhoneSql: `COALESCE(NULLIF(${messageAlias}.metadata->>'sms_contact_phone', ''), NULLIF(${conversationAlias}.contact_phone, ''), ${customerAlias}.phone, '')`,
    endpointSql: `COALESCE(NULLIF(${messageAlias}.metadata->>'sms_our_endpoint_id', ''), ${conversationAlias}.our_endpoint_id, '')`,
  };
}

// Shared match predicate linking a historical null-SID canonical message to its
// legacy sms_log row (used by both lateral and set-based readers).
function canonicalSmsNullSidMatchSql({
  messageAlias,
  conversationAlias = null,
  bodySql = `${messageAlias}.body`,
  customerIdSql = `${conversationAlias}.customer_id`,
  threadContactPhoneSql = `${conversationAlias}.contact_phone`,
  threadEndpointSql = `${conversationAlias}.our_endpoint_id`,
  metaEndpointSql = `${messageAlias}.metadata->>'sms_our_endpoint_id'`,
}) {
  assertSqlAliases([messageAlias, ...(conversationAlias ? [conversationAlias] : [])]);
  const legacyEndpoint = phoneIdentitySql("CASE WHEN sl.direction = 'inbound' THEN sl.to_phone ELSE sl.from_phone END");
  const legacyPeer = phoneIdentitySql("CASE WHEN sl.direction = 'inbound' THEN sl.from_phone ELSE sl.to_phone END");
  const canonicalEndpoint = phoneIdentitySql(`COALESCE(NULLIF(${metaEndpointSql}, ''), ${threadEndpointSql})`);
  const canonicalThreadPeer = phoneIdentitySql(threadContactPhoneSql);
  return `${messageAlias}.twilio_sid IS NULL AND sl.twilio_sid IS NULL
      AND sl.direction = ${messageAlias}.direction
      AND sl.created_at = ${messageAlias}.created_at
      AND NULLIF(sl.message_body, '') IS NOT DISTINCT FROM ${bodySql}
      AND sl.customer_id IS NOT DISTINCT FROM ${customerIdSql}
      AND ${legacyEndpoint} = ${canonicalEndpoint}
      AND (${customerIdSql} IS NOT NULL
        OR ${legacyPeer} = ${canonicalThreadPeer})`;
}

// Resolve the exact legacy event linked to one canonical message. Provider
// SIDs are authoritative. Historical null-SID backfills are linked only when
// their event fields identify one unique legacy row.
function canonicalSmsLegacyLinkSql({ messageAlias, conversationAlias, columns = 'sl.*' }) {
  assertSqlAliases([messageAlias, conversationAlias]);
  const nullSidMatch = canonicalSmsNullSidMatchSql({ messageAlias, conversationAlias });
  return `SELECT candidates.* FROM (
    SELECT ${columns}, 1::bigint AS match_count
    FROM sms_log sl
    WHERE ${messageAlias}.twilio_sid IS NOT NULL
      AND sl.twilio_sid = ${messageAlias}.twilio_sid
      AND sl.direction = ${messageAlias}.direction
    UNION ALL
    SELECT ${columns}, count(*) OVER () AS match_count
    FROM sms_log sl
    WHERE ${nullSidMatch}
  ) candidates
  WHERE ${messageAlias}.twilio_sid IS NOT NULL OR candidates.match_count = 1
  ORDER BY candidates.created_at DESC, candidates.id DESC
  LIMIT 1`;
}

function canonicalSmsAddressProjectionSql({
  messageAlias,
  conversationAlias,
  customerAlias,
  legacyAlias,
}) {
  assertSqlAliases([legacyAlias]);
  const fallback = canonicalSmsFallbackAddressSql({ messageAlias, conversationAlias, customerAlias });
  const contactPhoneSql = `(CASE WHEN ${messageAlias}.direction = 'inbound'
    THEN COALESCE(NULLIF(${legacyAlias}.from_phone, ''), ${fallback.contactPhoneSql})
    ELSE COALESCE(NULLIF(${legacyAlias}.to_phone, ''), ${fallback.contactPhoneSql}) END)`;
  const endpointSql = `(CASE WHEN ${messageAlias}.direction = 'inbound'
    THEN COALESCE(NULLIF(${legacyAlias}.to_phone, ''), ${fallback.endpointSql})
    ELSE COALESCE(NULLIF(${legacyAlias}.from_phone, ''), ${fallback.endpointSql}) END)`;
  return {
    contactPhoneSql,
    endpointSql,
    peerSql: phoneIdentitySql(contactPhoneSql),
  };
}

function draftIdSql(metadataExpression) {
  const value = `(${metadataExpression})`;
  return `(CASE WHEN ${value} ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    THEN ${value}::uuid ELSE NULL END)`;
}

// Resolve a draft's legacy inbound anchor to the canonical message id used by
// the inbox. Missing or duplicate canonical twins fail closed so an approved
// draft cannot be credited to the wrong customer question.
function draftReplyToMessageIdSql(draftSmsLogIdExpression) {
  return `(SELECT CASE WHEN COUNT(canonical_inbound.id) = 1
    THEN MIN(canonical_inbound.id::text)::uuid ELSE NULL END
    FROM sms_log draft_inbound
    JOIN messages canonical_inbound
      ON canonical_inbound.twilio_sid = draft_inbound.twilio_sid
     AND canonical_inbound.channel = 'sms'
     AND canonical_inbound.direction = 'inbound'
    WHERE draft_inbound.id = (${draftSmsLogIdExpression})
      AND draft_inbound.direction = 'inbound')`;
}

// A signed STOP can commit its durable receipt before a delayed retry repairs
// the canonical inbox row. Readers must use that receipt for both command
// classification and chronology without rewriting history. Keep the
// canonical message_type available to authorization scopes (notably job_*);
// these expressions are only for the client-facing response projection.
function inboundSmsReceiptProjectionSql({
  messageAlias,
  legacyAlias,
  receiptAlias,
}) {
  for (const identifier of [messageAlias, legacyAlias, receiptAlias]) {
    if (!/^[a-z_][a-z0-9_]*$/i.test(identifier || '')) throw new Error('Invalid SMS receipt projection alias');
  }
  const receiptMatch = `${receiptAlias}.message_sid IS NOT NULL
    AND ${messageAlias}.channel = 'sms'
    AND ${messageAlias}.direction = 'inbound'`;
  return {
    joinSql: `LEFT JOIN inbound_sms_optout_receipts ${receiptAlias}
      ON ${receiptAlias}.message_sid = ${messageAlias}.twilio_sid
     AND ${messageAlias}.channel = 'sms'
     AND ${messageAlias}.direction = 'inbound'`,
    responseMessageTypeSql: `(CASE WHEN ${receiptMatch} THEN 'opt_out'
      ELSE COALESCE(${legacyAlias}.message_type, ${messageAlias}.message_type) END)`,
    effectiveCreatedAtSql: `(CASE WHEN ${receiptMatch}
      THEN LEAST(${messageAlias}.created_at, ${receiptAlias}.applied_at)
      ELSE ${messageAlias}.created_at END)`,
  };
}

async function loadPriorOutboundBodies(db, messages, {
  customerScoped = false,
  fallbackCustomerPhone = null,
} = {}) {
  const contexts = (messages || []).filter((message) => (
    message.direction === 'inbound' && (message.channel == null || message.channel === 'sms')
  )).map((message) => ({
    message_id: message.id,
    inbound_at: message.created_at,
    peer_key: phoneIdentityKey(message.effective_contact_phone || message.contact_phone || message.customer_phone || fallbackCustomerPhone),
    endpoint_key: phoneIdentityKey(message.effective_our_endpoint_id || message.our_endpoint_id),
    customer_id: message.customer_id || null,
  })).filter((context) => (
    context.message_id && context.inbound_at && context.peer_key && context.endpoint_key
      && (!customerScoped || context.customer_id)
  ));
  if (!contexts.length) return new Map();

  const priorPeer = phoneIdentitySql("COALESCE(NULLIF(prior_conversation.contact_phone, ''), prior_customer.phone, '')");
  const priorEndpoint = phoneIdentitySql("COALESCE(prior_conversation.our_endpoint_id, '')");
  const customerJoin = customerScoped ? 'AND canonical_threads.customer_id = inbound_context.customer_id' : '';
  const result = await db.raw(`
    WITH inbound_context AS MATERIALIZED (
      SELECT * FROM jsonb_to_recordset(?::jsonb) AS input(
        message_id uuid, inbound_at timestamptz, peer_key text, endpoint_key text, customer_id uuid
      )
    ), canonical_threads AS MATERIALIZED (
      SELECT prior_conversation.id, prior_conversation.customer_id,
             ${priorPeer} AS peer_key, ${priorEndpoint} AS endpoint_key
      FROM conversations prior_conversation
      LEFT JOIN customers prior_customer ON prior_customer.id = prior_conversation.customer_id
      WHERE prior_conversation.channel = 'sms'
    ), thread_candidates AS MATERIALIZED (
      SELECT inbound_context.message_id, inbound_context.inbound_at, canonical_threads.id AS conversation_id
      FROM inbound_context
      JOIN canonical_threads
        ON canonical_threads.peer_key = inbound_context.peer_key
       AND canonical_threads.endpoint_key = inbound_context.endpoint_key
       ${customerJoin}
    ), relevant_threads AS MATERIALIZED (
      SELECT conversation_id, min(inbound_at) - interval '24 hours' AS earliest,
             max(inbound_at) AS latest
      FROM thread_candidates GROUP BY conversation_id
    ), accepted_outbound AS MATERIALIZED (
      SELECT prior.id, prior.conversation_id, prior.body,
             COALESCE(prior_legacy.created_at, prior.created_at) AS response_created_at
      FROM relevant_threads
      JOIN messages prior ON prior.conversation_id = relevant_threads.conversation_id
        AND prior.created_at > relevant_threads.earliest
      LEFT JOIN LATERAL (
        SELECT sl.message_type, sl.status, sl.created_at
        FROM sms_log sl
        WHERE sl.twilio_sid = prior.twilio_sid AND sl.direction = prior.direction
        ORDER BY sl.created_at DESC, sl.id DESC LIMIT 1
      ) prior_legacy ON true
      WHERE prior.channel = 'sms' AND prior.direction = 'outbound'
        AND COALESCE(prior_legacy.created_at, prior.created_at) < relevant_threads.latest
        AND COALESCE(prior_legacy.status, prior.delivery_status, '') IN ('queued', 'sent', 'delivered')
        AND COALESCE(prior_legacy.message_type, prior.message_type, '') <> 'internal_alert'
    )
    SELECT DISTINCT ON (thread_candidates.message_id)
           thread_candidates.message_id, accepted_outbound.body
    FROM thread_candidates
    JOIN accepted_outbound ON accepted_outbound.conversation_id = thread_candidates.conversation_id
      AND accepted_outbound.response_created_at < thread_candidates.inbound_at
      AND accepted_outbound.response_created_at > thread_candidates.inbound_at - interval '24 hours'
    ORDER BY thread_candidates.message_id, accepted_outbound.response_created_at DESC, accepted_outbound.id DESC
  `, [JSON.stringify(contexts)]);
  return new Map((result.rows || result).map((row) => [String(row.message_id), row.body]));
}

function jsonObject(value) {
  if (!value) return {};
  if (typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value !== 'string') return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function mediaItems(value) {
  if (!value) return [];
  if (Array.isArray(value)) return value;
  if (typeof value !== 'string') return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

// Narrow client-safe flags. Raw metadata remains server-only. Historical
// rows predate the webhook's courtesyOnly stamp, so classify their body with
// the same fail-safe detector. An attachment always keeps an inbound text
// actionable even when its caption is a courtesy phrase.
function responseFlags({
  direction,
  body,
  media,
  metadata,
  legacyMetadata,
  auditMetadata,
  priorOutboundBody,
} = {}) {
  const meta = { ...jsonObject(metadata), ...jsonObject(legacyMetadata), ...jsonObject(auditMetadata) };
  const directMedia = mediaItems(media);
  const attachments = directMedia.length ? directMedia : mediaItems(meta.media);
  const inbound = direction === 'inbound';
  const hasMedia = inbound && attachments.length > 0;
  const stampedCourtesy = typeof meta.courtesyOnly === 'boolean' ? meta.courtesyOnly : null;
  const courtesyOnly = inbound && !hasMedia && (
    stampedCourtesy === true
    || (stampedCourtesy == null
      && priorOutboundBody != null
      && isCourtesyOnly(body, { awaitingAnswer: outboundAsksForReply(priorOutboundBody) }))
  );
  const spamEnforced = inbound && !hasMedia && meta.spam_verdict?.enforced === true;
  return { courtesyOnly, spamEnforced, hasMedia };
}

function inboundNeedsResponse(message) {
  const flags = responseFlags(message);
  return flags.hasMedia || (!flags.courtesyOnly && !flags.spamEnforced);
}

function hasStaffActionConfirmation(metadata, legacyMetadata, auditMetadata) {
  for (const raw of [metadata, legacyMetadata, auditMetadata]) {
    const obj = jsonObject(raw);
    if (obj.staff_action_confirmation === true || obj.staff_action_confirmation === 'true') return true;
  }
  return false;
}

function outboundIsAnswer({
  direction,
  messageType,
  status,
  isClickFollowup = false,
  replyToMessageId = null,
  allowStaffConfirmations = false,
  metadata = null,
  legacyMetadata = null,
  auditMetadata = null,
} = {}) {
  if (direction !== 'outbound') return false;
  if (!['queued', 'sent', 'delivered'].includes(status)) return false;
  if (HUMAN_REPLY_TYPES.includes(messageType)) {
    return !isClickFollowup && (!DRAFT_REPLY_TYPES.includes(messageType) || Boolean(replyToMessageId));
  }
  if (allowStaffConfirmations && STAFF_ACTION_CONFIRMATION_SMS_TYPES.includes(messageType)) {
    return hasStaffActionConfirmation(metadata, legacyMetadata, auditMetadata);
  }
  return false;
}

module.exports = {
  HUMAN_REPLY_TYPES,
  DRAFT_REPLY_TYPES,
  STAFF_ACTION_CONFIRMATION_SMS_TYPES,
  NON_ACTIONABLE_INBOUND_TYPES,
  phoneIdentitySql,
  canonicalSmsFallbackAddressSql,
  canonicalSmsNullSidMatchSql,
  canonicalSmsLegacyLinkSql,
  canonicalSmsAddressProjectionSql,
  draftIdSql,
  draftReplyToMessageIdSql,
  inboundSmsReceiptProjectionSql,
  loadPriorOutboundBodies,
  responseFlags,
  inboundNeedsResponse,
  outboundIsAnswer,
  _private: { jsonObject, mediaItems },
};
