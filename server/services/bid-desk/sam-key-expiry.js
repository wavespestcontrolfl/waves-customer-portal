'use strict';

/**
 * SAM.gov API key reminder. SAM.gov ends a public API key 90 days after it is made and its API never says when, so
 * the daily `bid-desk-sam` job notes the day it first saw the key it holds. Two weeks before day 90 it rings one admin
 * bell, and closes that bell on the first run with a new key. Nothing is typed by hand and the key is never stored or
 * logged: only the first 16 characters of its SHA-256.
 */
const crypto = require('crypto');
const db = require('../../models/db');
const { etDateString, etCalendarDaysUntil } = require('../../utils/datetime-et');
const { addDateOnlyDays } = require('../../utils/date-only');
const { raiseAdminAlert } = require('../admin-alert-compose');
const { openAdminAlertKeys, closeAdminAlertKeys } = require('../admin-alert-episodes');
const { shortDateET } = require('../admin-alert-names');

const SETTING_KEY = 'bid_desk.sam_key_seen';
const ALERT_PREFIX = 'bid-desk:sam-key:';
const KEY_LIFE_DAYS = 90;
const WARN_DAYS = 14;
// The key in use when this reminder was added is counted from the day the SAM.gov reader first ran.
const FIRST_KEY_DAY = '2026-10-23';

const fingerprintOf = (key) => crypto.createHash('sha256').update(key).digest('hex').slice(0, 16);

// The day the current key was first seen (YYYY-MM-DD, Eastern). A new key restarts the count and closes the old bell.
async function keySeenDay(key, now) {
  const fingerprint = fingerprintOf(key);
  const row = await db('system_settings').where({ key: SETTING_KEY }).first('value');
  const stored = row ? JSON.parse(row.value) : null;
  if (stored?.fingerprint === fingerprint) return stored.since;
  const since = stored ? etDateString(now) : FIRST_KEY_DAY;
  // The bell closes before the new key is noted, so a failed close is tried again by the next run.
  await closeAdminAlertKeys(db, await openAdminAlertKeys(db, ALERT_PREFIX), 'sam_key_replaced', { now });
  const value = JSON.stringify({ fingerprint, since });
  await db('system_settings')
    .insert({ key: SETTING_KEY, value, category: 'bid_desk', description: 'Bid Desk SAM.gov reader: day the current API key was first seen' })
    .onConflict('key').merge({ value, updated_at: db.fn.now() });
  return since;
}

/** Rings once per key, from two weeks before its last day. Returns { expiresOn, rang }. */
async function remindSamKeyExpiry({ now, apiKey }) {
  const expiresOn = addDateOnlyDays(await keySeenDay(apiKey, now), KEY_LIFE_DAYS);
  if (etCalendarDaysUntil(expiresOn, now) > WARN_DAYS) return { expiresOn, rang: false };
  await raiseAdminAlert('system', {
    area: 'System',
    action: 'renew the SAM.gov key',
    why: `It expires around ${shortDateET(`${expiresOn}T12:00:00Z`)}, and federal bids stop coming in without it.`,
    severity: 'needs-you',
    link: '/admin/settings?tab=integrations',
    subject: { type: 'check', id: 'sam_gov_key' },
    doneWhen: 'sam_key_replaced',
    who: 'person',
  }, { bell: true, dedupeKey: `${ALERT_PREFIX}${expiresOn}` });
  return { expiresOn, rang: true };
}

module.exports = { remindSamKeyExpiry, SETTING_KEY, ALERT_PREFIX };
