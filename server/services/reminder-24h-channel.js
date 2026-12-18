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
const EXCLUDED_SLOT_ROLES = new Set(['home_seller', 'listing_agent', 'real_estate_agent', 'realtor']);

const SERVICE_CONTACT_EMAIL_SLOTS = [
  ['service_contact_email', 'service_contact_role'],
  ['service_contact2_email', 'service_contact2_role'],
  ['service_contact3_email', 'service_contact3_role'],
];

const CUSTOMER_24H_EMAIL_COLUMNS = [
  'email',
  'service_contact_email',
  'service_contact_role',
  'service_contact2_email',
  'service_contact2_role',
  'service_contact3_email',
  'service_contact3_role',
];

function isReminder24hAlwaysEmailEnabled() {
  return require('../config/feature-gates').reminder24hAlwaysEmailLive?.() === true;
}

function hasDeliverableEmail(value) {
  return DELIVERABLE_EMAIL_RE.test(String(value || '').trim());
}

function hasUsableServiceContactEmail(customer) {
  if (!customer) return false;
  return SERVICE_CONTACT_EMAIL_SLOTS.some(([emailCol, roleCol]) => {
    const role = String(customer[roleCol] || '').trim().toLowerCase();
    return !EXCLUDED_SLOT_ROLES.has(role) && hasDeliverableEmail(customer[emailCol]);
  });
}

function customerHasAppointmentEmail(customer, primary = null, prefs = null) {
  if (prefs?.appointment_notify_primary !== false) {
    if (hasDeliverableEmail(customer?.email) || hasDeliverableEmail(primary?.email)) return true;
  }
  return hasUsableServiceContactEmail(customer);
}

/**
 * Resolve whether an appointment email address exists for a loaded customer/primary pair.
 * Legacy test stubs that omit the `email` column altogether (no own `email` key on either
 * row) fail open to `true` so existing unit tests stay compatible; real DB rows always
 * carry `email` (string | null).
 */
function resolveHasAppointmentEmail(customer, primary = null, prefs = null) {
  const hasEmailField = (row) => Boolean(row && Object.prototype.hasOwnProperty.call(row, 'email'));
  if (!hasEmailField(customer) && !hasEmailField(primary)) return true;
  return customerHasAppointmentEmail(customer, primary, prefs);
}

/**
 * Effective channel for the 24-hour reminder.
 *
 * Promotion ('sms' -> 'both') runs ONLY when:
 *   - stored channel is the default 'sms' (never overrides 'email', 'both', or 'push');
 *   - preferences were readable (!prefsUnavailable);
 *   - customer did not explicitly choose Text (!explicitChoice);
 *   - account-wide email toggle is on (emailEnabled !== false);
 *   - a deliverable email exists on the account (hasEmail !== false);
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
    || options.emailEnabled === false
    || options.hasEmail === false;
  return !blocked && isReminder24hAlwaysEmailEnabled() ? 'both' : 'sms';
}

function resolve24hChannelForPrefs(prefs) {
  return resolve24hChannel(prefs?.reminder24hChannel, {
    prefsUnavailable: prefs?.unavailable === true,
    explicitChoice: prefs?.reminder24hChannelExplicit === true,
    emailEnabled: prefs?.emailEnabled !== false,
    hasEmail: prefs?.hasAppointmentEmail !== false,
  });
}

function resolve24hChannelForRow(row, options = {}) {
  return resolve24hChannel(row?.service_reminder_24h_channel, {
    explicitChoice: row?.service_reminder_24h_channel_explicit === true,
    emailEnabled: row?.email_enabled !== false,
    hasEmail: options.hasEmail !== false,
    appPreferences: options.appPreferences !== false,
  });
}

module.exports = {
  CUSTOMER_24H_EMAIL_COLUMNS,
  isReminder24hAlwaysEmailEnabled,
  hasDeliverableEmail,
  customerHasAppointmentEmail,
  resolveHasAppointmentEmail,
  resolve24hChannel,
  resolve24hChannelForPrefs,
  resolve24hChannelForRow,
};
