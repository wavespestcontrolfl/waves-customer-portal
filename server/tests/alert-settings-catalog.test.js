// Every alert has a row on the notification settings page, so none can be left without a switch.
const fs = require('node:fs');
const path = require('node:path');
const catalog = require('../services/alert-settings-catalog');
const { TRIGGER_REGISTRY } = require('../services/notification-triggers');
const { ALERT_SOUNDS, TECH_ALERT_SOUNDS } = require('../services/alert-sounds');
const { OVERRIDABLE_CATEGORIES, _private: { CATEGORY_BELL_ALLOWLIST } } = require('../services/notification-bell-policy');

// Mirrors of the dashboard and of our own faults: the bell policy denies them for everyone.
// kb_audit_flagged and appointment_reschedule_intent: nothing sends them any more.
const NO_ROW = ['dashboard_alert', 'internal_admin_alert', 'kb_audit_flagged', 'appointment_reschedule_intent'];

test('every registry alert is on the Office lane', () => {
  expect([...catalog.OFFICE_KEYS, ...NO_ROW].sort()).toEqual(Object.keys(TRIGGER_REGISTRY).sort());
});

test('every technician alert is on the Tech lane', () => {
  expect(catalog.TECH.flatMap((s) => s.alerts.map((a) => a.key)).sort()).toEqual(Object.keys(TECH_ALERT_SOUNDS).sort());
});

test('every alert category is in exactly one group or follows one alert', () => {
  const placed = [...catalog.GROUPS.flatMap((g) => g.categories), ...catalog.CLAIMED.keys()];
  expect(placed.length).toBe(new Set(placed).size);
  for (const category of [...OVERRIDABLE_CATEGORIES, ...CATEGORY_BELL_ALLOWLIST]) expect(placed).toContain(category);
});

test('names are plain words, and no name appears twice in a lane', () => {
  for (const lane of [catalog.OFFICE, catalog.TECH]) {
    const names = lane.flatMap((s) => [...s.alerts, ...(s.groups || [])].map((row) => row.name));
    expect(new Set(names).size).toBe(names.length);
    for (const name of names) expect(name).not.toMatch(/_|Twilio|Stripe|cron|PDF/);
  }
});

test('every sound has a file the settings page can play', () => {
  const files = fs.readdirSync(path.join(__dirname, '../../client/public/audio/alerts')).map((file) => file.replace('.mp3', ''));
  const sounds = [...new Set([...Object.values(ALERT_SOUNDS), ...Object.values(TECH_ALERT_SOUNDS)])].map((sound) => sound.replace(/^waves-|\.caf$/g, ''));
  expect(files.sort()).toEqual(sounds.sort());
});
