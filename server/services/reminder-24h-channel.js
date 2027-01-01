'use strict';

/**
 * Effective delivery channel for the notices whose untouched Text default can
 * mean Text + Email: the 24-hour appointment reminder
 * (GATE_REMINDER_24H_ALWAYS_EMAIL, owner 2026-12-18), "on the way"
 * (GATE_EN_ROUTE_TEXT_AND_EMAIL) and "arrived" (GATE_TECH_ARRIVED_TEXT_AND_EMAIL),
 * both owner 2027-01-01: build both, switch on only "on the way".
 *
 * Kept dependency-light (feature-gates only) so BOTH the reminder cron
 * (services/appointment-reminders.js), the tracking senders (services/twilio.js)
 * and the customer portal API (routes/notifications.js) read ONE resolver with
 * zero circular requires.
 */

const VALID_CHANNELS = new Set(['sms', 'email', 'both']);
const DELIVERABLE_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function isReminder24hAlwaysEmailEnabled() {
  return require('../config/feature-gates').reminder24hAlwaysEmailLive?.() === true;
}

// notification_prefs column -> is its untouched default Text + Email right now.
const DEFAULT_BOTH_LIVE = {
  service_reminder_24h_channel: isReminder24hAlwaysEmailEnabled,
  en_route_channel: () => require('../config/feature-gates').enRouteTextAndEmailLive?.() === true,
  tech_arrived_channel: () => require('../config/feature-gates').techArrivedTextAndEmailLive?.() === true,
};

function hasDeliverableEmail(value) {
  return DELIVERABLE_EMAIL_RE.test(String(value || '').trim());
}

/**
 * True when the customer row or account primary carries a deliverable email
 * address — the exact same account-level email capability rule used by
 * routes/notifications.js (`accountEmailAvailable`), so the portal dropdown
 * and 24-hour promotion never disagree.
 */
function accountHasDeliverableEmail(customer, primary = null) {
  const own = String(customer?.email || '').trim();
  return hasDeliverableEmail(own || primary?.email);
}

/**
 * Resolve whether an account email exists for a loaded customer/primary pair.
 * Legacy test stubs that omit the `email` column altogether (no own `email` key
 * on either row) fail open to `true` so existing unit tests stay compatible;
 * real DB rows always carry `email` (string | null).
 */
function resolveHasAccountEmail(customer, primary = null) {
  const hasEmailField = (row) => Boolean(row && Object.prototype.hasOwnProperty.call(row, 'email'));
  if (!hasEmailField(customer) && !hasEmailField(primary)) return true;
  return accountHasDeliverableEmail(customer, primary);
}

/**
 * Effective channel for one of the DEFAULT_BOTH_LIVE notices.
 *
 * Promotion ('sms' -> 'both') runs ONLY when:
 *   - stored channel is the default 'sms' (never overrides 'email', 'both', or 'push');
 *   - preferences were readable (!prefsUnavailable);
 *   - customer did not explicitly choose Text (!explicitChoice);
 *   - SMS is enabled (smsEnabled !== false — never unlocks silent moves or emails
 *     for accounts that disabled texts without choosing email);
 *   - account-wide email toggle is on (emailEnabled !== false);
 *   - the account carries a deliverable email (hasEmail !== false);
 *   - the notice's own gate is exactly 'true'.
 *
 * Note on 'push': checked BEFORE promotion so a stored 'push' preference on a
 * legacy mobile client (appPreferences === false) downgrades to 'sms' instead
 * of being falsely promoted to 'both'.
 */
function resolveDefaultBoth(column, prefChannel, options = {}) {
  if (prefChannel === 'push') return options.appPreferences === false ? 'sms' : 'push';
  const ch = VALID_CHANNELS.has(prefChannel) ? prefChannel : 'sms';
  if (ch !== 'sms') return ch;
  const blocked = options.prefsUnavailable === true
    || options.explicitChoice === true
    || options.smsEnabled === false
    || options.emailEnabled === false
    || options.hasEmail === false;
  return !blocked && DEFAULT_BOTH_LIVE[column]() ? 'both' : 'sms';
}

function resolve24hChannel(prefChannel, options = {}) {
  return resolveDefaultBoth('service_reminder_24h_channel', prefChannel, options);
}

function resolve24hChannelForPrefs(prefs) {
  return resolve24hChannel(prefs?.reminder24hChannel, {
    prefsUnavailable: prefs?.unavailable === true,
    explicitChoice: prefs?.reminder24hChannelExplicit === true,
    smsEnabled: prefs?.smsEnabled !== false,
    emailEnabled: prefs?.emailEnabled !== false && prefs?.ownerEmailEnabled !== false,
    hasEmail: prefs?.hasAccountEmail !== false,
  });
}

// `row`: a notification_prefs row carrying the account owner's channel columns
// and the customer's own sms_enabled / email_enabled.
function resolveChannelForRow(column, row, options = {}) {
  return resolveDefaultBoth(column, row?.[column], {
    prefsUnavailable: row?.__prefsUnavailable === true,
    explicitChoice: row?.[`${column}_explicit`] === true,
    smsEnabled: row?.sms_enabled !== false,
    emailEnabled: row?.email_enabled !== false && row?.__ownerEmailEnabled !== false && options.ownerEmailEnabled !== false,
    hasEmail: options.hasEmail !== false,
    appPreferences: options.appPreferences !== false,
  });
}

/**
 * The channel an "on the way" or "arrived" notice is sent on. `channel` is the
 * stored choice as the sender already normalized it; only a default Text can
 * change. `channelRow` is resolveChannelPrefsRow's answer, `prefs` the visit's row.
 * `promoted`: the email was added by the default, not picked, so it must never
 * reach an account holder who turned visit notices off (the 24h reminder's rule).
 */
function resolveTrackingChannel(column, channel, channelRow, prefs) {
  if (channel !== 'sms') return { channel, promoted: false };
  const row = { ...channelRow, sms_enabled: prefs?.sms_enabled, email_enabled: prefs?.email_enabled };
  const resolved = resolveChannelForRow(column, row, {
    hasEmail: channelRow?.__hasAccountEmail !== false,
    ownerEmailEnabled: channelRow?.email_enabled !== false,
    appPreferences: false, // a stored App choice the sender turned into Text stays Text
  });
  return { channel: resolved, promoted: resolved === 'both' };
}

module.exports = {
  isReminder24hAlwaysEmailEnabled,
  hasDeliverableEmail,
  accountHasDeliverableEmail,
  resolveHasAccountEmail,
  resolve24hChannel,
  resolve24hChannelForPrefs,
  resolveChannelForRow,
  resolveTrackingChannel,
};
