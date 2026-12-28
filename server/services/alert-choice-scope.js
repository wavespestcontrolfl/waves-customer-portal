/**
 * One person's Off and List choices, applied to the shared bell rows as they are read (alert-choices.js).
 * Apart from that file so notification-service.js can use it without loading the trigger registry.
 */
const { CLAIMED, OFFICE_KEYS } = require('./alert-settings-catalog');

const quoted = (values) => values.map((v) => `'${v}'`).join(', ');
// The switch a bell row follows: its own alert's (`choiceKey` when its writer named one, notifyAdmin's bannerKind), the
// alert that claims its category, or its category's group.
// Every value is a literal from the catalog.
const OWN_KEY_SQL = "COALESCE(notifications.metadata->>'choiceKey', notifications.metadata->>'triggerKey')";
const SWITCH_KEY_SQL = `CASE
  WHEN ${OWN_KEY_SQL} IN (${quoted(OFFICE_KEYS)}) THEN ${OWN_KEY_SQL}
  ${[...CLAIMED].map(([category, key]) => `WHEN notifications.category = '${category}' THEN '${key}'`).join('\n  ')}
  ELSE 'category:' || notifications.category END`;
// This person's pick, or what the alert does for someone who picked nothing. `usual` is on a row only when somebody
// turned a quiet alert up: it was written for them, and stays quiet for the rest.
// An alert switched down on the old page has no level: its flags say so, read the way alert-choices.js levelOf does.
const PICK_SQL = `COALESCE(choice.level, CASE WHEN choice.push_enabled = false AND choice.trigger_key NOT LIKE 'category:%'
  AND notifications.metadata->>'usual' IS DISTINCT FROM 'off' THEN CASE WHEN choice.bell_enabled = false THEN 'off' ELSE 'list' END END)`;
const LEVEL_SQL = `COALESCE((SELECT ${PICK_SQL} FROM notification_preferences choice WHERE choice.admin_user_id = ?
  AND choice.trigger_key = ${SWITCH_KEY_SQL}), notifications.metadata->>'usual', '')`;

/** Leaves out what is off for this person; for a count, what waits on their list too. No person = no change. */
function hideTurnedDown(query, adminUserId, { counting = false } = {}) {
  if (!adminUserId) return query;
  return query.whereRaw(`${LEVEL_SQL} <> ALL(?::text[])`, [adminUserId, counting ? ['off', 'list'] : ['off']]);
}

/** A column: true when somebody turned this row's alert off, so another alert must not be replaced by it. */
const hiddenFromSomeoneColumn = (conn) => conn.raw(`(COALESCE(notifications.metadata->>'usual', '') = 'off' OR EXISTS (SELECT 1 FROM notification_preferences choice
  WHERE choice.trigger_key = ${SWITCH_KEY_SQL} AND ${PICK_SQL} = 'off')) AS hidden_from_someone`);

/** A column for the bell list: true when the alert is on this person's list. */
const listedColumn = (conn, adminUserId) => conn.raw(`${LEVEL_SQL} = 'list' AS listed`, [adminUserId]);

/** A row the bell policy let through only because somebody opened its group: marked quiet for everyone else. */
function forWhoOpenedTheGroup(alert, metadata) {
  // Loaded here: the policy reads the database, and this file is loaded by the readers.
  const { usuallyAllowed } = require('./notification-bell-policy');
  return alert.triggerKey || usuallyAllowed(alert) ? metadata : { ...metadata, usual: 'off' };
}

/**
 * An alert type that is quiet by itself (`listed`, or `policySilenced`) and who turned it up. `picked`: somebody picked
 * Ring or List. `stamp`: what the bell row carries, so it stays quiet for the rest.
 */
function turnedUp({ listed, policySilenced, levels }) {
  const choosersOnly = listed || policySilenced;
  const picked = levels.includes('ring') || levels.includes('list');
  if (!choosersOnly || !picked) return { choosersOnly, picked, stamp: {} };
  return { choosersOnly, picked, stamp: { usual: listed ? 'list' : 'off', ...(levels.includes('ring') && { level: 'ring' }) } };
}

/** turnedUp's stamp for a writer that raises a listed alert itself, without triggerNotification. */
async function listedStamp(triggerKey) {
  const rings = await require('../models/db')('notification_preferences as p').join('technicians as t', 't.id', 'p.admin_user_id')
    .where({ 'p.trigger_key': triggerKey, 'p.level': 'ring', 't.role': 'admin', 't.active': true }).first('p.admin_user_id').catch(() => null);
  return turnedUp({ listed: true, policySilenced: false, levels: rings ? ['ring'] : [] }).stamp;
}

// The day after the card was written, Eastern: a change later than that is "after tomorrow" (tech-visit-notifications.js).
const dayAfterSql = (card) => `to_char((${card}.created_at AT TIME ZONE 'America/New_York') + interval '1 day', 'YYYY-MM-DD')`;
// The switch a technician's own card follows (the same kinds its push names, alert-sounds.js TECH_ALERT_SOUNDS).
const cardKeySql = (card) => `CASE
  WHEN ${card}.type IN ('visit_assigned', 'visit_unassigned', 'visit_rescheduled', 'visit_cancelled') THEN CASE
    WHEN ${card}.payload->>'date' > ${dayAfterSql(card)} AND COALESCE(${card}.payload->>'previous_date', '9999') > ${dayAfterSql(card)}
      AND ${card}.payload->>'prior_day_unknown' IS NULL THEN 'tech_visit_later' ELSE 'tech_' || ${card}.type END
  WHEN ${card}.type = 'follow_through_tracking' THEN 'tech_leave_now'
  WHEN ${card}.type = 'storm_watch_alert' THEN 'tech_storm'
  WHEN ${card}.type = 'weather_safety_advisory' THEN 'tech_weather'
  WHEN ${card}.type = 'schedule_block_reminder' THEN 'tech_block'
  WHEN ${card}.type = 'tech_line_sms' THEN CASE WHEN ${card}.payload->>'headline' = 'Text from your customer' THEN 'tech_customer_text' ELSE 'tech_line_text' END
  WHEN ${card}.type = 'customer_visit_photos' THEN 'tech_photos'
  WHEN ${card}.type = 'onsite_assessment_visit1' THEN 'tech_treat_today'
  WHEN ${card}.type = 'lawn_watering_tech_note' THEN 'tech_watering'
  WHEN ${card}.type = 'truck_left_stop' THEN 'tech_last_stop'
  WHEN ${card}.dedupe_key LIKE 'tech\\_auto\\_clock\\_out\\_reopen:%' THEN 'tech_stop_added'
  WHEN ${card}.type = 'tech_auto_clock_out' AND ${card}.payload->>'clock_out' IS NOT NULL THEN 'tech_truck_clock' -- truck-end-apply.js; the 11 PM close says no time
  WHEN ${card}.type IN ('tech_open_visit_nudge', 'tech_clock_out_reminder', 'tech_auto_clock_out') THEN 'tech_evening'
  WHEN ${card}.type = 'tech_clock_notice' THEN CASE WHEN ${card}.payload->>'kind' = 'not_clocked_in' THEN 'tech_clock_in' ELSE 'tech_truck_clock' END
  WHEN ${card}.type IN ('tech_win', 'scoreboard_win') THEN 'tech_wins'
  WHEN ${card}.type IN ('scoreboard_thu_recap', 'scoreboard_fri_recap') THEN 'tech_recap' END`;

// A technician's own choice for one kind (alert-choices.js). A read that fails keeps what the kind does by itself.
async function turnedDown(adminUserId, techAlert) {
  const startsQuiet = require('./admin-alert-levels').TECH_LIST_KINDS.has(techAlert);
  try {
    const rows = await require('../models/db')('notification_preferences').where({ admin_user_id: adminUserId })
      .whereIn('trigger_key', ['all', techAlert].filter(Boolean)).whereNotNull('level').select('trigger_key', 'level');
    if (rows.some((row) => row.level !== 'ring')) return true; // 'all' is the one switch: its row is there only while everything is off
    return startsQuiet && !rows.length;
  } catch (err) {
    require('./logger').warn(`[push] alert choice read failed (${err.code || err.name || 'error'}); the usual level holds`);
    return startsQuiet;
  }
}

/** Leaves out the cards of alerts this technician turned off, or all of them (tech-alerts.js). `card` is the table name or alias in the query. */
function hideTurnedOffCards(query, technicianId, card = 'tech_notifications') {
  if (!require('./tech-alerts').techAlertsOn()) return query.whereRaw('false');
  return query.whereRaw(`NOT EXISTS (SELECT 1 FROM notification_preferences choice WHERE choice.admin_user_id = ?
    AND choice.level = 'off' AND choice.trigger_key = ${cardKeySql(card)})`, [technicianId]);
}

module.exports = { hiddenFromSomeoneColumn, turnedDown, listedStamp, forWhoOpenedTheGroup, turnedUp, hideTurnedDown, listedColumn, hideTurnedOffCards };
