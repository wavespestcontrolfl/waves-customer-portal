const db = require('../models/db');
const {
  HUMAN_REPLY_TYPES,
  DRAFT_REPLY_TYPES,
  NON_ACTIONABLE_INBOUND_TYPES,
  inboundNeedsResponse,
  phoneIdentitySql,
  canonicalSmsFallbackAddressSql,
  canonicalSmsLegacyLinkSql,
  draftIdSql,
  draftReplyToMessageIdSql,
} = require('./sms-response-policy');
const { personCallBackSql } = require('./staff-contact');
const { VOICE_RELAY_SANDBOX_SOURCE } = require('./voice-agent/relay-protocol');
const { POST_CALL_ROW_SOURCES, TERMINAL_CALL_STATUSES } = require('../utils/call-timeline');
const { staffActionInboundSql } = require('./sms-staff-action-answers');

// Owner ruling 2026-09-28: the Messages "needs a reply" badge and its
// Unanswered-filtered inbox only count inbound texts from this instant
// forward, not the full historical backlog. Production callers pass this
// constant as `since`; tests pass null/an earlier date to keep old fixtures
// pending without rewriting their timestamps.
const NEEDS_REPLY_SINCE = '2026-09-28T09:25:00Z';

// Outbound rows older than this before an inbound cannot answer it or give it
// context (outbound_events joins on it).
const REPLY_LOOKBACK = "INTERVAL '24 hours'";

// When a call ended, as SQL over a call_log alias: the stamp /call-status
// writes from Twilio's own event time. Nothing else is trusted as an end: a
// callback card's customer_leg.ended_at is our receipt time, and a late
// callback would move it past texts sent after the hangup. A row without the
// stamp that was inserted when the call began gets insert time plus duration,
// which is early by the ring time and so only ever leaves a text pending. A
// row inserted after the call was over (call-timeline.js) says nothing about
// when the call happened, so without the stamp it has no end (NULL) and
// answers nothing. The pattern has no "?" and no ":word": db.raw reads either
// as a binding. Shared with the customer-contact alert witnesses
// (admin-alert-contact-witnesses.js).
function callEndedAtSql(alias = 'spoken') {
  return `COALESCE(
    CASE WHEN ${alias}.metadata->>'ended_at' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]{8,12}Z$'
      THEN CAST(${alias}.metadata->>'ended_at' AS timestamptz) END,
    CASE WHEN ${postCallRowSql(alias)} IS NOT TRUE
      THEN ${alias}.created_at + make_interval(secs => COALESCE(${alias}.duration_seconds, 0)) END)`;
}

// A row inserted after the call was over (call-timeline.js createdAfterTheCall).
function postCallRowSql(alias) {
  return `(${alias}.metadata->>'source' IN (${[...POST_CALL_ROW_SOURCES].map((source) => `'${source}'`).join(', ')})
    AND NOT (${alias}.metadata->>'source' = 'status_callback'
      AND COALESCE(${alias}.metadata->>'inserted_on_status', '') NOT IN ('', ${[...TERMINAL_CALL_STATUSES].map((status) => `'${status}'`).join(', ')})))`;
}

// When the customer placed the call, as SQL over a call_log alias: the SQL form
// of call-timeline.js callStartedAt. created_at is the start unless the row was
// inserted after the call (a status callback on a terminal event, a recording
// recovery), when the call's own length (the largest positive of
// duration_seconds and recording_duration_seconds) is backed out of it.
function callStartedAtSql(alias = 'call_log') {
  return `(CASE WHEN ${postCallRowSql(alias)} IS TRUE
    THEN ${alias}.created_at - make_interval(secs => GREATEST(0, COALESCE(${alias}.duration_seconds, 0), COALESCE(${alias}.recording_duration_seconds, 0)))
    ELSE ${alias}.created_at END)`;
}

// Join only the final canonical candidates. The badge and the phone list
// see the same read/Done snapshot without loading whole conversation metadata.
function inboxStateSql(enabled, contact, endpoint) {
  if (!enabled) return { projected: '', latest: '', fields: '', joins: '' };
  return {
    // Mirror the log's exact resolved-address exclusions for this list only.
    projected: `, (${contact} = ANY(CAST(:excludePhones AS text[]))
               OR ${endpoint} = ANY(CAST(:excludePhones AS text[]))) AS inbox_internal`,
    latest: ', s.inbox_internal',
    fields: `, li.inbox_internal, im.is_read, ic.inbox_handled_at,
           ic.metadata->'inbox_peer_triage'->li.peer AS peer_triage`,
    joins: `JOIN messages im ON im.id = li.id
    JOIN conversations ic ON ic.id = im.conversation_id`,
  };
}

function isAfterDone(inboundAt, handledAt, peerState) {
  const boundary = peerState ? peerState.handledAt : handledAt;
  return !boundary || Boolean(inboundAt && new Date(inboundAt) > new Date(boundary));
}

function openInboxRows(rows) {
  return rows.filter((row) => !row.inbox_internal && isAfterDone(row.created_at, row.inbox_handled_at, row.peer_triage));
}

// Shared source for the Messages needs-response badge, filtered inbox, and
// unanswered-text watcher. The watcher opts into legacy-only rows so a failed
// canonical write cannot erase historical work; badge IDs remain canonical.
async function loadPendingSmsConversations({
  excludePhones = [],
  customerId = null,
  includeLegacyOnly = false, includeInboxState,
  cutoff = null,
  since = null,
  includeExpired = true,
  limit = null,
  dbh = db,
} = {}) {
  const projectedContactPhone = `(CASE WHEN s.source = 'canonical' THEN
    CASE WHEN s.direction = 'inbound'
      THEN COALESCE(NULLIF(legacy.from_phone, ''), s.contact_phone)
      ELSE COALESCE(NULLIF(legacy.to_phone, ''), s.contact_phone) END
    ELSE s.contact_phone END)`;
  const projectedEndpoint = `(CASE WHEN s.source = 'canonical' THEN
    CASE WHEN s.direction = 'inbound'
      THEN COALESCE(NULLIF(legacy.to_phone, ''), s.our_endpoint_id)
      ELSE COALESCE(NULLIF(legacy.from_phone, ''), s.our_endpoint_id) END
    ELSE s.our_endpoint_id END)`;
  const inbox = inboxStateSql(includeInboxState, projectedContactPhone, projectedEndpoint);
  const blockedPeer = phoneIdentitySql('b.number');
  const callPeer = phoneIdentitySql("(CASE WHEN spoken.direction = 'outbound' THEN spoken.to_phone ELSE spoken.from_phone END)");
  const callEndedAt = callEndedAtSql('spoken');
  const customerPeer = phoneIdentitySql('candidate_customer.phone');
  // An uncertain historical STOP must never migrate to a customer's changed
  // primary phone. Legacy/receipt events still suppress their original peer.
  const stopPeer = phoneIdentitySql("COALESCE(NULLIF(stop_receipt.phone, ''), NULLIF(stop_legacy.from_phone, ''), NULLIF(stop_message.metadata->>'sms_contact_phone', ''), NULLIF(stop_conversation.contact_phone, ''), '')");
  const legacyStopPeer = phoneIdentitySql('stop_log.from_phone');
  const receiptStopPeer = phoneIdentitySql('receipt_stop.phone');
  const draftId = draftIdSql("COALESCE(audit.metadata->>'draft_id', s.metadata_draft_id)");
  const draftReplyToMessageId = draftReplyToMessageIdSql('response_draft.sms_log_id');
  const canonicalFallback = canonicalSmsFallbackAddressSql({
    messageAlias: 'm', conversationAlias: 'c', customerAlias: 'cu',
  });
  const canonicalLegacyLink = canonicalSmsLegacyLinkSql({
    messageAlias: 's', conversationAlias: 'original_thread',
  });
  // With a `since` floor only inbounds at/after it can be returned, and the
  // outbound rows that can answer or give context to one start no earlier than
  // REPLY_LOOKBACK before it. Bounding the raw SMS scans to that window returns
  // the same rows as filtering the full history, without scanning it. A
  // null-SID legacy twin shares its canonical row's created_at exactly, so both
  // sides of that link fall in or out of the window together.
  const inSinceWindow = (column) => `(CAST(:since AS timestamptz) IS NULL
    OR ${column} > CAST(:since AS timestamptz) - ${REPLY_LOOKBACK})`;
  // A text is also answered once a person booked a visit or recorded a payment for the text's
  // customer within 24 hours after it (sms-staff-action-answers.js, by customer id and never by phone).
  const staffActionCte = `, staff_action_inbound AS MATERIALIZED (
      ${staffActionInboundSql('enriched_inbound')}
    )`;
  const staffActionJoin = '\n    LEFT JOIN staff_action_inbound staff_action ON staff_action.inbound_id = li.id';
  const staffActionFilter = '\n      AND staff_action.inbound_id IS NULL';
  const { rows = [] } = await (dbh || db).raw(`
    WITH canonical_sms AS MATERIALIZED (
      SELECT 'canonical'::text AS source, m.id, m.direction, m.body AS message_body,
             m.created_at, m.twilio_sid, m.message_type AS canonical_message_type,
             m.delivery_status AS canonical_delivery_status,
             m.metadata AS canonical_metadata, COALESCE(m.media, '[]'::jsonb) AS media,
             c.customer_id,
             ${canonicalFallback.contactPhoneSql} AS contact_phone,
             ${canonicalFallback.endpointSql} AS our_endpoint_id
      FROM messages m
      JOIN conversations c ON c.id = m.conversation_id
      LEFT JOIN customers cu ON cu.id = c.customer_id
      WHERE m.channel = 'sms'
        AND ${inSinceWindow('m.created_at')}
        AND (CAST(:customerId AS uuid) IS NULL OR m.direction = 'outbound'
          OR c.customer_id = CAST(:customerId AS uuid))
        AND NOT (COALESCE(c.our_endpoint_id, '') = ANY(CAST(:excludePhones AS text[]))
          OR COALESCE(c.contact_phone, '') = ANY(CAST(:excludePhones AS text[]))
          OR COALESCE(cu.phone, '') = ANY(CAST(:excludePhones AS text[])))
    ), canonical_legacy_links AS MATERIALIZED (
      SELECT s.id AS message_id, legacy.*
      FROM messages s
      JOIN conversations original_thread ON original_thread.id = s.conversation_id
      LEFT JOIN LATERAL (
        ${canonicalLegacyLink}
      ) legacy ON true
      WHERE s.channel = 'sms'
        AND ${inSinceWindow('s.created_at')}
    ), legacy_only_sms AS MATERIALIZED (
      SELECT 'legacy'::text AS source, sl.id, sl.direction, sl.message_body,
             sl.created_at, sl.twilio_sid, sl.message_type AS canonical_message_type,
             sl.status AS canonical_delivery_status, sl.metadata AS canonical_metadata,
             '[]'::jsonb AS media, sl.customer_id,
             CASE WHEN sl.direction = 'inbound' THEN sl.from_phone ELSE sl.to_phone END AS contact_phone,
             CASE WHEN sl.direction = 'inbound' THEN sl.to_phone ELSE sl.from_phone END AS our_endpoint_id
      FROM sms_log sl
      LEFT JOIN customers cu ON cu.id = sl.customer_id
      WHERE (CAST(:customerId AS uuid) IS NULL OR sl.direction = 'outbound'
        OR sl.customer_id = CAST(:customerId AS uuid))
        AND ${inSinceWindow('sl.created_at')}
        AND NOT EXISTS (
          SELECT 1 FROM messages twin
          WHERE twin.channel = 'sms' AND twin.twilio_sid = sl.twilio_sid
            AND twin.direction = sl.direction
        )
        AND NOT EXISTS (
          SELECT 1 FROM canonical_legacy_links twin
          WHERE sl.twilio_sid IS NULL AND twin.id = sl.id
        )
        AND NOT (COALESCE(sl.to_phone, '') = ANY(CAST(:excludePhones AS text[]))
          OR COALESCE(sl.from_phone, '') = ANY(CAST(:excludePhones AS text[]))
          OR COALESCE(cu.phone, '') = ANY(CAST(:excludePhones AS text[])))
    ), base_sms AS MATERIALIZED (
      SELECT * FROM canonical_sms
      UNION ALL
      SELECT * FROM legacy_only_sms
    ), projected_events AS MATERIALIZED (
      SELECT s.*, ${phoneIdentitySql(projectedContactPhone)} AS peer, ${phoneIdentitySql(projectedEndpoint)} AS endpoint${inbox.projected},
             CASE WHEN s.source = 'legacy' THEN s.id ELSE legacy.id END AS legacy_id,
             CASE WHEN optout_receipt.message_sid IS NOT NULL THEN 'opt_out'
               ELSE COALESCE(legacy.message_type, s.canonical_message_type, '') END AS message_type,
             COALESCE(legacy.status, s.canonical_delivery_status, '') AS delivery_status,
             COALESCE(s.canonical_metadata, '{}'::jsonb)
               || COALESCE(legacy.metadata, '{}'::jsonb) AS metadata,
             COALESCE(legacy.metadata->>'draft_id',
               s.canonical_metadata->>'draft_id') AS metadata_draft_id,
             CASE WHEN s.source = 'legacy' THEN s.created_at
               ELSE COALESCE(legacy.created_at, s.created_at) END AS response_created_at,
             -- inbound_events filters on this boolean, not on direction text:
             -- a CTE column has no statistics, so Postgres sizes "= 'inbound'"
             -- at 0.5% of rows and a boolean at 50%. The 0.5% guess (7 rows
             -- for ~2,000) planned outbound_events as a compare-every-pair loop.
             s.direction = 'inbound' AS is_inbound
      FROM base_sms s
      LEFT JOIN canonical_legacy_links legacy
        ON s.source = 'canonical' AND legacy.message_id = s.id
      LEFT JOIN inbound_sms_optout_receipts optout_receipt
        ON s.direction = 'inbound' AND optout_receipt.message_sid = s.twilio_sid
    ), inbound_events AS MATERIALIZED (
      SELECT * FROM projected_events s
      WHERE s.is_inbound
        AND (CAST(:cutoff AS timestamptz) IS NULL OR s.created_at <= CAST(:cutoff AS timestamptz))
        AND (CAST(:includeExpired AS boolean) OR s.created_at >= now() - interval '30 days')
        AND (CAST(:since AS timestamptz) IS NULL OR s.created_at >= CAST(:since AS timestamptz))
    ), latest_inbound AS MATERIALIZED (
      SELECT DISTINCT ON (s.peer, s.endpoint)
        s.id, s.source, s.legacy_id, s.peer, s.endpoint, s.customer_id,
        s.message_body, s.message_type, s.metadata, s.media, s.created_at, s.twilio_sid${inbox.latest}
      FROM inbound_events s
      WHERE s.peer <> '' AND s.endpoint <> ''
        AND s.message_type <> ALL(CAST(:ignoredInboundTypes AS text[]))
        AND s.message_type NOT LIKE 'job\\_%'
        AND NOT EXISTS (SELECT 1 FROM blocked_numbers b WHERE ${blockedPeer} = s.peer AND b.block_type IS DISTINCT FROM 'silent_voicemail')
      ORDER BY s.peer, s.endpoint, s.created_at DESC, (s.source = 'canonical') DESC, s.id DESC
    ), enriched_inbound AS MATERIALIZED (
      SELECT li.*, li.metadata || COALESCE(audit.metadata, '{}'::jsonb) AS enriched_metadata
      FROM latest_inbound li
      LEFT JOIN LATERAL (
        SELECT mal.metadata
        FROM messaging_audit_log mal
        WHERE mal.provider_message_id = li.twilio_sid AND mal.channel = 'sms'
        ORDER BY mal.created_at DESC, mal.id DESC LIMIT 1
      ) audit ON true
    ), outbound_events AS MATERIALIZED (
      SELECT s.*, li.id AS inbound_id, li.created_at AS inbound_created_at,
             response_draft.intent AS draft_intent,
             CASE WHEN li.source = 'legacy' THEN response_draft.sms_log_id
               WHEN li.twilio_sid IS NULL AND response_draft.sms_log_id = li.legacy_id THEN li.id
               ELSE ${draftReplyToMessageId} END AS draft_reply_to_event_id
      FROM enriched_inbound li
      JOIN projected_events s ON s.peer = li.peer AND s.endpoint = li.endpoint
        AND s.direction = 'outbound'
        AND s.created_at > li.created_at - ${REPLY_LOOKBACK}
      LEFT JOIN LATERAL (
        SELECT mal.metadata
        FROM messaging_audit_log mal
        WHERE mal.provider_message_id = s.twilio_sid AND mal.channel = 'sms'
        ORDER BY mal.created_at DESC, mal.id DESC LIMIT 1
      ) audit ON true
      LEFT JOIN message_drafts response_draft ON response_draft.id = ${draftId}
    ), prior_context AS MATERIALIZED (
      SELECT DISTINCT ON (prev.inbound_id) prev.inbound_id AS id, prev.message_body
      FROM outbound_events prev
      WHERE prev.delivery_status IN ('queued', 'sent', 'delivered')
        AND prev.message_type <> 'internal_alert'
        AND prev.response_created_at < prev.inbound_created_at
        AND prev.response_created_at > prev.inbound_created_at - INTERVAL '24 hours'
      ORDER BY prev.inbound_id, prev.response_created_at DESC, prev.id DESC
    ), answered_inbound AS MATERIALIZED (
      SELECT DISTINCT os.inbound_id
      FROM outbound_events os
      WHERE os.message_type = ANY(CAST(:humanReplyTypes AS text[]))
        AND os.delivery_status IN ('queued', 'sent', 'delivered')
        AND os.response_created_at > os.inbound_created_at
        AND (os.message_type <> ALL(CAST(:draftReplyTypes AS text[]))
          OR os.draft_reply_to_event_id = os.inbound_id)
        AND os.draft_intent IS DISTINCT FROM 'click_followup'
    ), spoken_inbound AS MATERIALIZED (
      -- Owner ruling 2026-10-03: a text is answered once a person at Waves
      -- has SPOKEN with that number — the customer who texts and then calls
      -- in must not sit in the needs-reply list. Inbound: a person answered.
      -- Outbound: the shared staff-contact definition (a staff-placed call
      -- whose reviewed recording heard a live conversation, not voicemail);
      -- the row's own status and duration are the staff leg's and prove
      -- nothing. The call must END after the text arrived: a row is inserted
      -- when dialing starts, so a text sent while the phone rings, or during
      -- the conversation, is answered by it.
      -- Only calls from the day before the oldest candidate text onward are
      -- read and normalized (a call row is inserted at or after its start,
      -- and no call runs a day), so the scan is bounded like the SMS scans.
      SELECT DISTINCT li.id AS inbound_id
      FROM enriched_inbound li
      JOIN (
        SELECT ${callPeer} AS peer, ${callEndedAt} AS ended_at
        FROM call_log spoken
        WHERE spoken.created_at > (SELECT MIN(created_at) FROM enriched_inbound) - ${REPLY_LOOKBACK}
          AND spoken.status = 'completed'
          AND COALESCE(spoken.source, '') <> '${VOICE_RELAY_SANDBOX_SOURCE}'
          AND ((spoken.direction = 'inbound' AND spoken.answered_by = 'human')
            OR (spoken.direction = 'outbound' AND ${personCallBackSql('spoken')}))
      ) call ON call.peer = li.peer AND call.ended_at > li.created_at
    )${staffActionCte}, all_stop_events AS MATERIALIZED (
      SELECT ${stopPeer} AS peer,
             CASE WHEN stop_receipt.message_sid IS NOT NULL
               THEN LEAST(stop_message.created_at, stop_receipt.applied_at)
               ELSE stop_message.created_at END AS created_at
      FROM messages stop_message
      JOIN conversations stop_conversation ON stop_conversation.id = stop_message.conversation_id
      LEFT JOIN customers stop_customer ON stop_customer.id = stop_conversation.customer_id
      LEFT JOIN canonical_legacy_links stop_legacy ON stop_legacy.message_id = stop_message.id
      LEFT JOIN inbound_sms_optout_receipts stop_receipt
        ON stop_receipt.message_sid = stop_message.twilio_sid
      WHERE stop_message.channel = 'sms' AND stop_message.direction = 'inbound'
        -- A STOP at or before since never suppresses a returned inbound.
        AND ${inSinceWindow('stop_message.created_at')}
        AND (stop_receipt.message_sid IS NOT NULL
          OR COALESCE(stop_legacy.message_type, stop_message.message_type, '') = 'opt_out')
        AND NOT (COALESCE(stop_conversation.our_endpoint_id, '') = ANY(CAST(:excludePhones AS text[]))
          OR COALESCE(stop_conversation.contact_phone, '') = ANY(CAST(:excludePhones AS text[]))
          OR COALESCE(stop_customer.phone, '') = ANY(CAST(:excludePhones AS text[])))
      UNION ALL
      SELECT ${legacyStopPeer},
             CASE WHEN stop_receipt.message_sid IS NOT NULL
               THEN LEAST(stop_log.created_at, stop_receipt.applied_at)
               ELSE stop_log.created_at END
      FROM sms_log stop_log
      LEFT JOIN customers stop_log_customer ON stop_log_customer.id = stop_log.customer_id
      LEFT JOIN inbound_sms_optout_receipts stop_receipt
        ON stop_receipt.message_sid = stop_log.twilio_sid
      WHERE stop_log.direction = 'inbound'
        AND (stop_log.message_type = 'opt_out' OR stop_receipt.message_sid IS NOT NULL)
        AND NOT EXISTS (
          SELECT 1 FROM messages stop_twin
          WHERE stop_twin.channel = 'sms' AND stop_twin.twilio_sid = stop_log.twilio_sid
            AND stop_twin.direction = stop_log.direction
        )
        AND NOT (COALESCE(stop_log.to_phone, '') = ANY(CAST(:excludePhones AS text[]))
          OR COALESCE(stop_log.from_phone, '') = ANY(CAST(:excludePhones AS text[]))
          OR COALESCE(stop_log_customer.phone, '') = ANY(CAST(:excludePhones AS text[])))
      UNION ALL
      SELECT ${receiptStopPeer}, receipt_stop.applied_at
      FROM inbound_sms_optout_receipts receipt_stop
      WHERE NOT (COALESCE(receipt_stop.phone, '') = ANY(CAST(:excludePhones AS text[])))
        AND NOT EXISTS (
          SELECT 1 FROM messages receipt_message
          WHERE receipt_message.channel = 'sms' AND receipt_message.direction = 'inbound'
            AND receipt_message.twilio_sid = receipt_stop.message_sid
        )
        AND NOT EXISTS (
          SELECT 1 FROM sms_log receipt_log
          WHERE receipt_log.direction = 'inbound'
            AND receipt_log.twilio_sid = receipt_stop.message_sid
        )
    ), latest_stop AS MATERIALIZED (
      SELECT peer, MAX(created_at) AS stopped_at
      FROM all_stop_events WHERE peer <> '' GROUP BY peer
    ), unique_customer_peer AS MATERIALIZED (
      -- A number names a customer only when exactly one live customer has
      -- it. Every customer's number is normalized once here and joined by
      -- peer; a per-text lookup scanned all customers twice per pending text.
      SELECT by_peer.peer,
             (array_agg(by_peer.id))[1] AS id,
             (array_agg(by_peer.first_name))[1] AS first_name,
             (array_agg(by_peer.last_name))[1] AS last_name
      FROM (
        SELECT ${customerPeer} AS peer, candidate_customer.id,
               candidate_customer.first_name, candidate_customer.last_name
        FROM customers candidate_customer
        WHERE candidate_customer.deleted_at IS NULL
      ) by_peer
      WHERE by_peer.peer <> ''
      GROUP BY by_peer.peer
      HAVING count(*) = 1
    )
    SELECT li.id, li.source, li.legacy_id, li.peer, li.endpoint, li.message_body, li.created_at,
           li.enriched_metadata AS metadata, li.media,
           prior_context.message_body AS prior_outbound_body,
           customer_match.id AS customer_id,
           NULLIF(TRIM(COALESCE(customer_match.first_name, '') || ' '
             || COALESCE(customer_match.last_name, '')), '') AS customer_name${inbox.fields}
    FROM enriched_inbound li
    ${inbox.joins}
    LEFT JOIN prior_context ON prior_context.id = li.id
    LEFT JOIN answered_inbound answered ON answered.inbound_id = li.id
    LEFT JOIN latest_stop stop ON stop.peer = li.peer
    LEFT JOIN spoken_inbound spoken ON spoken.inbound_id = li.id${staffActionJoin}
    LEFT JOIN unique_customer_peer customer_match ON customer_match.peer = li.peer
    WHERE answered.inbound_id IS NULL
      AND spoken.inbound_id IS NULL${staffActionFilter}
      AND (stop.stopped_at IS NULL OR stop.stopped_at <= li.created_at)
      AND (CAST(:includeLegacyOnly AS boolean) OR li.source = 'canonical')
  `, {
    customerId: customerId || null,
    excludePhones,
    includeLegacyOnly,
    cutoff: cutoff || null,
    since: since || null,
    includeExpired,
    ignoredInboundTypes: NON_ACTIONABLE_INBOUND_TYPES,
    humanReplyTypes: HUMAN_REPLY_TYPES,
    draftReplyTypes: DRAFT_REPLY_TYPES,
  });

  const actionable = rows.filter((row) => inboundNeedsResponse({
    direction: 'inbound', body: row.message_body,
    priorOutboundBody: row.prior_outbound_body,
    media: row.media, metadata: row.metadata,
  })).sort((left, right) => new Date(right.created_at) - new Date(left.created_at));
  const totalCount = actionable.length;
  const capped = Number.isInteger(limit) && limit >= 0 ? actionable.slice(0, limit) : actionable;
  return capped.map((row) => ({ ...row, total_count: String(totalCount) }));
}

// The Messages badge counts a needs-a-reply text only while nobody has read it
// (owner 2026-11-19, "Mark Texts Read" option A): opening the thread or Mark
// read takes it off the badge. The Unanswered filter and the unworked-comms
// digest read loadPendingSmsConversations directly and keep every
// needs-a-reply text, read or not. A row with no `messages` twin (legacy-only)
// cannot be read from the inbox, so it stays.
async function withoutReadRows(rows) {
  const ids = rows.map((row) => row.id).filter(Boolean);
  if (!ids.length) return rows;
  const read = new Set(await db('messages').whereIn('id', ids).where({ is_read: true }).pluck('id'));
  return rows.filter((row) => !read.has(row.id));
}

function countPeers(rows) {
  return new Set(rows.map((row) => row.peer)).size;
}

function countOfficeReplies(pending) {
  const open = openInboxRows(pending);
  return {
    needsReplyConversations: countPeers(open),
    unreadNeedsReplyConversations: countPeers(open.filter((row) => !row.is_read)),
  };
}

async function countPendingSmsConversations({
  excludePhones = [], customerId = null, includePending = false, since = null, unreadOnly = false, role = null,
} = {}) {
  const office = unreadOnly && role === 'admin' && !customerId;
  const pending = await loadPendingSmsConversations({ excludePhones, customerId, since, includeInboxState: office });
  let actionable = pending;
  if (unreadOnly) actionable = office ? pending.filter((row) => !row.is_read) : await withoutReadRows(pending);
  const result = {
    conversations: countPeers(actionable),
    messages: actionable.length,
    ...(office ? countOfficeReplies(pending) : {}),
  };
  if (includePending) {
    result.pendingMessageIds = actionable
      .filter((row) => row.source === 'canonical')
      .map((row) => row.id);
  }
  return result;
}

module.exports = { isAfterDone, openInboxRows, loadPendingSmsConversations, countPendingSmsConversations, callEndedAtSql, callStartedAtSql, NEEDS_REPLY_SINCE };
