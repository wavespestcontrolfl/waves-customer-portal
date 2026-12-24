const db = require('../models/db');
const {
  HUMAN_REPLY_TYPES,
  DRAFT_REPLY_TYPES,
  STAFF_ACTION_CONFIRMATION_SMS_TYPES,
  NON_ACTIONABLE_INBOUND_TYPES,
  inboundNeedsResponse,
  phoneIdentitySql,
  canonicalSmsFallbackAddressSql,
  canonicalSmsNullSidMatchSql,
  draftIdSql,
  draftReplyToMessageIdSql,
} = require('./sms-response-policy');

// Cross-line replies only clear an inbound text on another Waves line when a human
// sent a manual text or explicitly approved a draft tied to that inbound message
// (never autonomous ai_assistant / ai_assistant_reply messages).
const CROSS_LINE_HUMAN_REPLY_TYPES = Object.freeze(['manual', ...DRAFT_REPLY_TYPES]);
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

// Narrow sms_log projections for canonical legacy links: avoids carrying wide
// message_body/metadata/ai columns through intermediate CTEs, keeping every
// hash/sort inside work_mem with zero disk spills.
const INBOUND_LEGACY_COLUMNS = 'sl.id, sl.from_phone, sl.to_phone, sl.message_type, sl.created_at';
const OUTBOUND_LEGACY_COLUMNS = "sl.id, sl.customer_id, sl.from_phone, sl.to_phone, sl.message_type, sl.status, sl.metadata->>'draft_id' AS legacy_draft_id, (COALESCE(sl.metadata->>'staff_action_confirmation', '') = 'true') AS legacy_staff_confirmation, sl.created_at";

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
    joins: `JOIN conversations ic ON ic.id = im.conversation_id`,
  };
}

function isAfterDone(inboundAt, handledAt, peerState) {
  const boundary = peerState ? peerState.handledAt : handledAt;
  return !boundary || Boolean(inboundAt && new Date(inboundAt) > new Date(boundary));
}

// Owner rulings 2026-12-07 & 2026-12-19: read threads older than 14 days drop
// off the office Schedule reply banner and Messages Needs-reply list, while
// unread threads always stay visible regardless of age.
const OFFICE_NEEDS_REPLY_READ_MAX_DAYS = 14;
const OFFICE_REPLY_DAY_MS = 24 * 60 * 60 * 1000;

function isWithinOfficeReplyWindow(row, now, maxReadAgeDays) {
  if (!row.is_read || maxReadAgeDays == null) return true;
  if (!row.created_at) return false;
  const createdMs = new Date(row.created_at).getTime();
  if (!Number.isFinite(createdMs)) return false;
  return createdMs >= now.getTime() - (maxReadAgeDays * OFFICE_REPLY_DAY_MS);
}

function openInboxRows(rows, { now = new Date(), maxReadAgeDays = null } = {}) {
  return rows.filter((row) => (
    !row.inbox_internal
    && isAfterDone(row.created_at, row.inbox_handled_at, row.peer_triage)
    && isWithinOfficeReplyWindow(row, now, maxReadAgeDays)
  ));
}

function buildWindowPredicates({ since, cutoff, includeExpired, customerId }) {
  const hasSince = since != null;
  const hasCutoff = cutoff != null;
  const hasCustomer = customerId != null;
  return {
    // Direct indexable range predicates (no "CAST(:x) IS NULL OR ...") so
    // Postgres uses messages_direction_channel_created_at_index & sms_log_created_at_index.
    inboundCreatedBounds: (col) => [
      hasSince ? `AND ${col} >= CAST(:since AS timestamptz)` : '',
      hasCutoff ? `AND ${col} <= CAST(:cutoff AS timestamptz)` : '',
      !includeExpired ? `AND ${col} >= now() - interval '30 days'` : '',
    ].filter(Boolean).join('\n        '),
    stopSinceBound: (col) => (hasSince ? `AND ${col} > CAST(:since AS timestamptz) - ${REPLY_LOOKBACK}` : ''),
    outboundSinceBound: (col) => (hasSince ? `AND ${col} > CAST(:since AS timestamptz) - ${REPLY_LOOKBACK}` : ''),
    customerBound: (col) => (hasCustomer ? `AND ${col} = CAST(:customerId AS uuid)` : ''),
  };
}

function buildCustomerLookupSql(includeCustomer, customerPeer) {
  if (!includeCustomer) {
    return {
      cte: '',
      select: 'NULL::uuid AS customer_id, NULL::text AS customer_name',
      join: '',
    };
  }
  // Scope customer phone normalization to peers present in latest_inbound
  // BEFORE grouping (preserves exact HAVING count(*) = 1 uniqueness check
  // while cutting the grouped set from all customers to only pending peers).
  return {
    cte: `, unique_customer_peer AS MATERIALIZED (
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
        AND by_peer.peer IN (SELECT peer FROM latest_inbound)
      GROUP BY by_peer.peer
      HAVING count(*) = 1
    )`,
    select: `customer_match.id AS customer_id,
           NULLIF(TRIM(COALESCE(customer_match.first_name, '') || ' '
             || COALESCE(customer_match.last_name, '')), '') AS customer_name`,
    join: '\n    LEFT JOIN unique_customer_peer customer_match ON customer_match.peer = li.peer',
  };
}

function buildInboundCtesSql({ bounds, inbox, legacyInbox, blockedPeer, canonicalFallback, inboundContactPhone, inboundEndpoint, inboundNullSidMatch, everyTextOf }) {
  return `canonical_inbound_raw AS MATERIALIZED (
      SELECT m.id, m.conversation_id, m.direction,
             m.created_at, m.twilio_sid, m.message_type AS canonical_message_type,
             m.metadata->>'sms_our_endpoint_id' AS meta_our_endpoint_id,
             c.customer_id, c.contact_phone AS thread_contact_phone, c.our_endpoint_id AS thread_our_endpoint_id,
             ${canonicalFallback.contactPhoneSql} AS contact_phone,
             ${canonicalFallback.endpointSql} AS our_endpoint_id,
             (COALESCE(c.our_endpoint_id, '') = ANY(CAST(:excludePhones AS text[]))
               OR COALESCE(c.contact_phone, '') = ANY(CAST(:excludePhones AS text[]))
               OR COALESCE(cu.phone, '') = ANY(CAST(:excludePhones AS text[]))) AS is_excluded
      FROM messages m
      JOIN conversations c ON c.id = m.conversation_id
      LEFT JOIN customers cu ON cu.id = c.customer_id
      WHERE m.channel = 'sms' AND m.direction = 'inbound'
        ${bounds.inboundCreatedBounds('m.created_at')}
        ${bounds.customerBound('c.customer_id')}
    ), inbound_legacy_by_sid AS MATERIALIZED (
      SELECT DISTINCT ON (sl.twilio_sid) sl.twilio_sid, ${INBOUND_LEGACY_COLUMNS}
      FROM sms_log sl
      WHERE sl.direction = 'inbound' AND sl.twilio_sid IS NOT NULL
        AND sl.twilio_sid IN (SELECT twilio_sid FROM canonical_inbound_raw WHERE NOT is_excluded AND twilio_sid IS NOT NULL)
      ORDER BY sl.twilio_sid, sl.created_at DESC, sl.id DESC
    ), inbound_legacy_null_sid AS MATERIALIZED (
      SELECT matched.canonical_id, matched.id, matched.from_phone, matched.to_phone, matched.message_type
      FROM (
        SELECT s.id AS canonical_id, sl.id, sl.from_phone, sl.to_phone, sl.message_type,
               count(*) OVER (PARTITION BY s.id) AS match_count
        FROM canonical_inbound_raw s
        JOIN messages m_null ON m_null.id = s.id
        JOIN sms_log sl ON ${inboundNullSidMatch}
        WHERE s.twilio_sid IS NULL
      ) matched
      WHERE matched.match_count = 1
    ), canonical_inbound_linked AS MATERIALIZED (
      SELECT true AS is_canonical, s.id, COALESCE(legacy_sid.id, legacy_null.id) AS legacy_id,
             s.created_at, s.twilio_sid, s.customer_id,
             ${phoneIdentitySql(inboundContactPhone)} AS peer,
             ${phoneIdentitySql(inboundEndpoint)} AS endpoint${inbox.projected},
             CASE WHEN optout_receipt.message_sid IS NOT NULL THEN 'opt_out'
               ELSE COALESCE(legacy_sid.message_type, legacy_null.message_type, s.canonical_message_type, '') END AS message_type,
             s.is_excluded
      FROM canonical_inbound_raw s
      LEFT JOIN inbound_legacy_by_sid legacy_sid ON legacy_sid.twilio_sid = s.twilio_sid
      LEFT JOIN inbound_legacy_null_sid legacy_null ON legacy_null.canonical_id = s.id
      LEFT JOIN inbound_sms_optout_receipts optout_receipt ON optout_receipt.message_sid = s.twilio_sid
    ), legacy_only_inbound AS (
      SELECT false AS is_canonical, sl.id, sl.id AS legacy_id, sl.created_at, sl.twilio_sid, sl.customer_id,
             ${phoneIdentitySql('sl.from_phone')} AS peer,
             ${phoneIdentitySql('sl.to_phone')} AS endpoint${legacyInbox.projected},
             CASE WHEN optout_receipt.message_sid IS NOT NULL THEN 'opt_out' ELSE COALESCE(sl.message_type, '') END AS message_type,
             false AS is_excluded
      FROM sms_log sl
      LEFT JOIN customers cu ON cu.id = sl.customer_id
      LEFT JOIN inbound_sms_optout_receipts optout_receipt ON optout_receipt.message_sid = sl.twilio_sid
      WHERE sl.direction = 'inbound'
        ${bounds.inboundCreatedBounds('sl.created_at')}
        ${bounds.customerBound('sl.customer_id')}
        AND NOT EXISTS (SELECT 1 FROM canonical_inbound_raw c_twin WHERE c_twin.twilio_sid = sl.twilio_sid)
        AND NOT EXISTS (SELECT 1 FROM messages twin WHERE twin.channel = 'sms' AND twin.direction = 'inbound' AND twin.twilio_sid = sl.twilio_sid)
        AND NOT EXISTS (SELECT 1 FROM canonical_inbound_linked twin WHERE sl.twilio_sid IS NULL AND twin.legacy_id = sl.id)
        AND NOT (COALESCE(sl.to_phone, '') = ANY(CAST(:excludePhones AS text[]))
          OR COALESCE(sl.from_phone, '') = ANY(CAST(:excludePhones AS text[]))
          OR COALESCE(cu.phone, '') = ANY(CAST(:excludePhones AS text[])))
    ), inbound_events AS (
      SELECT * FROM canonical_inbound_linked WHERE NOT is_excluded UNION ALL SELECT * FROM legacy_only_inbound
    ), latest_inbound AS MATERIALIZED (
      SELECT DISTINCT ON (s.peer, s.endpoint${everyTextOf ? ', s.id' : ''})
        s.id, s.is_canonical, s.legacy_id, s.peer, s.endpoint, s.customer_id,
        s.message_type, s.created_at, s.twilio_sid${inbox.latest}
      FROM inbound_events s
      WHERE s.peer <> '' AND s.endpoint <> ''${everyTextOf ? ' AND s.peer = ANY(CAST(:everyTextOf AS text[]))' : ''}
        AND s.message_type <> ALL(CAST(:ignoredInboundTypes AS text[]))
        AND s.message_type NOT LIKE 'job\\_%'
        AND NOT EXISTS (SELECT 1 FROM blocked_numbers b WHERE ${blockedPeer} = s.peer AND b.block_type IS DISTINCT FROM 'silent_voicemail')
      ORDER BY s.peer, s.endpoint, ${everyTextOf ? 's.id, ' : ''}s.created_at DESC, s.is_canonical DESC, s.id DESC
    )`;
}

function buildOutboundRawCtesSql({ bounds, canonicalFallback, outboundContactPhone, outboundEndpoint, outboundNullSidMatch }) {
  return `outbound_bounds AS MATERIALIZED (
      SELECT MIN(created_at) - ${REPLY_LOOKBACK} AS min_at FROM latest_inbound
    ), canonical_outbound_raw AS MATERIALIZED (
      SELECT m.id, m.conversation_id, m.direction, m.created_at, m.twilio_sid,
             m.message_type AS canonical_message_type, m.delivery_status AS canonical_delivery_status,
             m.metadata->>'draft_id' AS canonical_draft_id,
             (COALESCE(m.metadata->>'staff_action_confirmation', '') = 'true') AS canonical_staff_confirmation,
             m.metadata->>'sms_our_endpoint_id' AS meta_our_endpoint_id,
             c.customer_id, c.contact_phone AS thread_contact_phone, c.our_endpoint_id AS thread_our_endpoint_id,
             ${canonicalFallback.contactPhoneSql} AS contact_phone,
             ${canonicalFallback.endpointSql} AS our_endpoint_id,
             (COALESCE(c.our_endpoint_id, '') = ANY(CAST(:excludePhones AS text[]))
               OR COALESCE(c.contact_phone, '') = ANY(CAST(:excludePhones AS text[]))
               OR COALESCE(cu.phone, '') = ANY(CAST(:excludePhones AS text[]))) AS is_excluded
      FROM messages m
      JOIN conversations c ON c.id = m.conversation_id
      LEFT JOIN customers cu ON cu.id = c.customer_id
      CROSS JOIN outbound_bounds ob
      WHERE m.channel = 'sms' AND m.direction = 'outbound'
        AND ob.min_at IS NOT NULL AND m.created_at > ob.min_at
        ${bounds.outboundSinceBound('m.created_at')}
    ), outbound_legacy_by_sid AS MATERIALIZED (
      SELECT DISTINCT ON (sl.twilio_sid) sl.twilio_sid, ${OUTBOUND_LEGACY_COLUMNS}
      FROM sms_log sl
      WHERE sl.direction = 'outbound' AND sl.twilio_sid IS NOT NULL
        AND sl.twilio_sid IN (SELECT twilio_sid FROM canonical_outbound_raw WHERE NOT is_excluded AND twilio_sid IS NOT NULL)
      ORDER BY sl.twilio_sid, sl.created_at DESC, sl.id DESC
    ), outbound_legacy_null_sid AS MATERIALIZED (
      SELECT matched.canonical_id, matched.id, matched.customer_id, matched.from_phone, matched.to_phone,
             matched.message_type, matched.status, matched.legacy_draft_id,
             matched.legacy_staff_confirmation, matched.created_at
      FROM (
        SELECT s.id AS canonical_id, ${OUTBOUND_LEGACY_COLUMNS},
               count(*) OVER (PARTITION BY s.id) AS match_count
        FROM canonical_outbound_raw s
        JOIN messages m_null ON m_null.id = s.id
        JOIN sms_log sl ON ${outboundNullSidMatch}
        WHERE s.twilio_sid IS NULL
      ) matched
      WHERE matched.match_count = 1
    ), canonical_outbound_linked AS MATERIALIZED (
      SELECT true AS is_canonical, s.id, COALESCE(legacy_sid.id, legacy_null.id) AS legacy_id,
             COALESCE(s.customer_id, legacy_sid.customer_id, legacy_null.customer_id) AS customer_id,
             s.created_at, s.twilio_sid,
             ${phoneIdentitySql(outboundContactPhone)} AS peer,
             ${phoneIdentitySql(outboundEndpoint)} AS endpoint,
             COALESCE(legacy_sid.message_type, legacy_null.message_type, s.canonical_message_type, '') AS message_type,
             COALESCE(legacy_sid.status, legacy_null.status, s.canonical_delivery_status, '') AS delivery_status,
             COALESCE(legacy_sid.legacy_draft_id, legacy_null.legacy_draft_id, s.canonical_draft_id) AS metadata_draft_id,
             (s.canonical_staff_confirmation OR COALESCE(legacy_sid.legacy_staff_confirmation, false)
               OR COALESCE(legacy_null.legacy_staff_confirmation, false)) AS is_staff_confirmation,
             COALESCE(legacy_sid.created_at, legacy_null.created_at, s.created_at) AS response_created_at,
             s.is_excluded
      FROM canonical_outbound_raw s
      LEFT JOIN outbound_legacy_by_sid legacy_sid ON legacy_sid.twilio_sid = s.twilio_sid
      LEFT JOIN outbound_legacy_null_sid legacy_null ON legacy_null.canonical_id = s.id
    ), legacy_only_outbound_candidates AS MATERIALIZED (
      SELECT sl.id, sl.customer_id, sl.created_at, sl.twilio_sid, sl.to_phone, sl.from_phone,
             COALESCE(sl.message_type, '') AS message_type,
             COALESCE(sl.status, '') AS delivery_status,
             sl.metadata->>'draft_id' AS metadata_draft_id,
             (COALESCE(sl.metadata->>'staff_action_confirmation', '') = 'true') AS is_staff_confirmation
      FROM sms_log sl
      LEFT JOIN customers cu ON cu.id = sl.customer_id
      CROSS JOIN outbound_bounds ob
      WHERE sl.direction = 'outbound' AND ob.min_at IS NOT NULL AND sl.created_at > ob.min_at
        ${bounds.outboundSinceBound('sl.created_at')}
        AND NOT EXISTS (SELECT 1 FROM canonical_outbound_raw c_twin WHERE c_twin.twilio_sid = sl.twilio_sid)
        AND NOT EXISTS (SELECT 1 FROM messages twin WHERE twin.channel = 'sms' AND twin.direction = 'outbound' AND twin.twilio_sid = sl.twilio_sid)
        AND NOT EXISTS (SELECT 1 FROM canonical_outbound_linked twin WHERE sl.twilio_sid IS NULL AND twin.legacy_id = sl.id)
        AND NOT (COALESCE(sl.to_phone, '') = ANY(CAST(:excludePhones AS text[]))
          OR COALESCE(sl.from_phone, '') = ANY(CAST(:excludePhones AS text[]))
          OR COALESCE(cu.phone, '') = ANY(CAST(:excludePhones AS text[])))
    )`;
}

function buildAnsweredInboundCteSql(draftId, draftReplyToMessageId) {
  const crossCustomerPeer = phoneIdentitySql('c.phone');
  const convPeer = phoneIdentitySql('cv.contact_phone');
  return `cross_line_unlinked_peers AS MATERIALIZED (
      SELECT DISTINCT os.peer
      FROM outbound_events os
      WHERE NOT os.same_endpoint
        AND os.inbound_customer_id IS NULL
        AND os.outbound_endpoint <> ''
        AND os.message_type = ANY(CAST(:crossLineHumanReplyTypes AS text[]))
        AND os.delivery_status = 'delivered'
        AND os.response_created_at > os.inbound_created_at
    ), cross_line_shared_peers AS MATERIALIZED (
      SELECT peer
      FROM (
        SELECT ${crossCustomerPeer} AS peer, c.id AS customer_id
        FROM customers c
        WHERE c.deleted_at IS NULL
          AND ${crossCustomerPeer} IN (SELECT peer FROM cross_line_unlinked_peers)
        UNION
        SELECT ${convPeer} AS peer, cv.customer_id
        FROM conversations cv
        WHERE cv.customer_id IS NOT NULL
          AND ${convPeer} IN (SELECT peer FROM cross_line_unlinked_peers)
      ) owners
      GROUP BY peer
      HAVING count(DISTINCT customer_id) > 1
    ), answered_inbound AS MATERIALIZED (
      SELECT DISTINCT os.inbound_id
      FROM outbound_events os
      LEFT JOIN LATERAL (
        SELECT mal.metadata FROM messaging_audit_log mal
        WHERE mal.provider_message_id = os.twilio_sid AND mal.channel = 'sms'
        ORDER BY mal.created_at DESC, mal.id DESC LIMIT 1
      ) audit ON os.twilio_sid IS NOT NULL
      LEFT JOIN message_drafts response_draft ON response_draft.id = ${draftId}
      WHERE (
          (
            os.same_endpoint
            AND os.delivery_status IN ('queued', 'sent', 'delivered')
            AND (
              os.message_type = ANY(CAST(:humanReplyTypes AS text[]))
              OR (
                os.message_type = ANY(CAST(:staffActionConfirmationTypes AS text[]))
                AND (os.is_staff_confirmation OR COALESCE(audit.metadata->>'staff_action_confirmation', '') = 'true')
                AND os.response_created_at <= os.inbound_created_at + INTERVAL '72 hours'
              )
            )
          )
          OR (
            NOT os.same_endpoint
            AND os.outbound_endpoint <> ''
            AND os.message_type = ANY(CAST(:crossLineHumanReplyTypes AS text[]))
            AND os.delivery_status = 'delivered'
            AND (
              os.outbound_customer_id = os.inbound_customer_id
              OR (os.inbound_customer_id IS NULL AND NOT EXISTS (SELECT 1 FROM cross_line_shared_peers sp WHERE sp.peer = os.peer))
            )
          )
        )
        AND os.response_created_at > os.inbound_created_at
        AND (CASE WHEN os.message_type = ANY(CAST(:draftReplyTypes AS text[]))
          THEN (CASE WHEN NOT os.inbound_is_canonical THEN response_draft.sms_log_id
                WHEN os.inbound_twilio_sid IS NULL AND response_draft.sms_log_id = os.inbound_legacy_id THEN os.inbound_id
                ELSE ${draftReplyToMessageId} END) = os.inbound_id
          ELSE true END)
        AND response_draft.intent IS DISTINCT FROM 'click_followup'
    )`;
}

function buildResolutionCtesSql({ draftId, draftReplyToMessageId, callPeer, callEndedAt }) {
  return `all_outbound AS (
      SELECT is_canonical, id, customer_id, created_at, twilio_sid, peer, endpoint,
             message_type, delivery_status, metadata_draft_id, is_staff_confirmation, response_created_at
      FROM canonical_outbound_linked
      WHERE NOT is_excluded
      UNION ALL
      SELECT false AS is_canonical, sl.id, sl.customer_id, sl.created_at, sl.twilio_sid,
             ${phoneIdentitySql('sl.to_phone')} AS peer,
             ${phoneIdentitySql('sl.from_phone')} AS endpoint,
             sl.message_type, sl.delivery_status, sl.metadata_draft_id, sl.is_staff_confirmation,
             sl.created_at AS response_created_at
      FROM legacy_only_outbound_candidates sl
    ), outbound_events AS MATERIALIZED (
      SELECT s.is_canonical AS outbound_is_canonical, s.id, s.customer_id AS outbound_customer_id,
             s.endpoint AS outbound_endpoint, (s.endpoint = li.endpoint) AS same_endpoint,
             li.peer,
             s.message_type, s.delivery_status,
             s.response_created_at, s.twilio_sid, s.metadata_draft_id, s.is_staff_confirmation,
             li.id AS inbound_id, li.is_canonical AS inbound_is_canonical,
             li.customer_id AS inbound_customer_id,
             li.legacy_id AS inbound_legacy_id, li.twilio_sid AS inbound_twilio_sid,
             li.created_at AS inbound_created_at
      FROM latest_inbound li
      JOIN all_outbound s ON s.peer = li.peer
        AND s.created_at > li.created_at - ${REPLY_LOOKBACK}
    ), prior_context AS MATERIALIZED (
      SELECT DISTINCT ON (prev.inbound_id)
             prev.inbound_id AS id, prev.id AS outbound_id, prev.outbound_is_canonical
      FROM outbound_events prev
      WHERE prev.same_endpoint
        AND prev.delivery_status IN ('queued', 'sent', 'delivered')
        AND prev.message_type <> 'internal_alert'
        AND prev.response_created_at < prev.inbound_created_at
        AND prev.response_created_at > prev.inbound_created_at - INTERVAL '24 hours'
      ORDER BY prev.inbound_id, prev.response_created_at DESC, prev.id DESC
    ), ${buildAnsweredInboundCteSql(draftId, draftReplyToMessageId)}, spoken_inbound AS MATERIALIZED (
      -- Owner ruling 2026-10-03: a text is answered once a person at Waves
      -- has SPOKEN with that number (call must END after the text arrived).
      SELECT DISTINCT li.id AS inbound_id
      FROM latest_inbound li
      JOIN (
        SELECT ${callPeer} AS peer, ${callEndedAt} AS ended_at
        FROM call_log spoken
        CROSS JOIN outbound_bounds ob
        WHERE ob.min_at IS NOT NULL AND spoken.created_at > ob.min_at
          AND spoken.status = 'completed'
          AND COALESCE(spoken.source, '') <> '${VOICE_RELAY_SANDBOX_SOURCE}'
          AND ((spoken.direction = 'inbound' AND spoken.answered_by = 'human')
            OR (spoken.direction = 'outbound' AND ${personCallBackSql('spoken')}))
      ) call ON call.peer = li.peer AND call.ended_at > li.created_at
    ), staff_action_inbound AS MATERIALIZED (
      ${staffActionInboundSql('latest_inbound')}
    )`;
}

function buildStopCtesSql({ bounds, stopNullSidMatch, stopPeer, legacyStopPeer, receiptStopPeer }) {
  const candidateCols = `m.id, m.conversation_id, m.direction, m.created_at, m.twilio_sid, m.message_type,
             m.metadata->>'sms_contact_phone' AS meta_contact_phone,
             m.metadata->>'sms_our_endpoint_id' AS meta_our_endpoint_id`;
  return `stop_candidate_sids AS MATERIALIZED (
      SELECT message_sid AS sid FROM inbound_sms_optout_receipts WHERE message_sid IS NOT NULL
      UNION
      SELECT twilio_sid AS sid FROM sms_log
      WHERE direction = 'inbound' AND message_type = 'opt_out' AND twilio_sid IS NOT NULL
    ), stop_canonical_candidates AS MATERIALIZED (
      SELECT ${candidateCols} FROM messages m
      WHERE m.channel = 'sms' AND m.direction = 'inbound' AND m.message_type = 'opt_out' ${bounds.stopSinceBound('m.created_at')}
      UNION
      SELECT ${candidateCols} FROM messages m JOIN stop_candidate_sids scs ON scs.sid = m.twilio_sid
      WHERE m.channel = 'sms' AND m.direction = 'inbound' ${bounds.stopSinceBound('m.created_at')}
      UNION
      SELECT ${candidateCols} FROM messages m
      WHERE m.channel = 'sms' AND m.direction = 'inbound' AND m.twilio_sid IS NULL ${bounds.stopSinceBound('m.created_at')}
        AND EXISTS (SELECT 1 FROM sms_log sl WHERE sl.direction = 'inbound' AND sl.message_type = 'opt_out' AND sl.twilio_sid IS NULL AND sl.created_at = m.created_at)
    ), stop_legacy_by_sid AS MATERIALIZED (
      SELECT DISTINCT ON (sl.twilio_sid) sl.twilio_sid, sl.from_phone, sl.message_type
      FROM sms_log sl
      WHERE sl.direction = 'inbound' AND sl.twilio_sid IS NOT NULL
        AND sl.twilio_sid IN (SELECT twilio_sid FROM stop_canonical_candidates WHERE twilio_sid IS NOT NULL)
      ORDER BY sl.twilio_sid, sl.created_at DESC, sl.id DESC
    ), stop_legacy_null_sid AS MATERIALIZED (
      SELECT matched.canonical_id, matched.from_phone, matched.message_type
      FROM (
        SELECT stop_message.id AS canonical_id, sl.from_phone, sl.message_type,
               count(*) OVER (PARTITION BY stop_message.id) AS match_count
        FROM stop_canonical_candidates stop_message
        JOIN messages stop_body ON stop_body.id = stop_message.id
        JOIN conversations stop_conversation ON stop_conversation.id = stop_message.conversation_id
        JOIN sms_log sl ON ${stopNullSidMatch}
        WHERE stop_message.twilio_sid IS NULL
      ) matched
      WHERE matched.match_count = 1
    ), all_stop_events AS (
      SELECT ${stopPeer} AS peer,
             CASE WHEN stop_receipt.message_sid IS NOT NULL THEN LEAST(stop_message.created_at, stop_receipt.applied_at) ELSE stop_message.created_at END AS created_at
      FROM stop_canonical_candidates stop_message
      JOIN conversations stop_conversation ON stop_conversation.id = stop_message.conversation_id
      LEFT JOIN customers stop_customer ON stop_customer.id = stop_conversation.customer_id
      LEFT JOIN stop_legacy_by_sid stop_legacy_sid ON stop_legacy_sid.twilio_sid = stop_message.twilio_sid
      LEFT JOIN stop_legacy_null_sid stop_legacy_null ON stop_legacy_null.canonical_id = stop_message.id
      LEFT JOIN inbound_sms_optout_receipts stop_receipt ON stop_receipt.message_sid = stop_message.twilio_sid
      WHERE (stop_receipt.message_sid IS NOT NULL OR COALESCE(stop_legacy_sid.message_type, stop_legacy_null.message_type, stop_message.message_type, '') = 'opt_out')
        AND NOT (COALESCE(stop_conversation.our_endpoint_id, '') = ANY(CAST(:excludePhones AS text[]))
          OR COALESCE(stop_conversation.contact_phone, '') = ANY(CAST(:excludePhones AS text[]))
          OR COALESCE(stop_customer.phone, '') = ANY(CAST(:excludePhones AS text[])))
      UNION ALL
      SELECT ${legacyStopPeer},
             CASE WHEN stop_receipt.message_sid IS NOT NULL THEN LEAST(stop_log.created_at, stop_receipt.applied_at) ELSE stop_log.created_at END
      FROM sms_log stop_log
      LEFT JOIN customers stop_log_customer ON stop_log_customer.id = stop_log.customer_id
      LEFT JOIN inbound_sms_optout_receipts stop_receipt ON stop_receipt.message_sid = stop_log.twilio_sid
      WHERE stop_log.direction = 'inbound'
        AND (stop_log.message_type = 'opt_out'
          OR stop_log.twilio_sid IN (SELECT message_sid FROM inbound_sms_optout_receipts WHERE message_sid IS NOT NULL))
        AND NOT EXISTS (SELECT 1 FROM messages stop_twin WHERE stop_twin.channel = 'sms' AND stop_twin.direction = 'inbound' AND stop_twin.twilio_sid = stop_log.twilio_sid)
        AND NOT (COALESCE(stop_log.to_phone, '') = ANY(CAST(:excludePhones AS text[]))
          OR COALESCE(stop_log.from_phone, '') = ANY(CAST(:excludePhones AS text[]))
          OR COALESCE(stop_log_customer.phone, '') = ANY(CAST(:excludePhones AS text[])))
      UNION ALL
      SELECT ${receiptStopPeer}, receipt_stop.applied_at
      FROM inbound_sms_optout_receipts receipt_stop
      WHERE NOT (COALESCE(receipt_stop.phone, '') = ANY(CAST(:excludePhones AS text[])))
        AND NOT EXISTS (SELECT 1 FROM messages receipt_message WHERE receipt_message.channel = 'sms' AND receipt_message.direction = 'inbound' AND receipt_message.twilio_sid = receipt_stop.message_sid)
        AND NOT EXISTS (SELECT 1 FROM sms_log receipt_log WHERE receipt_log.direction = 'inbound' AND receipt_log.twilio_sid = receipt_stop.message_sid)
    ), latest_stop AS MATERIALIZED (
      SELECT peer, MAX(created_at) AS stopped_at FROM all_stop_events
      WHERE peer <> '' AND peer IN (SELECT peer FROM latest_inbound)
      GROUP BY peer
    )`;
}

// Shared source for the Messages needs-response badge, filtered inbox, and
// unanswered-text watcher. The watcher opts into legacy-only rows so a failed
// canonical write cannot erase historical work; badge IDs remain canonical.
function buildPendingSmsQuery({
  customerId, includeLegacyOnly, includeInboxState, includeCustomer, cutoff, since, includeExpired, everyTextOf,
}) {
  const inboundContactPhone = "COALESCE(NULLIF(legacy_sid.from_phone, ''), NULLIF(legacy_null.from_phone, ''), s.contact_phone)";
  const inboundEndpoint = "COALESCE(NULLIF(legacy_sid.to_phone, ''), NULLIF(legacy_null.to_phone, ''), s.our_endpoint_id)";
  const outboundContactPhone = "COALESCE(NULLIF(legacy_sid.to_phone, ''), NULLIF(legacy_null.to_phone, ''), s.contact_phone)";
  const outboundEndpoint = "COALESCE(NULLIF(legacy_sid.from_phone, ''), NULLIF(legacy_null.from_phone, ''), s.our_endpoint_id)";

  const inbox = inboxStateSql(includeInboxState, inboundContactPhone, inboundEndpoint);
  const legacyInbox = inboxStateSql(includeInboxState, 'sl.from_phone', 'sl.to_phone');
  const blockedPeer = phoneIdentitySql('b.number');
  const callPeer = phoneIdentitySql("(CASE WHEN spoken.direction = 'outbound' THEN spoken.to_phone ELSE spoken.from_phone END)");
  const callEndedAt = callEndedAtSql('spoken');
  const customerPeer = phoneIdentitySql('candidate_customer.phone');
  // An uncertain historical STOP must never migrate to a customer's changed
  // primary phone. Legacy/receipt events still suppress their original peer.
  const stopPeer = phoneIdentitySql("COALESCE(NULLIF(stop_receipt.phone, ''), NULLIF(stop_legacy_sid.from_phone, ''), NULLIF(stop_legacy_null.from_phone, ''), NULLIF(stop_message.meta_contact_phone, ''), NULLIF(stop_conversation.contact_phone, ''), '')");
  const legacyStopPeer = phoneIdentitySql('stop_log.from_phone');
  const receiptStopPeer = phoneIdentitySql('receipt_stop.phone');
  const draftId = draftIdSql("COALESCE(audit.metadata->>'draft_id', os.metadata_draft_id)");
  const draftReplyToMessageId = draftReplyToMessageIdSql('response_draft.sms_log_id');
  const canonicalFallback = canonicalSmsFallbackAddressSql({ messageAlias: 'm', conversationAlias: 'c', customerAlias: 'cu' });
  const sharedNullSid = {
    messageAlias: 's', bodySql: 'm_null.body', customerIdSql: 's.customer_id',
    threadContactPhoneSql: 's.thread_contact_phone', threadEndpointSql: 's.thread_our_endpoint_id',
    metaEndpointSql: 's.meta_our_endpoint_id',
  };
  const inboundNullSidMatch = canonicalSmsNullSidMatchSql(sharedNullSid);
  const outboundNullSidMatch = canonicalSmsNullSidMatchSql(sharedNullSid);
  const stopNullSidMatch = canonicalSmsNullSidMatchSql({
    messageAlias: 'stop_message', conversationAlias: 'stop_conversation',
    bodySql: 'stop_body.body', metaEndpointSql: 'stop_message.meta_our_endpoint_id',
  });
  const bounds = buildWindowPredicates({ since, cutoff, includeExpired, customerId });
  const customerSql = buildCustomerLookupSql(includeCustomer, customerPeer);
  const legacyOnlyFilter = includeLegacyOnly ? '' : '\n      AND li.is_canonical';

  return `
    WITH ${buildInboundCtesSql({ bounds, inbox, legacyInbox, blockedPeer, canonicalFallback, inboundContactPhone, inboundEndpoint, inboundNullSidMatch, everyTextOf })},
    ${buildOutboundRawCtesSql({ bounds, canonicalFallback, outboundContactPhone, outboundEndpoint, outboundNullSidMatch })},
    ${buildResolutionCtesSql({ draftId, draftReplyToMessageId, callPeer, callEndedAt })},
    ${buildStopCtesSql({ bounds, stopNullSidMatch, stopPeer, legacyStopPeer, receiptStopPeer })}${customerSql.cte}
    SELECT li.id,
           CASE WHEN li.is_canonical THEN 'canonical'::text ELSE 'legacy'::text END AS source,
           li.legacy_id, li.peer, li.endpoint,
           CASE WHEN li.is_canonical THEN im.body ELSE surv_sl.message_body END AS message_body,
           li.created_at,
           (CASE WHEN li.is_canonical
             THEN COALESCE(im.metadata, '{}'::jsonb) || COALESCE(surv_sl.metadata, '{}'::jsonb)
             ELSE COALESCE(surv_sl.metadata, '{}'::jsonb) END)
             || COALESCE(inbound_audit.metadata, '{}'::jsonb) AS metadata,
           CASE WHEN li.is_canonical THEN COALESCE(im.media, '[]'::jsonb) ELSE '[]'::jsonb END AS media,
           COALESCE(prior_m.body, prior_sl.message_body) AS prior_outbound_body,
           ${customerSql.select}${inbox.fields}
    FROM latest_inbound li
    LEFT JOIN messages im ON li.is_canonical AND im.id = li.id
    LEFT JOIN sms_log surv_sl ON surv_sl.id = li.legacy_id
    ${inbox.joins}
    LEFT JOIN prior_context ON prior_context.id = li.id
    LEFT JOIN messages prior_m ON prior_context.outbound_is_canonical AND prior_m.id = prior_context.outbound_id
    LEFT JOIN sms_log prior_sl ON NOT prior_context.outbound_is_canonical AND prior_sl.id = prior_context.outbound_id
    LEFT JOIN answered_inbound answered ON answered.inbound_id = li.id
    LEFT JOIN latest_stop stop ON stop.peer = li.peer
    LEFT JOIN spoken_inbound spoken ON spoken.inbound_id = li.id
    LEFT JOIN staff_action_inbound staff_action ON staff_action.inbound_id = li.id${customerSql.join}
    LEFT JOIN LATERAL (
      SELECT mal.metadata FROM messaging_audit_log mal
      WHERE mal.provider_message_id = li.twilio_sid AND mal.channel = 'sms'
      ORDER BY mal.created_at DESC, mal.id DESC LIMIT 1
    ) inbound_audit ON li.twilio_sid IS NOT NULL
    WHERE answered.inbound_id IS NULL
      AND spoken.inbound_id IS NULL
      AND staff_action.inbound_id IS NULL
      AND (stop.stopped_at IS NULL OR stop.stopped_at <= li.created_at)${legacyOnlyFilter}
  `;
}

function normalizePendingOptions({
  excludePhones = [],
  customerId = null,
  includeLegacyOnly = false,
  includeInboxState,
  includeCustomer = true,
  cutoff = null,
  since = null,
  includeExpired = true,
  limit = null,
  everyTextOf = null, // these peers' every unanswered text, not only the newest on each line
  dbh = db,
} = {}) {
  return {
    excludePhones, customerId, includeLegacyOnly, includeInboxState, includeCustomer, cutoff, since, includeExpired, limit, everyTextOf, dbh,
  };
}

async function loadPendingSmsConversations(options = {}) {
  const opts = normalizePendingOptions(options);
  const sql = buildPendingSmsQuery(opts);
  const { rows = [] } = await (opts.dbh || db).raw(sql, {
    customerId: opts.customerId || null,
    excludePhones: opts.excludePhones,
    cutoff: opts.cutoff || null,
    since: opts.since || null,
    ...(opts.everyTextOf ? { everyTextOf: opts.everyTextOf } : {}),
    includeExpired: Boolean(opts.includeExpired),
    ignoredInboundTypes: NON_ACTIONABLE_INBOUND_TYPES,
    humanReplyTypes: HUMAN_REPLY_TYPES,
    crossLineHumanReplyTypes: CROSS_LINE_HUMAN_REPLY_TYPES,
    draftReplyTypes: DRAFT_REPLY_TYPES,
    staffActionConfirmationTypes: STAFF_ACTION_CONFIRMATION_SMS_TYPES,
  });

  const actionable = rows.filter((row) => inboundNeedsResponse({
    direction: 'inbound', body: row.message_body,
    priorOutboundBody: row.prior_outbound_body,
    media: row.media, metadata: row.metadata,
  })).sort((left, right) => new Date(right.created_at) - new Date(left.created_at));
  const totalCount = actionable.length;
  const capped = Number.isInteger(opts.limit) && opts.limit >= 0 ? actionable.slice(0, opts.limit) : actionable;
  return capped.map((row) => ({ ...row, total_count: String(totalCount) }));
}

// When each waiting line began to wait: its oldest text nobody has answered, by the same rules as the list itself.
// `pending` = the open rows. Returns { [message id]: { waitingSince } }.
async function waitsFor(pending, options) {
  if (!pending.length) return {};
  const line = (row) => `${row.peer}|${row.endpoint}`;
  const texts = await loadPendingSmsConversations({
    ...options, everyTextOf: [...new Set(pending.map((row) => row.peer))], includeInboxState: true, includeCustomer: false,
  });
  const since = new Map();
  for (const text of openInboxRows(texts, { maxReadAgeDays: OFFICE_NEEDS_REPLY_READ_MAX_DAYS })) since.set(line(text), text.created_at); // newest first
  return Object.fromEntries(pending.map((row) => [row.id, { waitingSince: since.get(line(row)) || row.created_at }]));
}

// The Messages badge counts a needs-a-reply text only while nobody has read it
// (owner 2026-11-19, "Mark Texts Read" option A): opening the thread or Mark
// read takes it off the badge. The Unanswered filter and the unworked-comms
// readers call loadPendingSmsConversations directly and keep every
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

function countOfficeReplies(pending, options = {}) {
  const maxReadAgeDays = options.maxReadAgeDays !== undefined
    ? options.maxReadAgeDays
    : (options.since ? OFFICE_NEEDS_REPLY_READ_MAX_DAYS : null);
  const open = openInboxRows(pending, { now: options.now, maxReadAgeDays });
  return {
    needsReplyConversations: countPeers(open),
    unreadNeedsReplyConversations: countPeers(open.filter((row) => !row.is_read)),
  };
}

async function countPendingSmsConversations(options = {}) {
  const {
    excludePhones = [], customerId = null, includePending = false, since = null, unreadOnly = false, role = null,
  } = options;
  const office = unreadOnly && role === 'admin' && !customerId;
  const pending = await loadPendingSmsConversations({
    excludePhones, customerId, since, includeInboxState: office, includeCustomer: false,
  });
  let actionable = pending;
  if (unreadOnly) actionable = office ? pending.filter((row) => !row.is_read) : await withoutReadRows(pending);
  const result = {
    conversations: countPeers(actionable),
    messages: actionable.length,
    ...(office ? countOfficeReplies(pending, options) : {}),
  };
  if (includePending) {
    result.pendingMessageIds = actionable
      .filter((row) => row.source === 'canonical')
      .map((row) => row.id);
  }
  return result;
}

module.exports = {
  isAfterDone,
  openInboxRows,
  waitsFor,
  loadPendingSmsConversations,
  countPendingSmsConversations,
  callEndedAtSql,
  callStartedAtSql,
  NEEDS_REPLY_SINCE,
  OFFICE_NEEDS_REPLY_READ_MAX_DAYS,
};
