const { lockCustomerComms, withCustomerCommsLock } = require('../utils/customer-comms-lock');
const express = require('express');
const router = express.Router();
const Joi = require('joi');
const db = require('../models/db');
const { accountPropertyIds, resolvePrimaryProfileId, appPropertyScopeEnabled, accountSavedProperties } = require('../services/account-properties');
const PropertyTexts = require('../services/property-notification-prefs');
const rateLimit = require('express-rate-limit');
const { gateEnvValue, appAlertsInviteLive } = require('../config/feature-gates');
const { authenticate } = require('../middleware/auth');
const logger = require('../services/logger');
const AccountMembershipEmail = require('../services/account-membership-email');
const { propertyDisplayLabel } = require('../utils/property-display');
const { SERVICE_CONTACT_COLUMNS, getServiceContactSlots } = require('../services/customer-contact');
const { recordServiceContactChanges } = require('../services/service-contact-events');
const {
  BILLING_DELIVERY_FIELDS,
  billingChannelsPayload,
} = require('../services/billing-delivery-channels');
const { resolveChannelForRow, accountHasDeliverableEmail } = require('../services/reminder-24h-channel');

router.use(authenticate);

// Max on-location contacts per property (slots on the customers row).
const MAX_SERVICE_CONTACTS = 3;

// Version tag for the recipient-consent disclosure shown in the portal
// property editor. Bump when the disclosure wording changes so the stored
// artifact says exactly which text the account holder attested to.
const SERVICE_CONTACT_CONSENT_VERSION = 'portal-2026-07-22';

// A contacts save that would store a texting target (any phone slot) is
// only allowed when the account holder attested on THIS save. Fail closed:
// legacy/cached clients and direct API calls that omit the flag get a 400
// instead of silently enrolling a third-party number (codex #2948 P1).
function serviceContactsRequireConsent(contacts = [], consentGiven) {
  return contacts.some((c) => c.phone) && consentGiven !== true;
}

// Consent artifact columns for a contacts save. Stamped only when the
// account holder attested on THIS save and the saved list is non-empty;
// any other save clears the stamp — a prior attestation doesn't cover a
// list it never described.
function serviceContactConsentUpdates(contacts = [], consentGiven = false) {
  if (contacts.length && consentGiven === true) {
    return {
      service_contacts_consent_at: new Date(),
      service_contacts_consent_source: 'portal_account_holder',
      service_contacts_consent_text_version: SERVICE_CONTACT_CONSENT_VERSION,
    };
  }
  return {
    service_contacts_consent_at: null,
    service_contacts_consent_source: null,
    service_contacts_consent_text_version: null,
  };
}

function serviceContactPayload(slot = {}) {
  const name = String(slot.name || '').trim();
  return {
    name,
    firstName: name.split(/\s+/)[0] || '',
    lastName: name.split(/\s+/).slice(1).join(' '),
    phone: slot.phone || '',
    email: slot.email || '',
  };
}

// Filled slots in order — compacted, so the UI renders a simple list.
function serviceContactsPayload(customerRow) {
  const { enrichPortalContactSlot } = require('../services/contact-access-grants');
  return getServiceContactSlots(customerRow)
    .filter((slot) => slot.name || slot.phone || slot.email)
    .map((slot) => enrichPortalContactSlot(customerRow, slot, serviceContactPayload(slot)));
}

// Map an ordered contact list (≤3, already trimmed of empty entries) onto the
// slot columns, nulling everything past the last filled slot.
function serviceContactSlotUpdates(contacts = [], before = {}) {
  const updates = {};
  const slotColumns = [
    ['service_contact_name', 'service_contact_phone', 'service_contact_email', 'service_contact_role'],
    ['service_contact2_name', 'service_contact2_phone', 'service_contact2_email', 'service_contact2_role'],
    ['service_contact3_name', 'service_contact3_phone', 'service_contact3_email', 'service_contact3_role'],
  ];
  const norm = (v) => String(v || '').trim().toLowerCase();
  const phoneKey = (v) => String(v || '').replace(/\D/g, '').slice(-10);
  // The editor rewrites slot IDENTITIES without knowing about roles — a
  // stale role left behind would attach itself to the new person (and the
  // call pipeline's household-role matching would trust it). But a person
  // who merely SHIFTED slots (deleting contact 1 compacts 2→1, 3→2) is not
  // a new identity, and the portal echoes the full list on save — so match
  // each incoming contact against ALL previous slots (phone, then email,
  // then exact name) and carry the matched slot's role; only a genuinely
  // new person gets a cleared role (codex round-3/round-4 P1 class).
  const prevSlots = slotColumns.map(([nameCol, phoneCol, emailCol, roleCol]) => ({
    name: before[nameCol], phone: before[phoneCol], email: before[emailCol], role: before[roleCol],
  }));
  const matchPrev = (contact) => {
    if (!contact) return null;
    return prevSlots.find((s) => phoneKey(contact.phone) && phoneKey(contact.phone) === phoneKey(s.phone))
      || prevSlots.find((s) => norm(contact.email) && norm(contact.email) === norm(s.email))
      || prevSlots.find((s) => norm(contact.name) && norm(contact.name) === norm(s.name))
      || null;
  };
  slotColumns.forEach(([nameCol, phoneCol, emailCol, roleCol], i) => {
    const contact = contacts[i];
    updates[nameCol] = contact?.name || null;
    updates[phoneCol] = contact?.phone || null;
    updates[emailCol] = contact?.email || null;
    updates[roleCol] = matchPrev(contact)?.role || null;
  });
  return updates;
}

// A number a call recorded as a TENANT on this customer is a tenant in its slot (deny wins), however the person was added
// (owner 2026-11-27, Give app access): a tenant reaches the service reports only on the customer's yes (serviceReportWithheldFromSlot). Read under
// the customers row lock the save holds; the call side marks a slot that already exists (call-visit-recipient.js markTenantSlots).
async function applyTenantRoles(trx, customerId, updates) {
  const { phoneKeyOf } = require('../services/customer-contact');
  const slotCols = [
    ['service_contact_phone', 'service_contact_role'],
    ['service_contact2_phone', 'service_contact2_role'],
    ['service_contact3_phone', 'service_contact3_role'],
  ];
  if (!slotCols.some(([phoneCol]) => phoneKeyOf(updates?.[phoneCol]))) return updates;
  const { tenantPhoneKeys } = require('../services/call-visit-recipient');
  const tenantKeys = await tenantPhoneKeys(customerId, { conn: trx });
  for (const [phoneCol, roleCol] of slotCols) {
    const key = phoneKeyOf(updates[phoneCol]);
    if (key && tenantKeys.has(key)) updates[roleCol] = 'tenant';
  }
  return updates;
}

function normalizeContactInput(contact = {}) {
  return {
    // slice: joined first+last (50+1+50) can exceed the varchar(100) column
    name: [contact.firstName || '', contact.lastName || ''].map(s => String(s).trim()).filter(Boolean).join(' ').slice(0, 100),
    phone: String(contact.phone || '').trim(),
    email: String(contact.email || '').trim(),
    ...(contact.accessLevel ? { accessLevel: contact.accessLevel } : {}),
  };
}

// Delivery-channel options for per-notification channel selection.
const CHANNEL_VALUES = ['sms', 'email', 'both'];
const APP_CHANNEL_KEYS = new Set([
  'appointmentConfirmationChannel', 'serviceReminder72hChannel', 'serviceReminder24hChannel', 'enRouteChannel', 'techArrivedChannel',
  'serviceCompleteChannel', 'paymentConfirmationChannel', 'invoiceChannel', 'paymentIssueChannel', 'requestChannel',
]);

function appPreferencesAvailable(req) {
  return gateEnvValue('GATE_CUSTOMER_APP_NOTIFICATIONS') && req.query?.appPreferences === '1';
}

// Delivery channels for appointment notifications are an account-level "how
// to reach me" preference, stored on the account's primary profile so they are
// consistent across every property. en_route_channel reuses the migration-104
// column; tech_arrived_channel is added by 20260707000050. Both are honored by
// the tech-tracking senders in services/twilio.js. The billing channels are
// NOT listed here — billing sends target the charged customer row, so
// billing_channel / payment_receipt_channel (migration-104 columns, also read
// by the estimate-deposits / estimate-card-holds receipt senders and the
// messaging consent gate) stay per-row next to the payment_confirmation_sms
// toggle and billing_email they modify. (billing_reminder is RETIRED —
// owner ruling 2026-08-01: billing notices carry no per-purpose opt-out;
// the column itself drops in a follow-up deploy.)
const CHANNEL_DB_COLUMNS = [
  'appointment_confirmation_channel',
  // Same rule for the confirmation channel's stamp:
  // the confirmation sender reads it from the owner-resolved row with the
  // channel it describes, so it routes to the account's primary profile too.
  'appointment_confirmation_channel_explicit',
  'service_reminder_72h_channel',
  // The explicit-choice stamp must travel WITH the channel it describes
  // (pre-push #3588 P1): the PUT handler routes CHANNEL_DB_COLUMNS to the
  // account's primary-profile row, and the reminder cron reads the stamp
  // from that same owner-resolved row — a stamp left on a secondary row
  // would be invisible to the cron and the promotion would override the
  // owner's explicit Text choice.
  'service_reminder_72h_channel_explicit',
  'service_reminder_24h_channel',
  // Explicit-Text markers for the routed notices (owner 2026-11-04). Like the 72 hour stamp they travel WITH their channel to
  // the primary-profile row, where the routing reads both. The receipt marker
  // is per charged row, like payment_receipt_channel, so it is not listed.
  'service_reminder_24h_channel_explicit',
  'en_route_channel',
  'en_route_channel_explicit',
  'tech_arrived_channel',
  'tech_arrived_channel_explicit',
  'service_complete_channel',
  'service_complete_channel_explicit',
  'push_enabled',
];

const PREF_SELECT = [
  'appointment_confirmation',
  'service_reminder_72h',
  'service_reminder_24h',
  'tech_en_route',
  'tech_arrived',
  'auto_flip_en_route',
  'service_completed',
  'seasonal_tips',
  'weather_alerts',
  'sms_enabled',
  'email_enabled',
  'billing_email',
  'billing_contact_name',
  'payment_confirmation_sms',
  'appointment_notify_primary',
  'service_report_notify_primary',
  'appointment_confirmation_channel',
  'service_reminder_72h_channel',
  'service_reminder_24h_channel',
  'en_route_channel',
  'tech_arrived_channel',
  'billing_channel',
  'payment_receipt_channel',
];

// The routed notices whose channel write is stamped as the customer's own
// choice. A stored 'sms' is a choice only when its marker is true; the seeded
// default is not (an explicit Text stops the companion app alert,
// push-channel-routing explicitTextChosen). key -> [column, marker].
const APP_FIRST_CHOICE_COLUMNS = {
  serviceReminder72hChannel: ['service_reminder_72h_channel', 'service_reminder_72h_channel_explicit'],
  serviceReminder24hChannel: ['service_reminder_24h_channel', 'service_reminder_24h_channel_explicit'],
  enRouteChannel: ['en_route_channel', 'en_route_channel_explicit'],
  techArrivedChannel: ['tech_arrived_channel', 'tech_arrived_channel_explicit'],
  serviceCompleteChannel: ['service_complete_channel', 'service_complete_channel_explicit'],
  paymentConfirmationChannel: ['payment_receipt_channel', 'payment_receipt_channel_explicit'],
};

// The visit updates whose channel the customer set themselves (GATE_APP_ALERTS_INVITE).
// The app's invite moves only the others to the app; without this list it never asks.
// 'sms' is the only seeded value, so any other stored channel was a choice even where it
// predates its marker. Request updates default to email, where a NULL marker is an
// unknown older choice and only false is an untouched default.
const VISIT_CHOICE_COLUMNS = {
  appointmentConfirmationChannel: ['appointment_confirmation_channel', 'appointment_confirmation_channel_explicit'],
  ...Object.fromEntries(Object.entries(APP_FIRST_CHOICE_COLUMNS).filter(([key]) => key !== 'paymentConfirmationChannel')),
};

function visitChannelsChosen(prefs, channelPrefs) {
  const keys = Object.entries(VISIT_CHOICE_COLUMNS)
    .filter(([, [column, marker]]) => channelPrefs[marker] === true || (channelPrefs[column] || 'sms') !== 'sms')
    .map(([key]) => key);
  return prefs.request_channel_explicit === false ? keys : [...keys, 'requestChannel'];
}

// The notices whose untouched Text default can mean Text + Email (reminder-24h-channel.js).
const DEFAULT_BOTH_KEYS = ['serviceReminder24hChannel', 'enRouteChannel', 'techArrivedChannel'];

function channelValue(value, appPreferences = false) {
  return value === 'push' && appPreferences ? 'push' : CHANNEL_VALUES.includes(value) ? value : 'sms';
}

// Delivery channels are an account-level preference resolved from the primary
// profile, so they only belong on the account payload. Property payloads omit
// them (`includeChannels: false`) — otherwise a secondary property's local
// default channels would clobber the account channels when the client merges a
// property response into the top-level prefs.
function preferencePayload(prefs = {}, { includeChannels = true, appPreferences = false, emailAvailable = true, channelEmailAvailable = true, ownerEmailEnabled = true } = {}) {
  const billingChannelsAvailable = gateEnvValue('GATE_BILLING_NOTIFICATION_CHANNELS');
  const shown = (column) => resolveChannelForRow(column, prefs, { hasEmail: channelEmailAvailable, ownerEmailEnabled, appPreferences });
  return {
    appointmentConfirmation: prefs.appointment_confirmation !== false,
    serviceReminder72h: prefs.service_reminder_72h !== false,
    serviceReminder24h: prefs.service_reminder_24h !== false,
    techEnRoute: prefs.tech_en_route !== false,
    techArrived: prefs.tech_arrived !== false,
    autoFlipEnRoute: prefs.auto_flip_en_route !== false,
    serviceCompleted: prefs.service_completed !== false,
    // seasonal_tips renders like the seasonal-content senders read it
    // (opt-OUT semantics: NULL = not opted out) so the UI never claims
    // seasonal messages are off while the weekly lawn email still sends.
    // The flip-only write guard below keeps a NULL row's ON rendering
    // from round-tripping into a stored true (fabricated SMS consent).
    seasonalTips: prefs.seasonal_tips !== false,
    weatherAlerts: prefs.weather_alerts !== false,
    smsEnabled: prefs.sms_enabled !== false,
    emailEnabled: prefs.email_enabled !== false,
    billingEmail: prefs.billing_email || '',
    billingContactName: prefs.billing_contact_name || '',
    paymentConfirmationSms: prefs.payment_confirmation_sms !== false,
    // `!== false` matches getAppointmentContacts' opt-OUT semantics — a strict
    // `=== true` here would render the portal/admin toggle OFF for rows where
    // the send path actually includes the holder (NULL / no prefs row).
    appointmentNotifyPrimary: prefs.appointment_notify_primary !== false,
    serviceReportNotifyPrimary: prefs.service_report_notify_primary !== false,
    ...(includeChannels ? {
      // Per-notification delivery channel (sms | email | both)
      appointmentConfirmationChannel: channelValue(prefs.appointment_confirmation_channel, appPreferences),
      serviceReminder72hChannel: channelValue(prefs.service_reminder_72h_channel, appPreferences),
      serviceReminder24hChannel: shown('service_reminder_24h_channel'),
      enRouteChannel: shown('en_route_channel'),
      techArrivedChannel: shown('tech_arrived_channel'),
      // Billing delivery channels reuse the migration-104 columns so the
      // portal, the consent gate, and the channel-aware receipt senders
      // (estimate-deposits / estimate-card-holds) all read ONE preference.
      billingReminderChannel: channelValue(prefs.billing_channel),
      paymentConfirmationChannel: channelValue(prefs.payment_receipt_channel, appPreferences),
      // This server accepts paymentConfirmationChannelEdited on a save (dropLegacyReceiptAppEcho).
      // The page sends that mark only when it reads this, so an older server never gets a key
      // its schema rejects.
      receiptChannelEditMark: true,
      ...(billingChannelsAvailable ? billingChannelsPayload(prefs, { emailAvailable }) : {}),
      ...(appPreferences ? {
        appPreferencesAvailable: true,
        pushEnabled: prefs.push_enabled !== false,
        serviceCompleteChannel: channelValue(prefs.service_complete_channel, true),
        invoiceChannel: channelValue(prefs.invoice_channel, true),
        paymentIssueChannel: channelValue(prefs.payment_issue_channel, true),
        requestChannel: prefs.request_channel === 'push' ? 'push' : 'email',
      } : {}),
    } : {}),
  };
}

function comparableEmail(value) {
  return String(value || '').trim().toLowerCase();
}

// The legacy billing form persists what it shows: every save carries its receipt
// channel (PortalPage, while GATE_BILLING_NOTIFICATION_CHANNELS is off). A page
// loaded before 2026-11-20 showed App for an untouched Text default, so its echo is
// 'push': the customer would get receipts in the app without having chosen it (owner
// 2026-11-20: text unless the customer sets the app up). The current form marks a save
// where the customer changed the receipt selector (paymentConfirmationChannelEdited;
// the payload's receiptChannelEditMark tells the page this server accepts the mark).
// So in a legacy form save an App value is written only with that mark; an unmarked one
// is an echo and is dropped, whatever the stored row holds. (The stored row is not read:
// a stale tab that still shows App must not undo a Text choice the customer made in
// another tab, and dropping an echo of a stored App choice changes nothing.) The page
// compares the returned channel with its pick and does not show Saved on a difference.
// The mark is transport only and never reaches the write.
// Only the legacy form save is judged: it always carries billingEmail and
// billingReminderChannel. A save of the receipt channel alone cannot be that form's echo
// and is stored as sent. The billing channels list (paymentConfirmationChannels) and
// every other channel key send only what the customer changed.
function dropLegacyReceiptAppEcho(updates) {
  const edited = updates.paymentConfirmationChannelEdited === true;
  delete updates.paymentConfirmationChannelEdited;
  const legacyFormSave = updates.billingEmail !== undefined && updates.billingReminderChannel !== undefined;
  if (legacyFormSave && !edited && updates.paymentConfirmationChannel === 'push') {
    delete updates.paymentConfirmationChannel;
  }
  return updates;
}

// An untouched 'sms' default renders as 'both' while that notice's Text + Email gate
// is on. Drop an echoed 'both' on an unexplicit default so legacy full-form saves
// never freeze a promoted default into an explicit DB choice (which would survive
// gate rollback or email_enabled=false). Deliberate edits ('sms', 'email', or 'both'
// after opting out) still persist normally.
function stripPromotedEchoes(updates, channelDbUpdates, beforeRow) {
  for (const key of DEFAULT_BOTH_KEYS) {
    const [column, marker] = APP_FIRST_CHOICE_COLUMNS[key];
    const stored = beforeRow?.[column] || 'sms';
    if (updates?.[key] !== 'both' || stored !== 'sms' || resolveChannelForRow(column, beforeRow) !== 'both') continue;
    delete channelDbUpdates[column];
    delete channelDbUpdates[marker];
    delete updates[key];
  }
}

// Marks the routed notices a customer wrote as explicit choices, Text included.
// The receipt choice is per row and its legacy form is echoed by a full billing
// save, so an echo of the stored value (what the page showed) is not a choice.
function explicitChoiceStamps(updates, existing) {
  const stamps = {};
  for (const key of ['serviceReminder24hChannel', 'enRouteChannel', 'techArrivedChannel', 'serviceCompleteChannel']) {
    if (updates[key] !== undefined) stamps[APP_FIRST_CHOICE_COLUMNS[key][1]] = true;
  }
  if (updates.paymentConfirmationChannel !== undefined
    && updates.paymentConfirmationChannel !== channelValue(existing.payment_receipt_channel, true)) {
    stamps.payment_receipt_channel_explicit = true;
  }
  return stamps;
}

function notificationPrefsDbUpdates(updates = {}, existing = {}) {
  const dbUpdates = {};
  for (const [key, field] of Object.entries(DB_FIELD_BY_PREF)) {
    if (['seasonalTips', 'billingEmail', 'billingContactName'].includes(key) || updates[key] === undefined) continue;
    if (BILLING_ARRAY_KEYS.has(key)) {
      dbUpdates[field] = ['email', 'sms', 'push'].filter((channel) => updates[key].includes(channel));
    }
    else dbUpdates[field] = CHANNEL_PREF_KEYS.has(key)
      ? channelValue(updates[key], APP_CHANNEL_KEYS.has(key)) : updates[key];
  }
  if (updates.seasonalTips !== undefined) {
    // Tri-state consent flag: persist only real flips vs the rendered
    // (opt-out style) state — an unchanged echo of the serializer's ON
    // rendering over a stored NULL must not mint a true (fabricated SMS
    // consent), and never-asked stays NULL on unrelated saves.
    if (updates.seasonalTips !== (existing.seasonal_tips !== false)) {
      dbUpdates.seasonal_tips = updates.seasonalTips;
    }
  }
  if (updates.billingEmail !== undefined) {
    dbUpdates.billing_email = updates.billingEmail || null;
    const emailChanged = comparableEmail(updates.billingEmail) !== comparableEmail(existing.billing_email);
    if (!updates.billingEmail || (emailChanged && updates.billingContactName === undefined)) {
      dbUpdates.billing_contact_name = null;
    }
  }
  if (updates.billingContactName !== undefined) {
    const effectiveBillingEmail = dbUpdates.billing_email !== undefined
      ? dbUpdates.billing_email
      : existing.billing_email;
    if (effectiveBillingEmail) {
      dbUpdates.billing_contact_name = updates.billingContactName || null;
    }
  }
  if (updates.appointmentConfirmationChannel !== undefined) {
    // Explicit-choice stamp, same contract as the 72h one below: a customer
    // write of the confirmation channel is a deliberate delivery-method
    // choice, Text included — the new-client text + email promotion
    // must never override it.
    dbUpdates.appointment_confirmation_channel_explicit = true;
  }
  if (updates.serviceReminder72hChannel !== undefined) {
    // Explicit-choice stamp (Codex #3588 P1): a customer write of this field
    // is a deliberate delivery-method choice — the email-first 72h promotion
    // (GATE_REMINDER_72H_EMAIL_FIRST) must never override it. Stamped for
    // EVERY explicit value (sms included): re-choosing Text after the gate
    // flips is exactly the opt-out this exists to honor.
    dbUpdates.service_reminder_72h_channel_explicit = true;
  }
  Object.assign(dbUpdates, explicitChoiceStamps(updates, existing));
  // A full preference round trip may echo the default Email value. Only a
  // changed request channel proves a choice; unrelated saves keep provenance.
  if (updates.requestChannel !== undefined && updates.requestChannel !== (existing.request_channel || 'email')) {
    dbUpdates.request_channel_explicit = true;
  }
  return dbUpdates;
}

const ACCOUNT_PREF_LABELS = {
  appointmentConfirmation: 'New Appointment Confirmation',
  serviceReminder72h: '72-Hour Appointment Reminder',
  serviceReminder24h: '24-Hour Service Reminder',
  techEnRoute: 'Tech En Route Alert',
  techArrived: 'Tech Arrived Alert',
  appointmentNotifyPrimary: 'Primary Account Appointment Copies',
  autoFlipEnRoute: 'Auto En Route from GPS',
  serviceCompleted: 'Service Complete Report',
  seasonalTips: 'Seasonal Lawn Tips',
  weatherAlerts: 'Weather & Property Alerts',
  smsEnabled: 'Text Messages',
  emailEnabled: 'Email Messages',
  pushEnabled: 'App Notifications',
  billingEmail: 'Billing Recipient Email',
  billingContactName: 'Billing Contact Name',
  paymentConfirmationSms: 'Payment Confirmation Texts',
  serviceReportNotifyPrimary: 'Primary Account Service Report Copies',
  appointmentConfirmationChannel: 'New Appointment Confirmation — Delivery',
  serviceReminder72hChannel: '72-Hour Appointment Reminder — Delivery',
  serviceReminder24hChannel: '24-Hour Service Reminder — Delivery',
  enRouteChannel: 'Tech En Route Alert — Delivery',
  techArrivedChannel: 'Tech Arrived Alert — Delivery',
  serviceCompleteChannel: 'Service Complete Report — Delivery',
  invoiceChannel: 'Invoices — Delivery',
  paymentIssueChannel: 'Payment Problems — Delivery',
  requestChannel: 'Request Updates — Delivery',
  billingReminderChannel: 'Billing Reminder — Delivery',
  paymentConfirmationChannel: 'Payment Confirmation — Delivery',
  invoiceChannels: 'Invoices — Delivery',
  paymentIssueChannels: 'Payment Problems — Delivery',
  billingReminderChannels: 'Billing Reminder — Delivery',
  paymentConfirmationChannels: 'Payment Confirmation — Delivery',
};

// Preference keys whose value is a delivery channel (sms | email | both)
// rather than an on/off toggle — displayed by name in the change log.
const CHANNEL_PREF_KEYS = new Set([
  'appointmentConfirmationChannel',
  'serviceReminder72hChannel',
  'serviceReminder24hChannel',
  'enRouteChannel',
  'techArrivedChannel',
  'serviceCompleteChannel',
  'invoiceChannel',
  'paymentIssueChannel',
  'requestChannel',
  'billingReminderChannel',
  'paymentConfirmationChannel',
]);

const BILLING_ARRAY_KEYS = new Set(Object.keys(BILLING_DELIVERY_FIELDS));

const CHANNEL_DISPLAY = { sms: 'Text', email: 'Email', both: 'Text & Email', push: 'App' };

const DB_FIELD_BY_PREF = {
  appointmentConfirmation: 'appointment_confirmation',
  serviceReminder72h: 'service_reminder_72h',
  serviceReminder24h: 'service_reminder_24h',
  techEnRoute: 'tech_en_route',
  techArrived: 'tech_arrived',
  appointmentNotifyPrimary: 'appointment_notify_primary',
  autoFlipEnRoute: 'auto_flip_en_route',
  serviceCompleted: 'service_completed',
  seasonalTips: 'seasonal_tips',
  weatherAlerts: 'weather_alerts',
  smsEnabled: 'sms_enabled',
  emailEnabled: 'email_enabled',
  pushEnabled: 'push_enabled',
  billingEmail: 'billing_email',
  billingContactName: 'billing_contact_name',
  paymentConfirmationSms: 'payment_confirmation_sms',
  serviceReportNotifyPrimary: 'service_report_notify_primary',
  appointmentConfirmationChannel: 'appointment_confirmation_channel',
  serviceReminder72hChannel: 'service_reminder_72h_channel',
  serviceReminder24hChannel: 'service_reminder_24h_channel',
  enRouteChannel: 'en_route_channel',
  techArrivedChannel: 'tech_arrived_channel',
  serviceCompleteChannel: 'service_complete_channel',
  invoiceChannel: 'invoice_channel',
  paymentIssueChannel: 'payment_issue_channel',
  requestChannel: 'request_channel',
  billingReminderChannel: 'billing_channel',
  paymentConfirmationChannel: 'payment_receipt_channel',
  ...BILLING_DELIVERY_FIELDS,
};

function prefDisplayValue(key, value) {
  if (key === 'billingEmail' || key === 'billingContactName') return value || 'Not set';
  if (BILLING_ARRAY_KEYS.has(key)) {
    return (Array.isArray(value) ? value : []).map((channel) => CHANNEL_DISPLAY[channel]).filter(Boolean).join(', ');
  }
  if (CHANNEL_PREF_KEYS.has(key)) return CHANNEL_DISPLAY[channelValue(value, true)];
  return value === false ? 'Off' : 'On';
}

function preferenceChangeItems(updates = {}, before = {}, afterPrefs = {}, options = {}) {
  const items = [];
  for (const key of Object.keys(updates)) {
    if (key === 'serviceContact' || key === 'serviceContacts') continue;
    const label = ACCOUNT_PREF_LABELS[key];
    if (!label) continue;
    const dbField = DB_FIELD_BY_PREF[key];
    const oldRaw = before?.[dbField];
    let oldValue;
    if (key === 'billingEmail' || key === 'billingContactName') oldValue = oldRaw || '';
    else if (BILLING_ARRAY_KEYS.has(key)) {
      oldValue = billingChannelsPayload(before, { emailAvailable: options.emailAvailable !== false })[key];
    }
    else if (DEFAULT_BOTH_KEYS.includes(key)) {
      oldValue = resolveChannelForRow(dbField, before, { hasEmail: options.channelEmailAvailable !== false, ownerEmailEnabled: options.ownerEmailEnabled !== false, appPreferences: options.appPreferences !== false });
    }
    else if (CHANNEL_PREF_KEYS.has(key)) oldValue = channelValue(oldRaw, true);
    else oldValue = oldRaw !== false;
    const newValue = afterPrefs?.[key];
    if (prefDisplayValue(key, oldValue) === prefDisplayValue(key, newValue)) continue;
    items.push({
      key,
      label,
      oldValue: prefDisplayValue(key, oldValue),
      newValue: prefDisplayValue(key, newValue),
      scope: options.scope || 'Account',
    });
  }
  if (updates.serviceContact || updates.serviceContacts) {
    items.push({
      key: 'serviceContact',
      label: updates.serviceContacts ? 'On-location Contacts' : 'On-location Contact',
      oldValue: 'Previous contacts',
      newValue: 'Updated',
      scope: options.scope || 'Property',
    });
  }
  return items;
}

function sendAccountUpdatedForPrefs({ req, targetCustomerId, propertyLabel, items, section }) {
  if (!items.length) return;
  const summary = items.length === 1
    ? `${items[0].label} was set to ${items[0].newValue}.`
    : `${items.length} Waves account settings were updated.`;
  void AccountMembershipEmail.sendAccountUpdated({
    customerId: targetCustomerId || req.customerId,
    recipientCustomerId: req.customerId,
    actorCustomerId: req.customerId,
    changedItems: items,
    changeSummary: summary,
    accountSection: section,
    propertyLabel,
  }).catch((err) => logger.warn(`[notifications] account.updated email failed for ${req.customerId}: ${err.message}`));
}

async function ensurePrefs(customerId) {
  let prefs = await db('notification_prefs').where({ customer_id: customerId }).first();
  if (!prefs) {
    // Canonical helper: transactional defaults on, marketing-grade flags
    // NULL — an implicit row-mint must never fabricate marketing consent.
    const { createDefaultCustomerRows } = require('../services/customer-default-rows');
    await createDefaultCustomerRows(db, customerId);
    prefs = await db('notification_prefs').where({ customer_id: customerId }).first();
  }
  return prefs;
}


// The holder's own address on file, for the "Turn emails back on" flow. The app never
// releases an unsubscribe itself: it can only ask for one confirmation email to this
// address (POST /email-resubscribe below). Contacts are out.
async function holderEmailForResubscribe(customerId) {
  const row = await db('customers').where({ id: customerId }).first('email', 'first_name');
  return deliverableEmail(row?.email) ? { email: String(row.email).trim(), firstName: row.first_name || '' } : null;
}

// A contact session, or no deliverable address: the field is absent.
async function emailResubscribeField(req) {
  if (req.contactSession) return null;
  try {
    const holder = await holderEmailForResubscribe(req.customerId);
    return holder ? await require('../services/email-resubscribe').resubscribeStatus(holder.email, { dbh: db }) : null;
  } catch {
    return null; // a read problem must not fail the whole preferences screen
  }
}

async function emailBounceField(req) {
  if (req.contactSession) return null;
  try {
    const holder = await holderEmailForResubscribe(req.customerId);
    return holder ? await require('../services/email-bounce-notice').bounceStatus(holder.email, { dbh: db }) : null;
  } catch {
    return null; // fail open so preferences screen stays usable
  }
}

// GATE_APP_BACKUP_TEXTS: an alert that does not reach this customer's phone is texted. A failed read promises nothing.
async function appBackupTextsField(req, prefs) {
  if (req.contactSession || prefs.sms_enabled === false || !appPreferencesAvailable(req)) return false;
  return require('../services/messaging/app-backup-text').promisesText(req.customerId).catch(() => false);
}

// Build the account-level preferences payload: per-property toggles/contacts
// come from the current customer; delivery channels come from the account's
// primary profile.
async function loadPreferencePayload(req) {
  const prefs = await ensurePrefs(req.customerId);
  const primaryId = await resolvePrimaryProfileId(req);
  const channelPrefs = String(primaryId) === String(req.customerId) ? prefs : await ensurePrefs(primaryId);
  const accountHasEmail = await accountEmailAvailable(req.customerId, primaryId);
  const billingHasEmail = await customerEmailAvailable(req.customerId) || deliverableEmail(prefs.billing_email);
  const emailResubscribe = await emailResubscribeField(req);
  const emailBounce = await emailBounceField(req);
  const payload = {
    ...preferencePayload({
      ...prefs,
      appointment_confirmation_channel: channelPrefs.appointment_confirmation_channel,
      service_reminder_72h_channel: channelPrefs.service_reminder_72h_channel,
      service_reminder_24h_channel: channelPrefs.service_reminder_24h_channel,
      service_reminder_24h_channel_explicit: channelPrefs.service_reminder_24h_channel_explicit,
      en_route_channel: channelPrefs.en_route_channel,
      en_route_channel_explicit: channelPrefs.en_route_channel_explicit,
      tech_arrived_channel: channelPrefs.tech_arrived_channel,
      tech_arrived_channel_explicit: channelPrefs.tech_arrived_channel_explicit,
      service_complete_channel: channelPrefs.service_complete_channel,
      push_enabled: channelPrefs.push_enabled,
    }, { appPreferences: appPreferencesAvailable(req), emailAvailable: billingHasEmail, channelEmailAvailable: accountHasEmail, ownerEmailEnabled: channelPrefs.email_enabled !== false }),
    // Channels are account-level and the senders fall back to the account
    // primary's email on a secondary property (#1995 E), so the portal's
    // Email/Both offer keys on the ACCOUNT having an address — not on the
    // currently-selected property row alone.
    channelEmailAvailable: accountHasEmail,
    ...(appPreferencesAvailable(req) && appAlertsInviteLive(req.customerId) ? { visitChannelsChosen: visitChannelsChosen(prefs, channelPrefs) } : {}),
    // Never changes emailEnabled; absent unless the holder's address carries a customer unsubscribe.
    ...(emailResubscribe ? { emailResubscribe } : {}),
    ...(emailBounce ? { emailBounce } : {}),
    ...(await appBackupTextsField(req, prefs) ? { appBackupTexts: true } : {}),
  };
  return payload;
}

function deliverableEmail(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(value || '').trim());
}

// True when the current profile OR the account primary carries a
// deliverable-looking email. Fail closed (false) on a read error — a false
// here only narrows the select to SMS; it never changes a stored channel.
async function accountEmailAvailable(customerId, primaryId) {
  const ids = [...new Set([customerId, primaryId].filter(Boolean).map(String))];
  if (!ids.length) return false;
  try {
    const rows = await db('customers').whereIn('id', ids).select('id', 'email');
    const current = rows.find((r) => String(r.id) === String(customerId)) || null;
    const primary = rows.find((r) => String(r.id) === String(primaryId)) || null;
    return accountHasDeliverableEmail(current, primary);
  } catch {
    return false;
  }
}

async function customerEmailAvailable(customerId) {
  if (!customerId) return false;
  try {
    const customer = await db('customers').where({ id: customerId }).first('email');
    return deliverableEmail(customer?.email);
  } catch {
    return false;
  }
}

function billingKeysToValidate({ before, channels, updates, current, clearsBillingEmail, disabledChannels }) {
  return [...BILLING_ARRAY_KEYS].filter((key) => {
    if (!current) {
      return updates.pushEnabled === false
        && Array.isArray(before[BILLING_DELIVERY_FIELDS[key]]) && before[BILLING_DELIVERY_FIELDS[key]].includes('push');
    }
    // A legacy full-category receipt opt-out is already unavailable. Keep it
    // untouched on unrelated/global edits, but do not accept a channel edit
    // that would present any receipt method as usable.
    if (key === 'paymentConfirmationChannels' && before.payment_receipt === false) {
      return updates[key] !== undefined;
    }
    return updates[key] !== undefined
      || (clearsBillingEmail && channels[key].includes('email'))
      || (Array.isArray(before[BILLING_DELIVERY_FIELDS[key]]) && channels[key].some((channel) =>
        disabledChannels.includes(channel)
        || (key === 'paymentConfirmationChannels' && channel === 'sms' && updates.paymentConfirmationSms === false)));
  });
}

function billingCandidateStranded(candidate, appAvailable) {
  const textAvailable = candidate.prefs.sms_enabled !== false
    && Boolean(String(candidate.customer?.phone || '').trim());
  return candidate.keys.some((key) => (key === 'paymentConfirmationChannels'
    && candidate.prefs.payment_receipt === false) || !candidate.channels[key].some((channel) =>
    (channel === 'email' && candidate.emailAvailable)
    || (channel === 'sms' && textAvailable
      && (key !== 'paymentConfirmationChannels' || candidate.prefs.payment_confirmation_sms !== false))
    || (channel === 'push' && appAvailable)));
}

async function billingAvailabilityError({ req, trx, updates, propertyDbUpdates, channelDbUpdates,
  primaryId, profileIds }) {
  const ids = [...new Set(profileIds.map(String))];
  const queryIds = [...new Set([...ids, String(primaryId)])];
  const [prefsRows, customers] = await Promise.all([
    trx('notification_prefs').whereIn('customer_id', queryIds).select(),
    trx('customers').whereIn('id', ids).select('id', 'email', 'phone'),
  ]);
  const prefsById = new Map(prefsRows.map((row) => [String(row.customer_id), row]));
  const customerById = new Map(customers.map((row) => [String(row.id), row]));
  const primaryPrefs = { ...(prefsById.get(String(primaryId)) || {}), ...channelDbUpdates };
  // Turning email off never strands a billing category: payment emails are
  // not governed by the portal-wide email switch (owner ruling 2026-09-26).
  const disabledChannels = [['smsEnabled', 'sms'], ['pushEnabled', 'push']]
    .filter(([key]) => updates[key] === false).map(([, channel]) => channel);
  const candidates = [];

  for (const id of ids) {
    const before = prefsById.get(id) || {};
    const current = id === String(req.customerId);
    const prefs = { ...before, ...(current ? propertyDbUpdates : {}),
      push_enabled: primaryPrefs.push_enabled };
    const customer = customerById.get(id);
    const emailAvailable = deliverableEmail(customer?.email) || deliverableEmail(prefs.billing_email);
    const channels = billingChannelsPayload(prefs, { emailAvailable });
    const beforeEmailAvailable = deliverableEmail(customer?.email) || deliverableEmail(before.billing_email);
    const beforeChannels = billingChannelsPayload(before, { emailAvailable: beforeEmailAvailable });
    const adds = (channel) => current && [...BILLING_ARRAY_KEYS].some((key) => (
      Array.isArray(updates[key]) && updates[key].includes(channel) && !beforeChannels[key].includes(channel)
    ));
    const clearsBillingEmail = current && updates.billingEmail !== undefined && !emailAvailable;
    const keys = billingKeysToValidate({ before, channels, updates, current, clearsBillingEmail, disabledChannels });
    if (keys.length) candidates.push({ prefs, customer, emailAvailable, channels, keys, clearsBillingEmail,
      addsEmail: adds('email'), addsPush: adds('push') });
  }

  if (candidates.some(({ addsEmail, emailAvailable }) => addsEmail && !emailAvailable)) {
    return 'Add a billing email before choosing Email.';
  }
  const needsApp = candidates.some(({ channels, keys, addsPush }) => addsPush
    || keys.some((key) => channels[key].includes('push')));
  const appStatus = gateEnvValue('GATE_CUSTOMER_APP_NOTIFICATIONS') && needsApp
    ? await require('../services/push-notifications').customerStatus(req.customerId, trx) : null;
  const appAvailable = appStatus?.fresh === true && primaryPrefs.push_enabled !== false
    && (updates.pushEnabled === true || appStatus.enabled);
  if (candidates.some(({ addsPush }) => addsPush) && !appAvailable) {
    return 'Connect the app and enable notifications before choosing App.';
  }
  for (const candidate of candidates) {
    if (billingCandidateStranded(candidate, appAvailable)) return candidate.clearsBillingEmail
      ? 'Choose Text or App for every billing notification before removing the billing email.'
      : 'Choose at least one available delivery method for each billing notification.';
  }
  return null;
}

// =========================================================================
// GET /api/notifications/preferences — Get current notification prefs
// =========================================================================
router.get('/preferences', async (req, res, next) => {
  try {
    res.json(await loadPreferencePayload(req));
  } catch (err) {
    next(err);
  }
});

// =========================================================================
// POST /api/notifications/email-resubscribe
// The account holder asks for ONE "Turn Waves emails back on?" email to their own
// address on file. Only a click on its button (public-email-resubscribe.js) undoes
// the unsubscribe. Answers { state: 'not_paused' | 'sent' | 'failed' }; 'sent' carries
// maskedEmail and sentAt. At most one email per address per 24 h.
// =========================================================================
const emailResubscribeLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 6,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.customerId || req.ip,
  message: { error: 'Too many requests. Try again in a few minutes.' },
});

router.post('/email-resubscribe', (req, res, next) => {
  if (req.contactSession) return res.status(403).json({ error: 'Account holders only', code: 'HOLDER_SESSION_ONLY' });
  return next();
}, emailResubscribeLimiter, async (req, res, next) => {
  try {
    const holder = await holderEmailForResubscribe(req.customerId);
    if (!holder) return res.json({ state: 'not_paused' });
    return res.json(await require('../services/email-resubscribe').requestResubscribeEmail({
      customerId: req.customerId, email: holder.email, firstName: holder.firstName,
    }, { dbh: db }));
  } catch (err) {
    // A database error carries the SQL with the address binding, and the shared error
    // middleware logs message and stack: log the error word only and answer here.
    logger.error(`[email-resubscribe] request failed (${require('../services/email-resubscribe').errorWord(err)})`);
    return res.status(500).json({ state: 'failed' });
  }
});

// App property scope (PR 3): under GATE_APP_PROPERTY_SCOPE the card lists
// every SAVED property (the same entries as GET /auth/properties?scope=saved,
// `id` = the entry key so the page's selection matches). A primary property
// answers its profile's notification_prefs row — byte-for-byte today's
// payload; a NON-primary one answers its own toggles (property_notification_
// prefs where chosen, the ruling-R1 default otherwise). On-location contacts
// stay per PROFILE (ruling R2 pending) and are repeated on every entry with
// `contactsShared: true`.
async function savedPropertyPreferences(req) {
  const { properties: entries } = await accountSavedProperties(req);
  if (!entries.some((e) => e.propertyId)) return null; // profile-shaped: today's list
  const profileIds = [...new Set(entries.map((e) => String(e.customerId)))];
  const rawProfiles = await db('customers')
    .whereIn('id', profileIds)
    .select(
      'id', 'phone', 'account_id', 'is_primary_profile', 'contact_role',
      'service_preferences', 'service_contacts_consent_at',
      ...SERVICE_CONTACT_COLUMNS,
    );
  const profiles = await require('../services/contact-access-grants').hydrateProfilesForContactAccess(rawProfiles);
  const profileById = new Map(profiles.map((p) => [String(p.id), p]));
  const prefsRows = await db('notification_prefs').whereIn('customer_id', profileIds).select('customer_id', ...PREF_SELECT);
  const prefsByProfile = new Map(prefsRows.map((row) => [String(row.customer_id), row]));
  for (const id of profileIds) {
    if (!prefsByProfile.has(id)) prefsByProfile.set(id, await ensurePrefs(id));
  }
  const propertyIds = entries.map((e) => e.propertyId).filter(Boolean);
  const propertyRows = propertyIds.length
    ? await db('property_notification_prefs').whereIn('property_id', propertyIds).select('property_id', ...PropertyTexts.PROPERTY_PREF_COLUMNS)
    : [];
  const rowByProperty = new Map(propertyRows.map((row) => [String(row.property_id), row]));
  return entries.map((entry) => {
    const profile = profileById.get(String(entry.customerId)) || {};
    const customerPrefs = prefsByProfile.get(String(entry.customerId)) || {};
    const secondary = !!entry.propertyId && entry.isPrimaryProperty !== true;
    const row = secondary ? rowByProperty.get(String(entry.propertyId)) || null : null;
    const prefsRow = secondary
      ? { ...customerPrefs, ...PropertyTexts.effectivePropertyToggles(entry, row, customerPrefs) }
      : customerPrefs;
    const chosen = {};
    if (secondary) {
      for (const col of PropertyTexts.PROPERTY_PREF_COLUMNS) chosen[PREF_COLUMN_TO_KEY[col]] = !!(row && typeof row[col] === 'boolean');
    }
    return {
      id: entry.key,
      key: entry.key,
      customerId: entry.customerId,
      propertyId: entry.propertyId,
      isPrimaryProfile: entry.isPrimaryProfile,
      isPrimaryProperty: entry.isPrimaryProperty,
      profileLabel: entry.profileLabel,
      label: entry.label,
      relationship: entry.relationship,
      quietByDefault: secondary && PropertyTexts.isQuietRelationship(entry.relationship),
      address: entry.address,
      preferences: preferencePayload(prefsRow, { includeChannels: false }),
      // Which toggles this property has CHOSEN (vs inheriting the default).
      ...(secondary ? { chosen } : {}),
      contactsShared: true,
      serviceContact: serviceContactPayload({
        name: profile.service_contact_name,
        phone: profile.service_contact_phone,
        email: profile.service_contact_email,
      }),
      serviceContacts: serviceContactsPayload(profile),
      maxServiceContacts: MAX_SERVICE_CONTACTS,
    };
  });
}

// The six property-owned columns, keyed both ways from the one field map the
// profile path already uses (DB_FIELD_BY_PREF) — no second spelling.
const PREF_KEY_TO_COLUMN = Object.fromEntries(
  Object.entries(DB_FIELD_BY_PREF).filter(([, col]) => PropertyTexts.PROPERTY_PREF_COLUMNS.includes(col)),
);
const PREF_COLUMN_TO_KEY = Object.fromEntries(Object.entries(PREF_KEY_TO_COLUMN).map(([key, col]) => [col, key]));

// =========================================================================
// Contact session (GATE_CONTACT_LOGIN): the on-location contact's OWN
// notification choices — the six purposes the account texts contacts about,
// each with a delivery choice, plus text / email master switches. Effective
// values overlay the contact's row on the account's: a purpose the holder
// turned off account-wide reads as off and LOCKED (the contact cannot turn it
// back on — choices only narrow). Only a contact session reaches these; the
// holder manages contacts through /property-preferences.
// =========================================================================
const {
  CONTACT_PREF_KEY_BY_COLUMN, CONTACT_CHANNEL_KEY_BY_COLUMN, CONTACT_CHANNEL_VALUES,
} = require('../services/contact-notification-prefs');

// A contact's email on file is per NUMBER, across every slot carrying it
// (codex #6363 r19 P2): the holder may store the same phone twice with the
// address on only one slot, and the choices row is keyed by phone — the same
// rule pruneContactNotificationPrefs applies. The address, '' when none.
function contactEmailOnFile(customer, phoneKey) {
  const { getServiceContactSlots, phoneKeyOf } = require('../services/customer-contact');
  const slot = getServiceContactSlots(customer)
    .find((s) => s.phone && phoneKeyOf(s.phone) === phoneKey && String(s.email || '').trim());
  return slot ? String(slot.email).trim() : '';
}

// The account row a contact's choices overlay — and the lock on each purpose
// — is the row the SENDERS read for the contact's house (codex #6363 r30 P2):
// the customer row, unless property texts are enforced and the house the
// contact is scoped to (contact-session-projection contactRecordScope: the
// active primary, else the active row standing in for a retired primary) is a
// NON-primary saved property — then that property's chosen appointment
// toggles over the ruling-R1 default (property-notification-prefs.js
// effectivePropertyToggles), exactly as resolveAppointmentPrefs overlays them
// for a visit stamped to it. Shadow mode and the primary keep the customer
// row, as the senders do. A failed property read throws (the senders hold
// under enforcement too) rather than showing the wrong locks.
async function contactAccountPrefsRow(req, dbh = db) {
  const accountRow = await dbh('notification_prefs').where({ customer_id: req.customerId }).first().catch(() => null);
  if (!PropertyTexts.propertyTextsEnforced()) return accountRow;
  // The scope reads ride the caller's transaction (the PUT's comms lock), not
  // a second pool connection (codex r33 P2).
  const scope = await require('../services/contact-session-projection').contactRecordScope(req, dbh);
  const property = scope && scope.property;
  if (!property || property.is_primary === true) return accountRow;
  const row = await dbh('property_notification_prefs').where({ property_id: property.id }).first(...PropertyTexts.PROPERTY_PREF_COLUMNS);
  return { ...(accountRow || {}), ...PropertyTexts.effectivePropertyToggles(property, row, accountRow || {}) };
}

async function contactPreferencePayload(req) {
  const ContactPrefs = require('../services/contact-notification-prefs');
  const contact = req.contactSession;
  const [accountRow, own, optin] = await Promise.all([
    contactAccountPrefsRow(req),
    ContactPrefs.getContactPrefRow(req.customerId, contact.phone),
    db('recipient_optin').where({ customer_id: req.customerId, phone_key: contact.phoneKey }).first('status').catch(() => null),
  ]);
  const emailOnFile = contactEmailOnFile(req.customer, contact.phoneKey);
  const { preferences, accountOff } = ContactPrefs.effectiveContactPreferences(accountRow, own, { emailAvailable: !!emailOnFile });
  // The report rule (customer-contact.js serviceReportWithheldFromSlot) decides
  // whether this contact ever gets the visit's findings; the card says so
  // instead of offering a report toggle that would never fire.
  const reportsWithheld = await require('../services/contact-session-projection').contactSessionReportsWithheld(req);
  return {
    contact: { name: contact.name || '', phone: contact.phone, email: emailOnFile, slot: contact.slot },
    preferences,
    accountOff,
    emailAvailable: !!emailOnFile,
    reportsWithheld,
    consentAttestedAt: own?.consent_attested_at || null,
    smsOptin: optin?.status || 'none',
    consentVersion: SERVICE_CONTACT_CONSENT_VERSION,
  };
}

router.get('/contact-preferences', async (req, res, next) => {
  try {
    if (!req.contactSession) return res.status(403).json({ error: 'Contact sessions only', code: 'CONTACT_SESSION_ONLY' });
    res.json(await contactPreferencePayload(req));
  } catch (err) {
    next(err);
  }
});

router.put('/contact-preferences', async (req, res, next) => {
  try {
    if (!req.contactSession) return res.status(403).json({ error: 'Contact sessions only', code: 'CONTACT_SESSION_ONLY' });
    const contact = req.contactSession;
    const schema = Joi.object({
      ...Object.fromEntries(Object.values(CONTACT_PREF_KEY_BY_COLUMN).map((key) => [key, Joi.boolean()])),
      ...Object.fromEntries(Object.values(CONTACT_CHANNEL_KEY_BY_COLUMN).map((key) => [key, Joi.string().valid(...CONTACT_CHANNEL_VALUES)])),
      smsEnabled: Joi.boolean(),
      emailEnabled: Joi.boolean(),
      // The contact's own attestation that they agree to receive service
      // texts at this number (SERVICE_CONTACT_CONSENT_VERSION). Owner ruling
      // 2026-10-20: stands in for the YES reply on a pending or undelivered
      // opt-in ask only — never over a STOP.
      consentAttested: Joi.boolean(),
    }).min(1);
    const updates = await schema.validateAsync(req.body || {});
    const ContactPrefs = require('../services/contact-notification-prefs');
    const patch = ContactPrefs.contactPrefPatchFromBody(updates);
    // An email choice needs an address on file for this contact — otherwise
    // "email only" silently means nothing arrives. Decided against the slot
    // as it stands under the row lock below (codex r11 P2), not the
    // session's snapshot: a holder who removed the address since must not
    // have an email-only choice restored right behind their save.
    const asksEmailOnly = Object.keys(CONTACT_CHANNEL_KEY_BY_COLUMN).some((col) => patch[col] === 'email');
    // Turning texts on (any text-capable choice) requires the attestation
    // when none is on file yet — the same consent rail as the holder's save.
    // Only a save that OPENS a text path (a purpose that will now text this
    // contact) needs the attestation; email-only choices and purposes the
    // holder turned off never do.
    if (updates.consentAttested === true) patch.consent_attested_at = new Date();

    const outcome = await withCustomerCommsLock(db, req.customerId, async (trx) => {
      // An attestation confirms this phone's ask and runs the consent
      // follow-up (onRecipientConfirmed), which locks the row of EVERY
      // customer the phone has a confirmed row on. Lock order as
      // markRecipientOptin (#5467): all of those customers rows first, in
      // id order, this row among them — BEFORE this row's own lock below,
      // so two contacts attesting the same phone on two accounts (or an
      // attestation and a YES webhook) never hold one each and wait on the
      // other (codex #6363 r6 P2).
      if (updates.consentAttested === true) {
        const sharedIds = (await trx('recipient_optin').where({ phone_key: contact.phoneKey }).whereNotNull('customer_id').select('customer_id'))
          .map((r) => String(r.customer_id));
        const lockIds = [...new Set([String(req.customerId), ...sharedIds])].sort();
        await trx('customers').whereIn('id', lockIds).orderBy('id').forUpdate().select('id');
      }
      // The session's slot is re-read under the row lock: a holder who
      // removed or replaced this number since the token was checked must
      // not have the pruned row (and its attestation) recreated here, nor
      // the old phone's pending ask confirmed (codex #6363 r3 P2).
      const live = await trx('customers').where({ id: req.customerId }).forUpdate().first();
      const liveSlot = require('../services/customer-contact').findServiceContactSlotByPhoneKey(live, contact.phoneKey);
      if (!liveSlot) return 'removed';
      if (asksEmailOnly && !contactEmailOnFile(live, contact.phoneKey)) return 'email_unavailable';
      // The consent decision reads its inputs under the same lock (codex r4
      // P2): a holder enabling a purpose between an unlocked read and this
      // write must not let a text path open without the attestation.
      const [existing, accountRow] = await Promise.all([
        ContactPrefs.getContactPrefRow(req.customerId, contact.phone, { dbh: trx }),
        contactAccountPrefsRow(req, trx),
      ]);
      const enablesTexts = ContactPrefs.textPathsOpened(accountRow, existing, patch);
      if (enablesTexts && updates.consentAttested !== true && !existing?.consent_attested_at) return 'consent_required';
      await ContactPrefs.upsertContactNotificationPrefs(trx, req.customerId, contact.phone, patch);
      if (updates.consentAttested !== true) return 'saved';
      // The in-app attestation confirms THIS customer's pending or
      // undelivered ask for this phone. ask_failed included (the ask never
      // reached them, but they have now agreed in the app); declined (STOP)
      // left alone — carrier START is the only way back. The customers rows
      // the follow-up touches are already held (above, in id order).
      const { onRecipientConfirmed } = require('../services/recipient-optin');
      const confirmed = await trx('recipient_optin')
        .where({ customer_id: req.customerId, phone_key: contact.phoneKey })
        .whereIn('status', ['pending', 'ask_failed'])
        .update({ status: 'confirmed', confirmed_at: new Date(), updated_at: new Date() })
        .catch((err) => { if (err && err.code === '42P01') return 0; throw err; });
      if (confirmed) await onRecipientConfirmed(contact.phoneKey, { dbh: trx });
      return 'saved';
    });
    if (outcome === 'removed') {
      return res.status(401).json({ error: 'This number is no longer a contact on this account.', code: 'CONTACT_REMOVED' });
    }
    if (outcome === 'email_unavailable') {
      return res.status(400).json({ error: 'Add an email address with the account holder before choosing email delivery.', code: 'EMAIL_UNAVAILABLE' });
    }
    if (outcome === 'consent_required') {
      return res.status(400).json({ error: 'Please confirm the text-message consent statement to receive texts at this number.', code: 'CONSENT_REQUIRED' });
    }

    logger.info(`Contact notification prefs updated for ${req.customerId} (slot ${contact.slot}): ${JSON.stringify({ fields: Object.keys(updates).sort() })}`);
    res.json({ success: true, ...(await contactPreferencePayload(req)) });
  } catch (err) {
    next(err);
  }
});

router.get('/property-preferences', async (req, res, next) => {
  try {
    // Shadow mode (GATE_APP_PROPERTY_TEXTS off): the sends still follow the
    // customer row, so the card must keep showing — and editing — that row
    // (today's per-profile card). Per-property controls appear only once
    // they are enforced (GitHub codex #4299 r1 P1).
    if (PropertyTexts.propertyTextsEnforced()) {
      const saved = await savedPropertyPreferences(req);
      if (saved) return res.json({ properties: saved, ...require('../services/contact-access-grants').fullAccessPreferenceMeta() });
    }
    const ids = await accountPropertyIds(req);
    const rawProperties = await db('customers')
      .whereIn('id', ids)
      .select(
        'id', 'profile_label', 'address_line1', 'city', 'state', 'zip', 'is_primary_profile',
        'phone', 'account_id', 'contact_role', 'service_preferences', 'service_contacts_consent_at',
        ...SERVICE_CONTACT_COLUMNS
      )
      .orderBy('is_primary_profile', 'desc')
      .orderBy('profile_label', 'asc');
    const properties = await require('../services/contact-access-grants').hydrateProfilesForContactAccess(rawProperties);

    const prefsRows = await db('notification_prefs').whereIn('customer_id', ids).select('customer_id', ...PREF_SELECT);
    const byCustomerId = new Map(prefsRows.map(row => [String(row.customer_id), row]));

    for (const id of ids) {
      if (!byCustomerId.has(String(id))) {
        byCustomerId.set(String(id), await ensurePrefs(id));
      }
    }

    res.json({
      properties: properties.map((p) => ({
        id: p.id,
        profileLabel: p.profile_label || (p.is_primary_profile ? 'Primary' : 'Service property'),
        address: {
          line1: p.address_line1,
          city: p.city,
          state: p.state,
          zip: p.zip,
        },
        preferences: preferencePayload(byCustomerId.get(String(p.id)) || {}, { includeChannels: false }),
        // Legacy single-contact shape (slot 1) — kept for older clients.
        serviceContact: serviceContactPayload({
          name: p.service_contact_name,
          phone: p.service_contact_phone,
          email: p.service_contact_email,
        }),
        serviceContacts: serviceContactsPayload(p),
        maxServiceContacts: MAX_SERVICE_CONTACTS,
      })),
      ...require('../services/contact-access-grants').fullAccessPreferenceMeta(),
    });
  } catch (err) {
    next(err);
  }
});

// =========================================================================
// PUT /api/notifications/preferences — Update notification prefs
// =========================================================================
router.put('/preferences', async (req, res, next) => {
  try {
    const schema = Joi.object({
      appointmentConfirmation: Joi.boolean(),
      serviceReminder72h: Joi.boolean(),
      serviceReminder24h: Joi.boolean(),
      techEnRoute: Joi.boolean(),
      techArrived: Joi.boolean(),
      appointmentNotifyPrimary: Joi.boolean(),
      autoFlipEnRoute: Joi.boolean(),
      serviceCompleted: Joi.boolean(),
      // Tolerated + DISCARDED: the billing_reminder opt-out is removed
      // (owner ruling 2026-08-01), but a customer holding a cached portal
      // bundle still sends this key, and Joi rejects unknown keys — which
      // would fail their ENTIRE prefs save until they refresh. Safe to
      // delete after a deploy cycle.
      billingReminder: Joi.boolean().strip(),
      seasonalTips: Joi.boolean(),
      weatherAlerts: Joi.boolean(),
      smsEnabled: Joi.boolean(),
      emailEnabled: Joi.boolean(),
      pushEnabled: Joi.boolean(),
      billingEmail: Joi.string().trim().email().max(200).allow('', null),
      billingContactName: Joi.string().trim().max(120).allow('', null),
      paymentConfirmationSms: Joi.boolean(),
      serviceReportNotifyPrimary: Joi.boolean(),
      appointmentConfirmationChannel: Joi.string().valid(...CHANNEL_VALUES, 'push'),
      serviceReminder72hChannel: Joi.string().valid(...CHANNEL_VALUES, 'push'),
      serviceReminder24hChannel: Joi.string().valid(...CHANNEL_VALUES, 'push'),
      enRouteChannel: Joi.string().valid(...CHANNEL_VALUES, 'push'),
      techArrivedChannel: Joi.string().valid(...CHANNEL_VALUES, 'push'),
      serviceCompleteChannel: Joi.string().valid('sms', 'push'),
      invoiceChannel: Joi.string().valid('sms', 'push'),
      paymentIssueChannel: Joi.string().valid('sms', 'push'),
      requestChannel: Joi.string().valid('email', 'push'),
      billingReminderChannel: Joi.string().valid(...CHANNEL_VALUES),
      paymentConfirmationChannel: Joi.string().valid(...CHANNEL_VALUES, 'push'),
      paymentConfirmationChannelEdited: Joi.boolean(),
      invoiceChannels: Joi.array().items(Joi.string().valid('email', 'sms', 'push')).min(1).max(3).unique(),
      paymentIssueChannels: Joi.array().items(Joi.string().valid('email', 'sms', 'push')).min(1).max(3).unique(),
      billingReminderChannels: Joi.array().items(Joi.string().valid('email', 'sms', 'push')).min(1).max(3).unique(),
      paymentConfirmationChannels: Joi.array().items(Joi.string().valid('email', 'sms', 'push')).min(1).max(3).unique(),
    }).min(1);

    const updates = await schema.validateAsync(req.body);
    const appPreferences = appPreferencesAvailable(req);
    const hasBillingArrayUpdates = [...BILLING_ARRAY_KEYS].some((key) => updates[key] !== undefined);
    if (hasBillingArrayUpdates && !gateEnvValue('GATE_BILLING_NOTIFICATION_CHANNELS')) {
      return res.status(400).json({ error: 'Billing notification channel choices are not available.' });
    }
    if (!appPreferences && (updates.pushEnabled !== undefined || updates.serviceCompleteChannel !== undefined
      || [...APP_CHANNEL_KEYS].some((key) => updates[key] === 'push')
      || [...BILLING_ARRAY_KEYS].some((key) => updates[key]?.includes('push')))) {
      return res.status(400).json({ error: 'Refresh the app to manage app notifications.' });
    }

    const existing = await ensurePrefs(req.customerId);
    dropLegacyReceiptAppEcho(updates);
    const allDbUpdates = notificationPrefsDbUpdates(updates, existing || {});

    // Delivery channels are account-level — persist them on the primary profile
    // so the choice is honored no matter which property the customer is viewing.
    // Everything else stays per-property on the current customer row.
    const channelDbUpdates = {};
    const propertyDbUpdates = {};
    for (const [col, val] of Object.entries(allDbUpdates)) {
      (CHANNEL_DB_COLUMNS.includes(col) ? channelDbUpdates : propertyDbUpdates)[col] = val;
    }

    // Capture the primary profile's prior channel state before writing.
    const disabledBillingChannels = [['emailEnabled', 'email'], ['smsEnabled', 'sms'], ['pushEnabled', 'push']]
      .filter(([key]) => updates[key] === false).map(([, channel]) => channel);
    const disablesBillingDelivery = disabledBillingChannels.length || updates.paymentConfirmationSms === false;
    const primaryId = (Object.keys(channelDbUpdates).length || hasBillingArrayUpdates || updates.billingEmail !== undefined || disablesBillingDelivery)
      ? await resolvePrimaryProfileId(req, db, { onError: 'throw' })
      : req.customerId;
    const existingPrimary = String(primaryId) === String(req.customerId) ? existing : await ensurePrefs(primaryId);

    const checksBillingEmail = hasBillingArrayUpdates || updates.billingEmail !== undefined || disablesBillingDelivery;
    let auditBefore = {};
    let previousBillingEmailAvailable = true;
    // Older native builds render an unknown channel as Text and may echo it
    // when saving another setting. Their saves must not erase an App choice.
    // The same rule applies while the new UI gate is off during rollback.
    if (!appPreferences) {
      for (const [key, col] of Object.entries(DB_FIELD_BY_PREF)) {
        if (!APP_CHANNEL_KEYS.has(key)) continue;
        const owner = CHANNEL_DB_COLUMNS.includes(col) ? existingPrimary : existing;
        if (owner?.[col] === 'push') {
          delete channelDbUpdates[col];
          delete propertyDbUpdates[col];
          if (key === 'requestChannel') delete propertyDbUpdates.request_channel_explicit;
          delete updates[key];
        }
      }
    }
    if ([...APP_CHANNEL_KEYS].some((key) => updates[key] === 'push'
      && (CHANNEL_DB_COLUMNS.includes(DB_FIELD_BY_PREF[key]) ? existingPrimary : existing)?.[DB_FIELD_BY_PREF[key]] !== 'push')) {
      const status = await require('../services/push-notifications').customerStatus(req.customerId);
      if (!status.fresh || updates.pushEnabled === false || (updates.pushEnabled !== true && !status.enabled)) {
        return res.status(409).json({ error: 'Connect the app and enable notifications before choosing App.' });
      }
    }

    let billingDeliveryError;
    await db.transaction(async (trx) => {
      for (const id of [...new Set([req.customerId, primaryId])].sort()) await lockCustomerComms(trx, id);
      // Row before key, like every other notification_prefs writer in this
      // file: lock the preference row(s) this save is about to update
      // BEFORE requesting the address key. retrySummaryThroughHandoff and
      // commitRecoveryOnDelivery both lock a preference row first and take
      // the address key second — taking the key first here would let this
      // transaction wait on a preference row while one of those waits on
      // this transaction's key, a deadlock either side can lose.
      const billingProfileIds = checksBillingEmail && updates.pushEnabled === false
        ? await accountPropertyIds(req, trx) : [req.customerId];
      const prefRowIds = [
        ...(Object.keys(propertyDbUpdates).length ? [req.customerId] : []),
        ...(Object.keys(channelDbUpdates).length ? [primaryId] : []),
        ...(checksBillingEmail ? [primaryId, ...billingProfileIds] : []),
      ];
      const lockedPrefs = new Map();
      for (const id of [...new Set(prefRowIds)].sort()) {
        const row = await trx('notification_prefs').where({ customer_id: id }).forUpdate().first();
        if (row) lockedPrefs.set(String(id), row);
      }
      const lockedExisting = lockedPrefs.get(String(req.customerId)) || existing || {};
      const lockedPrimary = lockedPrefs.get(String(primaryId)) || existingPrimary || {};
      auditBefore = { ...lockedExisting, __ownerEmailEnabled: lockedPrimary.email_enabled !== false };
      for (const col of CHANNEL_DB_COLUMNS) auditBefore[col] = lockedPrimary[col];
      stripPromotedEchoes(updates, channelDbUpdates, auditBefore);
      if (checksBillingEmail) {
        const lockedCustomer = await trx('customers').where({ id: req.customerId }).first('email');
        previousBillingEmailAvailable = deliverableEmail(lockedCustomer?.email)
          || deliverableEmail(lockedExisting.billing_email);
        billingDeliveryError = await billingAvailabilityError({ req, trx, updates, propertyDbUpdates,
          channelDbUpdates, primaryId, profileIds: billingProfileIds });
        if (billingDeliveryError) return;
      }
      // A billing address assigned here takes the address key after the row
      // locks, like every customer address writer: a bearer-link handoff
      // that read the address as unowned commits before this claim or
      // re-judges ownership after it.
      await require('../utils/customer-comms-lock').lockAssignedCustomerEmails(trx, { ...propertyDbUpdates, ...channelDbUpdates });
      if (Object.keys(propertyDbUpdates).length) {
        await trx('notification_prefs').where({ customer_id: req.customerId })
          .update({ ...propertyDbUpdates, updated_at: new Date() });
        if (propertyDbUpdates.appointment_notify_primary !== undefined) {
          await require('../services/recipient-optin').noteHolderSetNotifyPrimary(trx, req.customerId);
        }
      }
      if (Object.keys(channelDbUpdates).length) {
        await trx('notification_prefs').where({ customer_id: primaryId })
          .update({ ...channelDbUpdates, updated_at: new Date() });
      }
    });
    if (billingDeliveryError) return res.status(409).json({ error: billingDeliveryError });

    logger.info(`Notification prefs updated for ${req.customerId}: ${JSON.stringify({
      fields: Object.keys(updates).sort(),
    })}`);

    const payload = await loadPreferencePayload(req);

    // Change log: non-channel fields compare against the current customer's prior
    // row; channel fields against the primary profile's prior row.
    sendAccountUpdatedForPrefs({
      req,
      targetCustomerId: req.customerId,
      items: preferenceChangeItems(updates, auditBefore, payload, { scope: 'Account', emailAvailable: previousBillingEmailAvailable, channelEmailAvailable: payload.channelEmailAvailable, appPreferences }),
      section: 'Notification preferences',
    });

    res.json({
      success: true,
      preferences: payload,
    });
  } catch (err) {
    next(err);
  }
});

// People a caller named for the visit texts (owner 2026-11-24 PM, 2026-11-27 "yes"): the account holder sees them per
// profile, can stop or restart each one, and can give one app access by moving them into an on-location contact
// (the client fills the contacts editor; the existing save and its consent tick do the rest). Holder only: a contact
// session never reaches these routes (CONTACT_SESSION_ROUTES) and is refused here as well.
async function reminderContactProfile(req, res) {
  if (req.contactSession) {
    res.status(403).json({ error: 'Account holder only', code: 'ACCOUNT_HOLDER_ONLY' });
    return null;
  }
  if (!(await profileOnAccount(req, req.params.customerId))) {
    res.status(403).json({ error: 'Property is not available for this account' });
    return null;
  }
  return req.params.customerId;
}

// The profile is an active, undeleted row whose OWN account is the signed-in account (COALESCE(account_id, id)), not
// only a row whose id equals the account id: a primary profile moved to another account is refused. `lock`: take the
// customers row lock (the lock a merge takes) in the caller's transaction; 'share' takes a shared lock (for a read).
async function profileOnAccount(req, customerId, { conn = db, lock = false } = {}) {
  const accountId = req.accountId || req.customer?.account_id || req.customerId;
  const selfId = req.customerId;
  if (!accountId || !customerId || !selfId) return false;
  // Both rows, in id order (a stable lock order): the target profile, and the signed-in profile itself, which must
  // still be on the account the session names (a profile moved away after sign-in reaches nothing).
  const key = (v) => String(v).toLowerCase();
  const ids = [...new Set([key(customerId), key(selfId)])].sort();
  const q = conn('customers').whereIn('id', ids).orderBy('id', 'asc');
  if (lock === 'share') q.forShare(); else if (lock) q.forUpdate();
  const rows = await q.select('id', 'account_id', 'active', 'deleted_at');
  const byId = new Map(rows.map((r) => [key(r.id), r]));
  // Both rows active, undeleted and on the session's account (staff turning off the signed-in profile ends its reach).
  const onAccount = (r) => !!r && r.active === true && !r.deleted_at && key(r.account_id ?? r.owner_account ?? r.id) === key(accountId);
  return onAccount(byId.get(key(customerId))) && onAccount(byId.get(key(selfId)));
}

const UUID_PARAM = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Both ids are uuids (a bad one is a 400, never a database error).
function reminderParamsValid(params) {
  return UUID_PARAM.test(String(params.customerId || '')) && (params.reminderId === undefined || UUID_PARAM.test(String(params.reminderId)));
}

router.get('/reminder-contacts/:customerId', async (req, res, next) => {
  try {
    if (!reminderParamsValid(req.params)) return res.status(400).json({ error: 'Invalid request' });
    const customerId = await reminderContactProfile(req, res);
    if (!customerId) return undefined;
    const VisitRecipient = require('../services/call-visit-recipient');
    // The list is read in one transaction under a shared lock on the profile row, after the account is checked again
    // there: a profile moved to another account meanwhile never shows its people to the former account.
    const list = await db.transaction(async (trx) => {
      if (!(await profileOnAccount(req, customerId, { conn: trx, lock: 'share' }))) return null;
      return VisitRecipient.listReminderContacts(customerId, { conn: trx });
    });
    if (!list) return res.status(403).json({ error: 'Property is not available for this account' });
    res.json({ reminderContacts: list });
  } catch (err) {
    next(err);
  }
  return undefined;
});

// Stop or restart one person's visit texts (literal paths, so the public-route scanner can prove each one).
function reminderStopHandler(stopped) {
  return async (req, res, next) => {
    try {
      if (!reminderParamsValid(req.params)) return res.status(400).json({ error: 'Invalid request' });
      const customerId = await reminderContactProfile(req, res);
      if (!customerId) return undefined;
      const VisitRecipient = require('../services/call-visit-recipient');
      // The write runs under the profile's customers row lock (the lock a merge takes), after the account is checked
      // again in the same transaction: a merge that retires the profile meanwhile cannot let this write reach the
      // account that took it over.
      const entry = await db.transaction(async (trx) => {
        if (!(await profileOnAccount(req, customerId, { conn: trx, lock: true }))) return 'gone';
        return VisitRecipient.setReminderContactStopped({ customerId, id: req.params.reminderId, stopped, by: 'customer', conn: trx });
      });
      if (entry === 'gone') return res.status(403).json({ error: 'Property is not available for this account' });
      if (!entry) return res.status(404).json({ error: 'Not found' });
      res.json({ reminderContact: entry });
    } catch (err) {
        next(err);
    }
    return undefined;
  };
}
router.post('/reminder-contacts/:customerId/:reminderId/stop', reminderStopHandler(true));
router.post('/reminder-contacts/:customerId/:reminderId/restart', reminderStopHandler(false));

async function savedContactsResponse(lockedBefore, slotUpdates, consentUpdates, loginPrefs, contacts) {
  if (!require('../config/feature-gates').contactFullAccessLive?.()) return contacts.map(serviceContactPayload);
  const merged = { ...lockedBefore, ...slotUpdates, ...consentUpdates, ...(loginPrefs ? { service_preferences: loginPrefs } : {}) };
  const hydrated = await require('../services/contact-access-grants').hydrateCustomerForContactAccess(merged);
  return serviceContactsPayload(hydrated);
}

function propertyPrefsPutSchema() {
  return Joi.object({
    // App property scope (PR 3): the SAVED property these toggles are for.
    // Omitted, or the profile's primary property = the profile row below.
    propertyId: Joi.string().guid({ version: 'uuidv4' }).allow(null),
    appointmentConfirmation: Joi.boolean(),
    serviceReminder72h: Joi.boolean(),
    serviceReminder24h: Joi.boolean(),
    techEnRoute: Joi.boolean(),
    techArrived: Joi.boolean(),
    appointmentNotifyPrimary: Joi.boolean(),
    serviceContact: Joi.object({
      firstName: Joi.string().trim().max(50).allow('', null),
      lastName: Joi.string().trim().max(50).allow('', null),
      phone: Joi.string().trim().max(20).allow('', null),
      email: Joi.string().trim().email().max(150).allow('', null),
    }),
    serviceContacts: Joi.array().max(MAX_SERVICE_CONTACTS).items(Joi.object({
      firstName: Joi.string().trim().max(50).allow('', null),
      lastName: Joi.string().trim().max(50).allow('', null),
      phone: Joi.string().trim().max(20).allow('', null),
      email: Joi.string().trim().email().max(150).allow('', null),
      accessLevel: Joi.string().valid('full_access', 'view_only').optional(),
    })),
    serviceContactsConsent: Joi.boolean(),
    serviceContactsFullAccessConsent: Joi.boolean(),
    fullAccessDisclosureVersion: Joi.string().trim().max(64).allow('', null),
  }).min(1);
}

function handlePropertyPrefsPutError(err, res, next) {
  if (err?.ownershipError) return res.status(403).json({ error: err.message });
  if (err?.consentError || err?.contactAccessError) {
    return res.status(err.statusCode || 400).json({ error: err.message, ...(err.code ? { code: err.code } : {}) });
  }
  return next(err);
}

router.put('/property-preferences/:customerId', async (req, res, next) => {
  try {
    const ids = await accountPropertyIds(req);
    if (!ids.some(id => String(id) === String(req.params.customerId))) {
      return res.status(403).json({ error: 'Property is not available for this account' });
    }

    const updates = await propertyPrefsPutSchema().validateAsync(req.body);
    if (updates.propertyId) {
      const handled = await savePropertyToggles(req, res, updates);
      if (handled) return undefined;
    }
    delete updates.propertyId;
    const targetCustomer = await db('customers')
      .where({ id: req.params.customerId })
      .first('id', 'profile_label', 'address_line1', 'address_line2', 'city', 'state', 'zip');
    const dbUpdates = { updated_at: new Date() };
    if (updates.appointmentConfirmation !== undefined) dbUpdates.appointment_confirmation = updates.appointmentConfirmation;
    if (updates.serviceReminder72h !== undefined) dbUpdates.service_reminder_72h = updates.serviceReminder72h;
    if (updates.serviceReminder24h !== undefined) dbUpdates.service_reminder_24h = updates.serviceReminder24h;
    if (updates.techEnRoute !== undefined) dbUpdates.tech_en_route = updates.techEnRoute;
    if (updates.techArrived !== undefined) dbUpdates.tech_arrived = updates.techArrived;
    if (updates.appointmentNotifyPrimary !== undefined) dbUpdates.appointment_notify_primary = updates.appointmentNotifyPrimary;

    let savedContacts;
    // Claimed opt-in asks dispatch AFTER ensurePrefs below — the consent
    // validator needs the notification_prefs row to exist, or a first-save
    // race fails the ask with NO_CONSENT_RECORD and strands it ask_failed.
    let pendingOptinDispatch = null;
    if (updates.serviceContacts !== undefined) {
      // Full-list save: compact out empty entries and rewrite all three slots.
      const contacts = updates.serviceContacts
        .map(normalizeContactInput)
        .filter((c) => c.name || c.phone || c.email)
        .slice(0, MAX_SERVICE_CONTACTS);
      if (serviceContactsRequireConsent(contacts, updates.serviceContactsConsent)) {
        return res.status(400).json({
          error: 'Saving a contact with a phone number requires confirming the text-message consent statement. Refresh the portal and try again.',
        });
      }
      let optinClaims = [];
      let slotUpdates = {};
      let consentUpdates = {};
      let lockedBefore = {};
      let lockedAt = null;
      let loginPrefs;
      await db.transaction(async (trx) => {
        // Recheck account ownership under the row lock BEFORE reading,
        // claiming opt-in texts, or writing contacts (codex P0: a profile
        // moved to another account after pre-check must not be modified or
        // have its new address sent in an opt-in text).
        if (!(await profileOnAccount(req, req.params.customerId, { conn: trx, lock: true }))) {
          throw Object.assign(new Error('Property is not available for this account'), { statusCode: 403, ownershipError: true });
        }
        // Row lock + re-read: slot compaction, role preservation, opt-in
        // priorPhones, consent updates, and audit diff all derive from the
        // LOCKED row so concurrent saves cannot clobber roles or skip opt-in
        // claims (P1-E3).
        lockedBefore = await trx('customers').where({ id: req.params.customerId }).forUpdate().first() || {};
        lockedAt = new Date();
        slotUpdates = serviceContactSlotUpdates(contacts, lockedBefore);
        await applyTenantRoles(trx, req.params.customerId, slotUpdates);
        consentUpdates = serviceContactConsentUpdates(contacts, updates.serviceContactsConsent);
        // The assigned addresses take the shared email key after the row
        // lock, so a bounce recovery's ownership check cannot be overtaken
        // by this save (utils/customer-comms-lock.js lockAssignedCustomerEmails).
        await require('../utils/customer-comms-lock').lockAssignedCustomerEmails(trx, slotUpdates);
        if (updates.serviceContactsConsent === true && contacts.length) {
          const { claimRecipientOptins } = require('../services/recipient-optin');
          optinClaims = await claimRecipientOptins({
            customer: lockedBefore,
            contacts: contacts.map((c) => ({ name: c.name, firstName: String(c.name || '').split(/\s+/)[0], phone: c.phone })),
            priorPhones: [lockedBefore.service_contact_phone, lockedBefore.service_contact2_phone, lockedBefore.service_contact3_phone],
            propertyAddress: [lockedBefore.address_line1, lockedBefore.city].filter(Boolean).join(', '),
            trx,
          });
        }
        // Contact login (GATE_CONTACT_LOGIN_HOLDER_ONLY): this signed-in holder
        // save is the only writer of the per-phone login attestation. Also prune
        // removed phone keys from unconsented_slot_phone_keys (P1-E2).
        const CustomerContact = require('../services/customer-contact');
        const survivingPhones = contacts.map((c) => c.phone);
        loginPrefs = CustomerContact.loginAttestedPrefs(lockedBefore, survivingPhones, !!consentUpdates.service_contacts_consent_at);
        loginPrefs = CustomerContact.pruneRemovedUnconsentedSlotKeys(lockedBefore, survivingPhones, loginPrefs);
        loginPrefs = await require('../services/contact-access-grants').persistHolderContactAccess(trx, {
          customerId: req.params.customerId, lockedBefore, contacts, slotUpdates, consentUpdates, updates, loginPrefs, lockedAt,
        });
        await trx('customers').where({ id: req.params.customerId }).update({
          ...slotUpdates,
          ...consentUpdates,
          ...(loginPrefs ? { service_preferences: JSON.stringify(loginPrefs) } : {}),
          updated_at: new Date(),
        });
        // A removed contact's own notification choices and portal sessions
        // go with them; a kept contact who lost their email loses their
        // email-only choices (contact login, GATE_CONTACT_LOGIN).
        await require('../services/contact-notification-prefs')
          .pruneContactNotificationPrefs(trx, req.params.customerId, contacts);
        await require('../middleware/auth')
          .revokeRemovedContactRefreshSessions(trx, req.params.customerId, survivingPhones);
      });
      savedContacts = await savedContactsResponse(lockedBefore, slotUpdates, consentUpdates, loginPrefs, contacts);
      if (optinClaims.length) pendingOptinDispatch = { claims: optinClaims, customer: lockedBefore };
      // Contact change events for the 360 timeline — post-commit, best-effort
      // (the recorder never throws; a logging failure only warns and never
      // fails the save). Awaited so the row is committed before the save
      // reports done and events land in order.
      await recordServiceContactChanges({
        customerId: req.params.customerId,
        before: lockedBefore,
        after: { ...lockedBefore, ...slotUpdates, ...consentUpdates },
        source: 'portal',
        actorCustomerId: req.customerId,
        occurredAt: lockedAt,
      });
    } else if (updates.serviceContact !== undefined) {
      // Legacy single-contact save: writes slot 1 only. Role handling
      // mirrors the list save: the same person (matched by phone/email/name
      // against any previous slot) keeps their pipeline-recorded role; a
      // genuinely new person never inherits the old one.
      const contact = normalizeContactInput(updates.serviceContact);
      let legacyClaims = [];
      let legacySlot1Updates = {};
      let legacyConsentUpdates = {};
      let legacyLockedBefore = {};
      let legacyLockedAt = null;
      await db.transaction(async (trx) => {
        if (!(await profileOnAccount(req, req.params.customerId, { conn: trx, lock: true }))) {
          throw Object.assign(new Error('Property is not available for this account'), { statusCode: 403, ownershipError: true });
        }
        // Row lock + re-read: survivors, consent guard, role preservation,
        // opt-in priorPhones, and audit diff all derive from the LOCKED row
        // (P1-E3).
        legacyLockedBefore = await trx('customers').where({ id: req.params.customerId }).forUpdate().first() || {};
        legacyLockedAt = new Date();
        const lockedSurvivors = [2, 3]
          .map((n) => ({
            name: String(legacyLockedBefore[`service_contact${n}_name`] || '').trim(),
            phone: String(legacyLockedBefore[`service_contact${n}_phone`] || '').trim(),
            email: String(legacyLockedBefore[`service_contact${n}_email`] || '').trim(),
          }))
          .filter((c) => c.name || c.phone || c.email);
        const lockedPostSave = [contact, ...lockedSurvivors].filter((c) => c.name || c.phone || c.email);
        if (serviceContactsRequireConsent(lockedPostSave, updates.serviceContactsConsent)) {
          throw Object.assign(
            new Error('Saving a contact with a phone number requires confirming the text-message consent statement. Refresh the portal and try again.'),
            { statusCode: 400, consentError: true },
          );
        }
        const slot1 = serviceContactSlotUpdates([contact], legacyLockedBefore);
        legacySlot1Updates = {
          service_contact_name: slot1.service_contact_name,
          service_contact_phone: slot1.service_contact_phone,
          service_contact_email: slot1.service_contact_email,
          service_contact_role: slot1.service_contact_role,
        };
        await applyTenantRoles(trx, req.params.customerId, legacySlot1Updates);
        legacyConsentUpdates = serviceContactConsentUpdates(lockedPostSave, updates.serviceContactsConsent);
        await require('../utils/customer-comms-lock').lockAssignedCustomerEmails(trx, legacySlot1Updates);
        if (updates.serviceContactsConsent === true && lockedPostSave.some((c) => c.phone)) {
          const { claimRecipientOptins } = require('../services/recipient-optin');
          legacyClaims = await claimRecipientOptins({
            customer: legacyLockedBefore,
            contacts: lockedPostSave.map((c) => ({ name: c.name, firstName: String(c.name || '').split(/\s+/)[0], phone: c.phone })),
            priorPhones: [legacyLockedBefore.service_contact_phone, legacyLockedBefore.service_contact2_phone, legacyLockedBefore.service_contact3_phone],
            unconsentedOverridePhones: [contact.phone],
            propertyAddress: [legacyLockedBefore.address_line1, legacyLockedBefore.city].filter(Boolean).join(', '),
            trx,
          });
        }
        // Per-phone login attestation (GATE_CONTACT_LOGIN_HOLDER_ONLY) +
        // pruning removed phones from unconsented_slot_phone_keys (P1-E2).
        const CustomerContact = require('../services/customer-contact');
        const { loginAttestedPrefs, loginAttestedPhoneKeys, phoneKeyOf, pruneRemovedUnconsentedSlotKeys } = CustomerContact;
        const alreadyAttested = loginAttestedPhoneKeys(legacyLockedBefore);
        let legacyLoginPrefs = loginAttestedPrefs(
          legacyLockedBefore,
          [contact.phone, ...[2, 3]
            .map((n) => legacyLockedBefore[`service_contact${n}_phone`])
            .filter((phone) => alreadyAttested.has(phoneKeyOf(phone)))],
          !!legacyConsentUpdates.service_contacts_consent_at,
        );
        const survivingPhones = lockedPostSave.map((c) => c.phone);
        legacyLoginPrefs = pruneRemovedUnconsentedSlotKeys(legacyLockedBefore, survivingPhones, legacyLoginPrefs);
        await trx('customers').where({ id: req.params.customerId }).update({
          ...legacySlot1Updates,
          ...legacyConsentUpdates,
          ...(legacyLoginPrefs ? { service_preferences: JSON.stringify(legacyLoginPrefs) } : {}),
          updated_at: new Date(),
        });
        await require('../services/contact-notification-prefs')
          .pruneContactNotificationPrefs(trx, req.params.customerId, lockedPostSave);
        await require('../middleware/auth')
          .revokeRemovedContactRefreshSessions(trx, req.params.customerId, survivingPhones);
      });
      if (legacyClaims.length) pendingOptinDispatch = { claims: legacyClaims, customer: legacyLockedBefore };
      // Same events as the list save — the legacy shape must not be a
      // logging loophole either. Post-commit, best-effort, awaited (the
      // recorder never throws).
      await recordServiceContactChanges({
        customerId: req.params.customerId,
        before: legacyLockedBefore,
        after: { ...legacyLockedBefore, ...legacySlot1Updates, ...legacyConsentUpdates },
        source: 'portal',
        actorCustomerId: req.customerId,
        occurredAt: legacyLockedAt,
      });
    }

    // ensurePrefs creates any missing row through the canonical helper
    // (marketing flags NULL), so this is always an update — a bare insert
    // here would take the legacy true defaults and mint marketing consent.
    const existing = await ensurePrefs(req.params.customerId);
    await withCustomerCommsLock(db, req.params.customerId, async (trx) => {
      // Row first, then the address key for an assigned billing_email (the
      // bounce recovery reads billing_email as an ownership source).
      await trx('notification_prefs').where({ customer_id: req.params.customerId }).forUpdate().first('customer_id');
      await require('../utils/customer-comms-lock').lockAssignedCustomerEmails(trx, dbUpdates);
      await trx('notification_prefs').where({ customer_id: req.params.customerId }).update(dbUpdates);
      if (dbUpdates.appointment_notify_primary !== undefined) {
        await require('../services/recipient-optin').noteHolderSetNotifyPrimary(trx, req.params.customerId);
      }
    });
    if (pendingOptinDispatch) {
      const { dispatchRecipientOptins } = require('../services/recipient-optin');
      void dispatchRecipientOptins(pendingOptinDispatch.claims, pendingOptinDispatch.customer)
        .catch((err) => logger.error(`[notifications] recipient opt-in dispatch failed for customer ${req.params.customerId}: ${err.message}`));
    }

    const prefs = await ensurePrefs(req.params.customerId);
    const payload = preferencePayload(prefs, { includeChannels: false });
    sendAccountUpdatedForPrefs({
      req,
      targetCustomerId: req.params.customerId,
      propertyLabel: propertyDisplayLabel(targetCustomer || {}),
      items: preferenceChangeItems(updates, existing || {}, payload, { scope: 'Property' }),
      section: 'Property notifications',
    });
    res.json({
      success: true,
      preferences: payload,
      ...(savedContacts !== undefined ? { serviceContacts: savedContacts } : {}),
    });
  } catch (err) {
    return handlePropertyPrefsPutError(err, res, next);
  }
});

// The per-property write (app property scope, PR 3). Returns true when the
// response was sent; false hands the request to the profile path (the
// property is the profile's PRIMARY — it has no row of its own by design).
async function savePropertyToggles(req, res, updates) {
  if (!PropertyTexts.propertyTextsEnforced()) {
    res.status(404).json({ error: 'Per-property notification settings are not available.' });
    return true;
  }
  const property = await db('customer_properties')
    .where({ id: updates.propertyId, customer_id: req.params.customerId })
    .first('id', 'customer_id', 'is_primary', 'active', 'relationship', 'label', 'address_line1', 'address_line2', 'city', 'state', 'zip');
  if (!property || property.active === false) {
    res.status(404).json({ error: 'Property is not available for this account' });
    return true;
  }
  if (property.is_primary === true) return false;
  const contactFields = [
    'serviceContact', 'serviceContacts', 'serviceContactsConsent',
    'serviceContactsFullAccessConsent', 'fullAccessDisclosureVersion',
  ].filter((k) => updates[k] !== undefined);
  if (contactFields.length) {
    // Ruling R2 pending: on-location contacts stay per PROFILE. Refuse rather
    // than silently write house B's tenant onto every house.
    res.status(400).json({ error: 'On-location contacts are shared across this profile\'s properties. Edit them under the primary property.' });
    return true;
  }
  const dbUpdates = { updated_at: new Date() };
  for (const [key, col] of Object.entries(PREF_KEY_TO_COLUMN)) {
    if (updates[key] !== undefined) dbUpdates[col] = updates[key];
  }
  if (Object.keys(dbUpdates).length === 1) {
    res.status(400).json({ error: 'No notification setting to save.' });
    return true;
  }
  // One statement, serialized like the profile write: two quick taps on a
  // fresh house race the read-then-insert (property_id is UNIQUE), and an
  // in-flight send must not read a half-committed toggle.
  const existing = await db('property_notification_prefs').where({ property_id: property.id }).first(...PropertyTexts.PROPERTY_PREF_COLUMNS);
  // Re-read the property row UNDER the lock: a primary flip landing between
  // the unlocked read above and this write would otherwise leave a dormant
  // row on the new primary that resurfaces as a stale override on a later
  // demotion (GitHub codex r4 P2).
  const stillSecondary = await withCustomerCommsLock(db, property.customer_id, async (trx) => {
    const live = await trx('customer_properties').where({ id: property.id, customer_id: property.customer_id }).forUpdate().first('is_primary', 'active');
    if (!live || live.active === false || live.is_primary === true) return false;
    await trx('property_notification_prefs')
      .insert({ property_id: property.id, customer_id: property.customer_id, ...dbUpdates })
      .onConflict('property_id')
      .merge(dbUpdates);
    return true;
  });
  if (!stillSecondary) {
    res.status(409).json({ error: 'This property just changed. Refresh and try again.' });
    return true;
  }
  const row = await db('property_notification_prefs').where({ property_id: property.id }).first(...PropertyTexts.PROPERTY_PREF_COLUMNS);
  const customerPrefs = await ensurePrefs(req.params.customerId);
  const effective = PropertyTexts.effectivePropertyToggles(property, row, customerPrefs);
  const payload = preferencePayload({ ...customerPrefs, ...effective }, { includeChannels: false });
  // DB-shaped (preferenceChangeItems reads the column names from `before`).
  const before = { ...customerPrefs, ...PropertyTexts.effectivePropertyToggles(property, existing, customerPrefs) };
  sendAccountUpdatedForPrefs({
    req,
    targetCustomerId: req.params.customerId,
    propertyLabel: propertyDisplayLabel(property),
    items: preferenceChangeItems(updates, before, payload, { scope: 'Property' }),
    section: 'Property notifications',
  });
  res.json({ success: true, propertyId: property.id, preferences: payload });
  return true;
}

router._private = {
  comparableEmail,
  notificationPrefsDbUpdates,
  dropLegacyReceiptAppEcho,
  stripPromotedEchoes,
  preferencePayload,
  preferenceChangeItems,
  serviceContactPayload,
  serviceContactsPayload,
  serviceContactSlotUpdates,
  applyTenantRoles,
  serviceContactConsentUpdates,
  serviceContactsRequireConsent,
  normalizeContactInput,
  loadPreferencePayload,
  accountEmailAvailable,
  customerEmailAvailable,
  CHANNEL_DB_COLUMNS,
  SERVICE_CONTACT_CONSENT_VERSION,
};

module.exports = router;
