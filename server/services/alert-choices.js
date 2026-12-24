/**
 * What each person chose for each alert (owner 2026-12-24, the notification settings page).
 *
 *   ring  sound and banner          list  waits in the bell, no dot, no count          off  not shown to this person
 *   all   a group's every alert     (no row) main, the important ones the bell policy lets through
 *
 * A choice is one person's. The bell rows are shared, so Off and List are applied when that person's bell is read
 * (hideOff, uncounted), never by dropping the row: another admin still sees it, and turning it back on brings it back.
 * One switch turns every phone and browser alert off for a person and keeps the picks (ALL_OFF); the bell still fills.
 * An alert the bell policy keeps silent is written once somebody picks Ring or List for it (notification-triggers.js).
 */
const db = require('../models/db');
const { OFFICE, TECH, GROUPS, ALERTS } = require('./alert-settings-catalog');
const { TRIGGER_REGISTRY } = require('./notification-triggers');
const { LIST_TRIGGERS, TECH_LIST_KINDS } = require('./admin-alert-levels');
const bellPolicy = require('./notification-bell-policy');
const { ALERT_SOUNDS, TECH_ALERT_SOUNDS } = require('./alert-sounds');

const FLAGS = Object.freeze({
  ring: { push_enabled: true, bell_enabled: true, sound_enabled: true },
  list: { push_enabled: false, bell_enabled: true, sound_enabled: false },
  off: { push_enabled: false, bell_enabled: false, sound_enabled: false },
});
const GROUP_FLAGS = Object.freeze({
  all: { push_enabled: true, bell_enabled: true, sound_enabled: true },
  off: { push_enabled: true, bell_enabled: false, sound_enabled: true },
});
// Its writer tells the bell policy to ring, and the phone banner goes beside it.
const RUNG_BY_WRITER = new Set([...Object.keys(require('./bell-banners').BELL_BANNER_KINDS), 'lead_call_reminder']);

// What an alert does for a person who never picked anything.
async function defaultLevel(key) {
  const trigger = TRIGGER_REGISTRY[key];
  if (!trigger) return TECH_LIST_KINDS.has(key) ? 'list' : 'ring'; // a technician's own alert
  if (LIST_TRIGGERS.has(key)) return 'list';
  if (trigger.quietByDefault) return 'off';
  if (RUNG_BY_WRITER.has(key) || !bellPolicy.isBellPolicyEnabled()) return 'ring';
  return (await bellPolicy.bellAllowed({ category: trigger.category, triggerKey: key, declared: trigger.rule })) ? 'ring' : 'off';
}

// A row saved before `level` existed counts only where it turned something down: the old page stored every switch.
async function levelOf(key, row) {
  if (row?.level) return row.level;
  const usual = await defaultLevel(key);
  if (!row || usual === 'off') return usual;
  if (row.push_enabled === false) return row.bell_enabled === false ? 'off' : 'list';
  return usual;
}

function groupLevel(group, rows) {
  const levels = group.categories.map((category) => {
    const row = rows.get(`category:${category}`);
    if (row?.level) return row.level;
    const usual = bellPolicy.DEFAULT_ON_CATEGORIES.has(category);
    if (!row || row.bell_enabled === usual) return usual ? 'all' : 'main';
    return row.bell_enabled ? 'all' : 'off';
  });
  return levels.every((level) => level === levels[0]) ? levels[0] : 'main';
}

const alertOptions = (row) => (row.ringOnly ? ['ring', 'off'] : ['ring', 'list', 'off']);
// Every category here already shows everything: "Main" would say the same thing twice.
const groupOptions = (group) => (group.categories.every((c) => bellPolicy.DEFAULT_ON_CATEGORIES.has(c)) ? ['all', 'off'] : ['all', 'main', 'off']);
const ALL_OFF = 'all'; // the row that says so; push-notifications.js turnedDown reads it
const soundName = (key) => String(ALERT_SOUNDS[key] || TECH_ALERT_SOUNDS[key] || '').replace(/^waves-|\.caf$/g, '') || null;

// Which alerts this login may set. `viewer` = { role, fullAccess }.
function mayChoose(key, { role, fullAccess }) {
  const trigger = TRIGGER_REGISTRY[key];
  if (!trigger) return ALERTS.has(key);
  if (role !== 'admin') return trigger.techVisible === true;
  return !trigger.ownerOnly || fullAccess === true;
}

async function sectionFor(section, rows, viewer) {
  const alerts = await Promise.all(section.alerts.filter((row) => mayChoose(row.key, viewer)).map(async (row) => {
    const level = await levelOf(row.key, rows.get(row.key));
    const options = alertOptions(row);
    return { id: row.key, name: row.name, sound: soundName(row.key), options, level: options.includes(level) ? level : 'off' };
  }));
  const groups = viewer.role === 'admin' ? (section.groups || []).map((g) => ({
    id: `group:${g.id}`, name: g.name, options: groupOptions(g), level: groupLevel(g, rows),
  })) : [];
  return { name: section.name, alerts, groups };
}

// One person's choices change one at a time, and a read waits for a save still being written: a page whose save timed out
// reads the settings again, and must see what that save left.
const withPrefs = (adminUserId, lock, work) => db.transaction(async (trx) => {
  await trx.raw(`SELECT ${lock}(hashtext(?))`, [`admin_push_prefs:${adminUserId}`]);
  return work(trx);
});

/** The page for one login. A technician gets the Tech lane, with the office alerts that reach technicians in one section. */
async function readAlertSettings(adminUserId, viewer) {
  const stored = await withPrefs(adminUserId, 'pg_advisory_xact_lock_shared', (trx) => trx('notification_preferences').where({ admin_user_id: adminUserId }));
  const rows = new Map(stored.map((r) => [r.trigger_key, r]));
  const build = (sections) => Promise.all(sections.map((section) => sectionFor(section, rows, viewer)));
  const tech = { name: 'Tech', sections: await build(TECH) };
  const on = !rows.has(ALL_OFF);
  if (viewer.role === 'admin') return { on, lanes: [{ name: 'Office', sections: await build(OFFICE) }, tech] };
  const shared = (await build(OFFICE)).flatMap((section) => section.alerts);
  if (shared.length) tech.sections.push({ name: 'Office', alerts: shared, groups: [] });
  return { on, lanes: [tech] };
}

async function saveRow(conn, adminUserId, key, values) {
  await conn('notification_preferences')
    .insert({ admin_user_id: adminUserId, trigger_key: key, ...values })
    .onConflict(['admin_user_id', 'trigger_key']).merge({ ...values, updated_at: new Date() });
}

/** Saves one pick. Returns false for an alert, or a level, this login cannot set. */
async function saveAlertChoice(adminUserId, viewer, { id, level }) {
  if (id === ALL_OFF) {
    if (!['ring', 'off'].includes(level)) return false;
    await withPrefs(adminUserId, 'pg_advisory_xact_lock', (trx) => (level === 'off' ? saveRow(trx, adminUserId, ALL_OFF, { ...FLAGS.off, level })
      : trx('notification_preferences').where({ admin_user_id: adminUserId, trigger_key: ALL_OFF }).del()));
    return true;
  }
  const group = GROUPS.find((g) => `group:${g.id}` === id);
  if (group) {
    if (viewer.role !== 'admin' || !groupOptions(group).includes(level)) return false;
    await withPrefs(adminUserId, 'pg_advisory_xact_lock', async (trx) => {
      for (const category of group.categories) {
        const key = `category:${category}`;
        if (level === 'main') await trx('notification_preferences').where({ admin_user_id: adminUserId, trigger_key: key }).del();
        else await saveRow(trx, adminUserId, key, { ...GROUP_FLAGS[level], level });
      }
    });
    bellPolicy.clearOverrideCache();
    return true;
  }
  const row = ALERTS.get(id);
  if (!row || !mayChoose(id, viewer) || !alertOptions(row).includes(level)) return false;
  await withPrefs(adminUserId, 'pg_advisory_xact_lock', (trx) => saveRow(trx, adminUserId, id, { ...FLAGS[level], level }));
  return true;
}

module.exports = { readAlertSettings, saveAlertChoice, levelOf };
