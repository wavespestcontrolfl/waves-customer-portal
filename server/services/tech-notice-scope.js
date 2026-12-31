'use strict';
const { hiddenVisitCardSql } = require('./tech-visit-notifications');
const FEED_LIMIT = 20;
const UUID_PATTERN = '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';

// Route notices expire at the end of the visit's ET day. Watering notes
// follow the actual completion day. Keep disputes and standing notes.
const DAY_SCOPED_NOTICE_TYPES_SQL = "'customer_visit_photos', 'tech_open_visit_nudge', 'tech_clock_out_reminder', 'tech_clock_notice', 'schedule_block_reminder', 'truck_left_stop', 'onsite_assessment_visit1'";
const ISO_TS_PATTERN = '^[0-9]{4}-[0-9]{2}-[0-9]{2}[T ][0-9]{2}:[0-9]{2}:[0-9]{2}(\\.[0-9]{1,6})?(Z|[+-][0-9]{2}(:?[0-9]{2})?)$';

function pastDayRouteNoticeSql(alias, today) {
  // For grouped photos, visit_id refers to the group, not the individual visit.
  const visitId = `CASE`
    + ` WHEN ${alias}.payload->>'scheduled_service_id' ~* '${UUID_PATTERN}' THEN (${alias}.payload->>'scheduled_service_id')::uuid`
    + ` WHEN ${alias}.payload->>'visit_id' ~* '${UUID_PATTERN}' THEN (${alias}.payload->>'visit_id')::uuid`
    + ' END';
  const createdDayEt = `to_char(${alias}.created_at AT TIME ZONE 'America/New_York', 'YYYY-MM-DD')`;
  const fallbackDay = `CASE`
    + ` WHEN ${alias}.payload->>'scheduled_date' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}' THEN LEFT(${alias}.payload->>'scheduled_date', 10)`
    + ` WHEN ${alias}.payload->>'date' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}' THEN LEFT(${alias}.payload->>'date', 10)`
    + ` ELSE ${createdDayEt}`
    + ' END';
  // A tracking promise takes precedence over a later schedule edit.
  const trackingPastDay = `CASE`
    + ` WHEN ${alias}.payload->'promised_window'->>'start_at' ~ ?`
    + ` THEN to_char((${alias}.payload->'promised_window'->>'start_at')::timestamptz AT TIME ZONE 'America/New_York', 'YYYY-MM-DD') < ?`
    + ` WHEN EXISTS (SELECT 1 FROM scheduled_services hv_t WHERE hv_t.id = ${visitId})`
    + ` THEN EXISTS (SELECT 1 FROM scheduled_services hv_t WHERE hv_t.id = ${visitId}`
    + ` AND hv_t.scheduled_date < ?::date AND NOT (hv_t.customer_pick_by IS NOT NULL AND hv_t.window_start IS NULL))`
    + ` ELSE ${createdDayEt} < ?`
    + ' END';
  return {
    sql: `((${alias}.type = 'follow_through_tracking' AND (${trackingPastDay}))`
      + ` OR (${alias}.type IN ('lawn_watering_tech_note') AND ${createdDayEt} < ?)`
      + ` OR (${alias}.type IN (${DAY_SCOPED_NOTICE_TYPES_SQL}) AND (`
      + ` EXISTS (SELECT 1 FROM scheduled_services hv WHERE hv.id = ${visitId}`
      + ` AND hv.scheduled_date < ?::date AND NOT (hv.customer_pick_by IS NOT NULL AND hv.window_start IS NULL))`
      + ` OR (NOT EXISTS (SELECT 1 FROM scheduled_services hv_any WHERE hv_any.id = ${visitId}) AND (${fallbackDay}) < ?)`
      + ')))',
    bindings: [ISO_TS_PATTERN, today, today, today, today, today, today],
  };
}

// A visit's arrival, to the microsecond. A moved visit keeps its row and gets a new one.
const arrivalSql = (alias) => `to_char(${alias}.arrived_at AT TIME ZONE 'UTC', 'YYYYMMDDHH24MISSUS')`;
// "Finish Dana P.?" goes by itself once the visit is closed, moved, arrived at again or someone else's.
const LEFT_STOP_CLOSED_SQL = "(tech_notifications.type = 'truck_left_stop' AND NOT EXISTS (SELECT 1 FROM scheduled_services ls"
  + ` WHERE ls.id = CASE WHEN tech_notifications.payload->>'visit_id' ~* '${UUID_PATTERN}' THEN (tech_notifications.payload->>'visit_id')::uuid END`
  + " AND ls.technician_id = tech_notifications.technician_id AND ls.status = 'on_site'"
  + ` AND ${arrivalSql('ls')} = tech_notifications.payload->>'arrival'))`;

// Not asked yet: the truck left less than 5 minutes ago (truck-left-stop.js).
const LEFT_STOP_WAITING_SQL = "(tech_notifications.type = 'truck_left_stop' AND COALESCE(tech_notifications.payload->>'waiting', '') = 'true')";

// A text on the technician's own line goes by itself once a person answered that number after it, from the technician's
// line or the office: a text on its way, a call that reached them, or their call a person took (owner 2026-12-24).
// People can share a phone, so a reply to another customer on the number is not an answer.
const { operatorReplySql, withoutProactiveDraftSql, personCallBackSql } = require('./staff-contact');
const { HOLD_VOICEMAIL_AT_SQL } = require('./admin-alert-contact-witnesses');
const { callEndedAtSql } = require('./sms-pending-conversations');
const { phoneIdentitySql } = require('./sms-response-policy');
const sameSender = (alias, column) => `${phoneIdentitySql(`${alias}.${column}`)} = ${phoneIdentitySql("(tech_notifications.payload->>'from')")}`
  + ` AND (${alias}.customer_id IS NULL OR tech_notifications.payload->>'customer_id' IS NULL OR ${alias}.customer_id::text = tech_notifications.payload->>'customer_id')`;
// Put back with Undo (`kept_at`): only an answer after that counts.
const ASKED_AT_SQL = "GREATEST(tech_notifications.created_at, (tech_notifications.payload->>'kept_at')::timestamptz)";
const callAfterText = (endedAt) => `cl.status = 'completed' AND cl.created_at > tech_notifications.created_at - interval '1 day' AND ${endedAt} > ${ASKED_AT_SQL}`;
// A held call sent to voicemail had a person on it only up to then, not until the recording ended.
const personLeftAt = `COALESCE(${HOLD_VOICEMAIL_AT_SQL}, ${callEndedAtSql('cl')})`;
const TEXT_ANSWERED_SQL = "(tech_notifications.type = 'tech_line_sms' AND ("
  + "EXISTS (SELECT 1 FROM sms_log os WHERE os.direction = 'outbound' AND os.status IN ('sent', 'delivered')"
  + ` AND os.created_at > ${ASKED_AT_SQL} AND ${operatorReplySql('os')} AND ${withoutProactiveDraftSql('os')} AND ${sameSender('os', 'to_phone')})`
  + ` OR EXISTS (SELECT 1 FROM call_log cl WHERE cl.direction = 'outbound' AND ${callAfterText(callEndedAtSql('cl'))} AND ${personCallBackSql('cl')} AND ${sameSender('cl', 'to_phone')})`
  + ` OR EXISTS (SELECT 1 FROM call_log cl WHERE cl.direction = 'inbound' AND cl.answered_by = 'human' AND ${callAfterText(personLeftAt)} AND ${sameSender('cl', 'from_phone')})))`;

// Apply exactly the same live rules to Today and to the space available
// for a milestone. A disabled detector no longer clears old tracking cards.
function scopeRouteNotices(q, conn, today, unreadOnly = true) {
  q = q.whereRaw("type NOT LIKE 'geofence\\_%'");
  for (const type of ['storm_watch_alert', 'weather_safety_advisory']) {
    q = q.where(function fresh() { this.whereNot({ type }).orWhereRaw("created_at >= now() - interval '6 hours'"); });
  }
  // Four days covers a weekend off (tech-win-alerts.js recent).
  q = q.whereRaw("(type NOT IN ('scoreboard_win', 'tech_win') OR created_at >= now() - interval '96 hours')");
  const photos = require('./visit-prep-tech-alert');
  if (!require('../config/feature-gates').gateEnvValue('GATE_NOSHOW_DETECTOR')) {
    q = q.whereNot({ type: 'follow_through_tracking' });
  }
  q = photos.isEnabled() ? photos.scopePhotoCardsToLiveVisits(q, conn) : q.whereNot({ type: 'customer_visit_photos' });
  const hidden = hiddenVisitCardSql('tech_notifications', today);
  const past = pastDayRouteNoticeSql('tech_notifications', today);
  q = q.whereRaw('NOT ' + hidden.sql, hidden.bindings).whereRaw('NOT ' + past.sql, past.bindings);
  q = q.whereRaw('NOT ' + LEFT_STOP_CLOSED_SQL).whereRaw(`NOT ${LEFT_STOP_WAITING_SQL}`).whereRaw(`NOT ${TEXT_ANSWERED_SQL}`);
  return unreadOnly ? q.where({ read: false }) : q;
}
module.exports = { TEXT_ANSWERED_SQL, LEFT_STOP_CLOSED_SQL, LEFT_STOP_WAITING_SQL, scopeRouteNotices, arrivalSql, UUID_PATTERN, FEED_LIMIT };
