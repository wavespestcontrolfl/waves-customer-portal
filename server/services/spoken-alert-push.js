'use strict';

// Spoken alerts on their way to the phone and back (services/spoken-alerts.js decides what is said): who has speech on,
// the push itself, the phone's receipts, and the list of today.
//
// The push is its own quiet alert. Its visible line only counts ("1 text, 2 house notes"); the sentences travel in
// `speak`, to the technician's own Waves Admin app under a sign-in that still stands. Never a word of them is logged.
const db = require('../models/db');
const { etDateString, parseETDateTime } = require('../utils/datetime-et');
const { countLine } = require('./spoken-alert-words');
const { NOTICES_URL } = require('./field-links');

const PREFERENCE_KEY = 'spoken_alert';
const UUID_RE = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
// repeat: he had heard all of it already. no_motion: the phone could not tell whether the truck was parked.
// busy: a call, a recording, or a customer holding the phone.
const RECEIPT_OUTCOMES = new Set(['spoken', 'repeat', 'expired', 'driving', 'no_motion', 'no_glasses', 'busy']);
const RECEIPTS_MAX = 50;
const SPEECH_DELAY_MAX_S = 600;

// The iPhones that said at sign-up that they can speak, under a sign-in that nobody has ended (tech-win-alerts.js).
async function phonesThatSpeak(technicianId) {
  const rows = await require('./tech-visit-notifications').namedDeviceRows(technicianId, db)
    .whereRaw("ps.subscription_data::jsonb->>'session_jti' IS NOT NULL")
    .whereRaw("NOT EXISTS (SELECT 1 FROM staff_revoked_tokens WHERE jti IN (ps.subscription_data::jsonb->>'session_jti', ps.subscription_data::jsonb->>'session_sid'))");
  const data = (row) => (typeof row.subscription_data === 'string' ? JSON.parse(row.subscription_data) : row.subscription_data);
  return rows.filter((row) => data(row)?.speaks === true).map((row) => ({ ...row, platform: 'ios' }));
}

// Off until he turns it on, and while he has every alert turned off (alert-choices.js ALL_OFF).
async function isOn(technicianId) {
  const rows = await db('notification_preferences').where({ admin_user_id: technicianId }).whereIn('trigger_key', [PREFERENCE_KEY, 'all']).select('push_enabled');
  return rows.length === 1 && rows[0].push_enabled === true;
}

// Read at every send.
const speakingPhones = async (technicianId) => (require('./tech-alerts').techAlertsOn() && await isOn(technicianId) ? phonesThatSpeak(technicianId) : []);

// The switch, the phones, the truck and the visits (`isStillTrue`) are read again here, right before the send: he may have
// signed out or driven off, or a visit may have moved to somebody else, since the decision. A read that fails sends nothing.
async function sendSpoken(technicianId, { id, sentences, items, sentAt, validUntilMs, atStop, offAtMs, isStillTrue, isInTime }) {
  const push = require('./push-notifications');
  const notification = {
    title: 'Waves', body: countLine(items), url: NOTICES_URL, tag: 'waves-spoken', silent: true,
    expiresAt: new Date(validUntilMs).toISOString(),
    speak: {
      v: 1, id, sentAt: sentAt.getTime(), exp: Math.floor(validUntilMs / 1000), atStop,
      ...(offAtMs ? { offAt: Math.floor(offAtMs / 1000) } : {}), items: sentences,
    },
  };
  const decided = () => db('spoken_alerts').where({ id, outcome: 'sending' });
  // The phones come last: a sign-out during the other reads counts too.
  const phones = await isStillTrue().then((ok) => (ok ? speakingPhones(technicianId) : [])).catch(() => []);
  // No longer true, or too late: it never counts as sent, so his list does not name the customer.
  if (!phones.length || !isInTime()) return void await decided().update({ outcome: 'not_sent', sent_at: null });
  const results = await Promise.all(phones.map((phone) => push.sendToPhone(phone, notification)));
  // A receipt that came first stands.
  await decided().update({ outcome: results.some((result) => result.sent) ? 'sent' : 'not_sent' });
}

async function saveReceipt(technicianId, { id, outcome, heard, seconds, appStarted }) {
  const said = new Set(Array.isArray(heard) ? heard : []);
  const spoke = outcome === 'spoken' && Number.isFinite(seconds) && seconds >= 0 && seconds <= SPEECH_DELAY_MAX_S;
  await db.transaction(async (trx) => {
    const mine = () => trx('spoken_alerts').where({ id, technician_id: technicianId }).whereNotNull('sent_at');
    const row = await mine().forUpdate().first('items', 'heard', 'outcome', 'sent_at');
    if (!row) return;
    // Two phones can answer for one alert. What either of them said is heard, and the one that spoke counts.
    (row.heard || []).forEach((itemId) => said.add(itemId));
    const update = { heard: JSON.stringify(row.items.map((item) => item.id).filter((itemId) => said.has(itemId))) };
    await mine().update(row.outcome === 'spoken' ? update : {
      ...update,
      outcome,
      spoken_at: spoke ? new Date(new Date(row.sent_at).getTime() + seconds * 1000) : null,
      app_started: typeof appStarted === 'boolean' ? appStarted : null,
    });
  });
}

// From the open Waves Admin page. A receipt this server cannot use is dropped, so the phone never sends it forever.
async function saveReceipts(technicianId, receipts) {
  const usable = receipts.filter((receipt) => typeof receipt?.id === 'string' && UUID_RE.test(receipt.id) && RECEIPT_OUTCOMES.has(receipt.outcome));
  for (const receipt of usable) await saveReceipt(technicianId, receipt);
}

async function setOn(technicianId, on) {
  const row = { push_enabled: on, bell_enabled: true, sound_enabled: true, updated_at: new Date() };
  await db('notification_preferences').insert({ admin_user_id: technicianId, trigger_key: PREFERENCE_KEY, ...row })
    .onConflict(['admin_user_id', 'trigger_key']).merge(row);
}

async function sentToday(technicianId) {
  const rows = await db('spoken_alerts').where({ technician_id: technicianId }).whereNotNull('sent_at').whereNot('outcome', 'sending')
    .where('created_at', '>=', parseETDateTime(`${etDateString(new Date())}T00:00`))
    .orderBy('created_at', 'desc').select('id', 'items', 'outcome', 'heard', 'sent_at', 'not_useful_at');
  const customers = await db('customers').whereIn('id', rows.flatMap((row) => row.items.map((item) => item.customer).filter(Boolean)))
    .select('id', 'first_name', 'last_name', 'company_name');
  const names = new Map(customers.map((c) => [c.id, [c.first_name, c.last_name].filter(Boolean).join(' ') || c.company_name]));
  // A message that was cut names only what he heard; the rest comes again.
  const shown = ({ items, outcome, heard }) => (outcome === 'spoken' && heard ? items.filter((item) => heard.includes(item.id)) : items);
  return rows.map((row) => ({
    id: row.id, at: row.sent_at, outcome: row.outcome, notUseful: Boolean(row.not_useful_at),
    items: shown(row).map((item) => ({ kind: item.id.split(':')[0], code: item.code, name: names.get(item.customer) || null })),
  }));
}

// The settings card. `available`: one of his iPhones can speak.
async function speechSettings(technicianId) {
  const [phones, on, today] = await Promise.all([phonesThatSpeak(technicianId), isOn(technicianId), sentToday(technicianId)]);
  return { available: phones.length > 0, on, today };
}

const markNotUseful = (technicianId, id, notUseful) => db('spoken_alerts').where({ id, technician_id: technicianId })
  .update({ not_useful_at: notUseful ? new Date() : null });

module.exports = {
  RECEIPTS_MAX, PREFERENCE_KEY, UUID_RE, speakingPhones, sendSpoken, saveReceipts, setOn, speechSettings, markNotUseful };
