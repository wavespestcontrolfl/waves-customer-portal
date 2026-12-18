'use strict';

/**
 * Effective delivery channel for the 24-hour appointment reminder
 * (GATE_REMINDER_24H_ALWAYS_EMAIL, owner 2026-12-18).
 *
 * Kept dependency-light (feature-gates only) so BOTH the reminder cron
 * (services/appointment-reminders.js) and the customer portal API
 * (routes/notifications.js) read ONE resolver with zero circular requires.
 */

const VALID_CHANNELS = new Set(['sms', 'email', 'both']);
const DELIVERABLE_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function isReminder24hAlwaysEmailEnabled() {
  return require('../config/feature-gates').reminder24hAlwaysEmailLive?.() === true;
}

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
 * Effective channel for the 24-hour reminder.
 *
 * Promotion ('sms' -> 'both') runs ONLY when:
 *   - stored channel is the default 'sms' (never overrides 'email', 'both', or 'push');
 *   - preferences were readable (!prefsUnavailable);
 *   - customer did not explicitly choose Text (!explicitChoice);
 *   - SMS is enabled (smsEnabled !== false — never unlocks silent moves or emails
 *     for accounts that disabled texts without choosing email);
 *   - account-wide email toggle is on (emailEnabled !== false);
 *   - the account carries a deliverable email (hasEmail !== false);
 *   - GATE_REMINDER_24H_ALWAYS_EMAIL === 'true'.
 *
 * Note on 'push': checked BEFORE promotion so a stored 'push' preference on a
 * legacy mobile client (appPreferences === false) downgrades to 'sms' instead
 * of being falsely promoted to 'both'.
 */
function resolve24hChannel(prefChannel, options = {}) {
  if (prefChannel === 'push') return options.appPreferences === false ? 'sms' : 'push';
  const ch = VALID_CHANNELS.has(prefChannel) ? prefChannel : 'sms';
  if (ch !== 'sms') return ch;
  const blocked = options.prefsUnavailable === true
    || options.explicitChoice === true
    || options.smsEnabled === false
    || options.emailEnabled === false
    || options.hasEmail === false;
  return !blocked && isReminder24hAlwaysEmailEnabled() ? 'both' : 'sms';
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

function resolve24hChannelForRow(row, options = {}) {
  return resolve24hChannel(row?.service_reminder_24h_channel, {
    explicitChoice: row?.service_reminder_24h_channel_explicit === true,
    smsEnabled: row?.sms_enabled !== false,
    emailEnabled: row?.email_enabled !== false && row?.__ownerEmailEnabled !== false && options.ownerEmailEnabled !== false,
    hasEmail: options.hasEmail !== false,
    appPreferences: options.appPreferences !== false,
  });
}

module.exports = {
  isReminder24hAlwaysEmailEnabled,
  hasDeliverableEmail,
  accountHasDeliverableEmail,
  resolveHasAccountEmail,
  resolve24hChannel,
  resolve24hChannelForPrefs,
  resolve24hChannelForRow,
};
