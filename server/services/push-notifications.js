const { randomUUID } = require('node:crypto');
const db = require('../models/db');
const logger = require('./logger');
const apns = require('./apns');
const fcm = require('./fcm');
const { accountPropertyIds, resolvePrimaryProfileId, appPropertyScopeEnabled } = require('./account-properties');
const { gateEnvValue } = require('../config/feature-gates');
const { qualifyNotificationLink } = require('./notification-links');
const { withToken, isProven } = require('./messaging/app-backup-text');

const PUSH_HEARTBEAT_HOURS = 72;

async function customerPushContext(customerId, database = db) {
  const customer = await database('customers').where({ id: customerId }).first('id', 'account_id', 'active', 'deleted_at');
  if (!customer || customer.active !== true || customer.deleted_at) return null;
  const req = { customerId, accountId: customer.account_id || customerId };
  const primaryId = await resolvePrimaryProfileId(req, database, { onError: 'throw' });
  // SELECT * keeps an older, pre-migration database readable. Absence of
  // push_enabled retains the existing device opt-in; a stored false stays
  // effective even when the preference UI gate is turned off.
  const prefs = await database('notification_prefs').where({ customer_id: primaryId }).first();
  const ids = gateEnvValue('GATE_CUSTOMER_APP_NOTIFICATIONS')
    ? await accountPropertyIds(req, database)
    : [customerId];
  return { enabled: prefs?.push_enabled !== false, ids };
}

let webpush;
let vapidConfigured = false;
let vapidSetupError = null;
try {
  webpush = require('web-push');
  // Trim env values — Railway sometimes preserves trailing whitespace/quotes
  // when values are pasted. Also normalize the VAPID subject (must be a clean
  // mailto: with no angle brackets or spaces, per RFC 8292).
  const pubKey = (process.env.VAPID_PUBLIC_KEY || '').trim();
  const privKey = (process.env.VAPID_PRIVATE_KEY || '').trim();
  let subject = (process.env.VAPID_SUBJECT || 'mailto:contact@wavespestcontrol.com').trim();
  // Strip "mailto: <email>" → "mailto:email" (web-push rejects malformed subjects)
  subject = subject.replace(/^mailto:\s*<?/, 'mailto:').replace(/>$/, '').replace(/\s+/g, '');
  if (pubKey && privKey) {
    try {
      webpush.setVapidDetails(subject, pubKey, privKey);
      vapidConfigured = true;
      logger.info(`[push] VAPID configured (subject=${subject}, pubkey ${pubKey.length} chars)`);
    } catch (e) {
      vapidSetupError = e.message;
      logger.error(`[push] VAPID setup failed: ${e.message}`);
    }
  } else {
    logger.warn('[push] VAPID keys not set — push notifications disabled');
  }
} catch (err) {
  webpush = null;
  vapidSetupError = err.message;
}

// Web Push Urgency header per trigger priority. Without it every push went
// out as the default "normal", which Apple (iOS delivers web push through
// APNs) is allowed to defer — device asleep or Low Power Mode held banners
// back minutes, which is how inbound-SMS alerts arrived late. "high" asks
// for immediate delivery; low-priority pushes stay deferrable on purpose.
const URGENCY_BY_PRIORITY = { urgent: 'high', high: 'high', normal: 'normal', low: 'low' };

// The push service's TTL. ephemeral is deliver now or never (0). A notification with its own expiresAt (an ISO time)
// lives only until then: the service drops it undelivered after that, so a phone offline past it never shows a stale
// banner (Web Push otherwise keeps it for weeks). apns.js and fcm.js read the same field. Otherwise the service default.
function webPushTtl(notification, now = Date.now()) {
  if (notification.ephemeral) return { TTL: 0 };
  const at = Date.parse(notification.expiresAt || '');
  return Number.isFinite(at) ? { TTL: Math.max(0, Math.floor((at - now) / 1000)) } : {};
}

// Waves Admin (the iOS staff app) stores its bundle and APNs environment with
// its token (admin-push.js native-subscribe): its route is the one extra
// apns.send argument. Every other iOS row passes none, so apns.send keeps the
// configured customer-app topic and host.
function staffAppRouteArgs(sub) {
  let data = sub.subscription_data;
  try {
    if (typeof data === 'string') data = JSON.parse(data);
  } catch {
    return [];
  }
  if (!data?.topic || data.topic !== apns.STAFF_APP_BUNDLE_ID) return [];
  return [{ topic: data.topic, production: data.environment === 'production' }];
}

// Android users can disable an individual notification channel (e.g. Billing)
// in system settings while app-wide push permission stays granted. nativePush
// reports muted Waves channel IDs into subscription_data.disabledChannels so
// push-first routing skips this device for muted channels and falls back to SMS.
function androidChannelDisabled(sub, notification) {
  if (sub?.platform !== 'android') return false;
  let data = sub.subscription_data;
  try {
    if (typeof data === 'string') data = JSON.parse(data);
  } catch {
    return false;
  }
  const disabled = data?.disabledChannels;
  if (!Array.isArray(disabled) || !disabled.length) return false;
  return disabled.includes(fcm.channelIdForNotification(notification));
}

function milestoneDeviceReady(sub, opts) {
  if (sub.customer_id != null || sub.role !== 'technician') return false;
  if (sub.platform === 'ios') return Boolean(sub.device_token && staffAppRouteArgs(sub).length
    && opts.permittedDevices?.has(String(sub.id)) && apns.status().configured);
  if (opts.pushOnly || sub.platform === 'android' || !webpush || !vapidConfigured) return false;
  try {
    const { endpoint, keys } = JSON.parse(sub.subscription_data);
    return new URL(endpoint).protocol === 'https:' && Buffer.from(keys.auth, 'base64url').length === 16
      && Buffer.from(keys.p256dh, 'base64url').equals(require('node:crypto').ECDH.convertKey(keys.p256dh, 'prime256v1', 'base64url'));
  } catch { return false; }
}

async function sendSubscription(sub, notification, options) {
  // iOS (Capacitor) subscriptions deliver via APNs, not web-push. Routing here
  // keeps every caller (sendToCustomer / sendToAdmins / sendToAdminUsers)
  // platform-agnostic — they just iterate active rows.
  if (sub.platform === 'ios') {
    const result = await apns.send(sub.device_token, notification, ...staffAppRouteArgs(sub));
    if (result.skipped) return { sent: false, skipped: true, reason: result.reason };
    if (result.expired) {
      // Best-effort cleanup on every platform path: a failed deactivation
      // UPDATE must never reject the fan-out — that would discard an
      // earlier device's successful delivery and make push-channel-routing
      // send a duplicate SMS after a push the customer already received.
      await db('push_subscriptions').where({ id: sub.id }).update({ active: false }).catch(() => {});
      return { sent: false, expired: true, reason: result.reason };
    }
    return result.ok ? { sent: true } : { sent: false, failed: true, reason: result.reason,
      ...(result.retryable ? { retryable: true, retryAfterMs: result.retryAfterMs } : {}) };
  }

  // Android (Capacitor) subscriptions deliver via FCM, same routing shape as iOS.
  if (sub.platform === 'android') {
    if (androidChannelDisabled(sub, notification)) {
      return { sent: false, skipped: true, reason: 'android_channel_disabled' };
    }
    const result = await fcm.send(sub.device_token, notification, { shouldContinue: options?.shouldContinue });
    if (result.skipped) return { sent: false, skipped: true, reason: result.reason };
    if (result.expired) {
      await db('push_subscriptions').where({ id: sub.id }).update({ active: false }).catch(() => {});
      return { sent: false, expired: true, reason: result.reason };
    }
    return result.ok ? { sent: true } : { sent: false, failed: true, reason: result.reason,
      ...(result.retryable ? { retryable: true, retryAfterMs: result.retryAfterMs } : {}) };
  }

  if (!webpush || !vapidConfigured) return { sent: false, skipped: true, reason: 'push_not_configured' };
  try {
    // timeout aborts the underlying request — a hung push endpoint fails
    // this leg promptly and cannot deliver later (see apns.js/fcm.js: the
    // same bound exists on every transport so no leg outlives its caller).
    await webpush.sendNotification(
      JSON.parse(sub.subscription_data),
      JSON.stringify(notification),
      { timeout: 8000, urgency: URGENCY_BY_PRIORITY[notification.priority] || 'normal', ...webPushTtl(notification) },
    );
    return { sent: true };
  } catch (err) {
    if (err.statusCode === 410 || err.statusCode === 404) {
      await db('push_subscriptions').where({ id: sub.id }).update({ active: false }).catch(() => {});
      return { sent: false, expired: true, statusCode: err.statusCode, reason: 'subscription_expired' };
    }
    logger.error(`Push failed: ${err.message}`);
    return { sent: false, failed: true, statusCode: err.statusCode || null, reason: err.message };
  }
}

// One staff device's alert. `alertRef` (what the alert speaks for) stays on the server; an iPhone that can take alerts
// down gets the record's key instead (shown-alerts.js).
// `techAlert` (the kind, alert-sounds.js TECH_ALERT_SOUNDS) stays here too: it picks the sound.
// `elsewhere`: the words for a device the staff app has not verified (tech-visit-notifications.js onNamedDevice).
// `adminAlert`: theirs as an admin, so it goes out while technician alerts are off (tech-alerts.js).
async function sendStaffAlert(sub, { alertRef, techAlert, adminAlert, elsewhere, ...words }, options) {
  if (require('./tech-alerts').silenced({ techAlert, adminAlert })) return { sent: true, muted: true };
  // Turned down by this person: nothing goes out, and the sender has nothing left to retry.
  if (await require('./alert-choice-scope').turnedDown(sub.admin_user_id, techAlert)) return { sent: true, muted: true };
  const content = elsewhere && !(await require('./tech-visit-notifications').onNamedDevice(sub)) ? { ...words, ...elsewhere } : words;
  const sound = content.silent ? null : require('./alert-sounds').soundForTechAlert(techAlert);
  const shown = sound ? { ...content, sound } : content;
  const alertKey = alertRef ? await require('./shown-alerts').recordShownAlert(sub, alertRef) : null;
  return sendSubscription(sub, alertKey ? { ...shown, alertKey } : shown, options);
}

// Told as each device accepts, so a caller's beforeHandoff can tell "no
// device has it yet" from "a device already has this copy"
// (tech-visit-notifications.js sendBundle). Its error never stops the fan-out.
function tellDelivered(onDelivered, sub) {
  if (typeof onDelivered !== 'function') return;
  try {
    onDelivered(sub);
  } catch (err) {
    logger.warn(`[push] onDelivered failed (${err.code || err.name || 'error'})`);
  }
}

// Contact devices (contact login, GATE_CONTACT_LOGIN): push_subscriptions
// rows stamped with contact_phone_key belong to an on-location contact's
// phone. They are EXCLUDED from every customer push unless the purpose is
// one a contact may receive (contact-notification-prefs.js
// contactPushPurpose: appointment and report notices), and then only while
// the key still occupies a contact slot on the row's customer and that
// contact's own choices allow it. Fail closed: an unreadable choices table
// or customer row drops the contact device, never the holder's.
async function contactDevicesAllowed(subs, purpose, customerId, database = db) {
  // A contact's device belongs to ONE profile's contact list: only a push
  // addressed to that profile may reach it (codex r1 on #6364: the
  // account-wide fan-out under GATE_CUSTOMER_APP_NOTIFICATIONS would have
  // sent a sibling profile's visits to a contact listed on another house).
  // Holder devices keep the account-wide fan-out.
  const contactSubs = subs.filter((s) => s.contact_phone_key && String(s.customer_id) === String(customerId));
  const holderSubs = subs.filter((s) => !s.contact_phone_key);
  if (!contactSubs.length) return holderSubs;
  const ContactPrefs = require('./contact-notification-prefs');
  if (!purpose.allowed || !ContactPrefs.contactPrefsLive()) return holderSubs;
  const {
    findServiceContactSlotByPhoneKey, contactSlotMayLogIn, serviceReportWithheldFromSlot, withAccountPrimaryContact,
    getServiceContactSlots, phoneKeyOf,
  } = require('./customer-contact');
  const kept = [];
  const customers = new Map();
  const prefRows = new Map();
  for (const sub of contactSubs) {
    const id = String(sub.customer_id);
    try {
      if (!customers.has(id)) {
        // The whole row, with the account primary's role filled in: the
        // consent attestation, the withheld-key list and the report rule
        // below read more than the slot columns.
        const row = await database('customers').where({ id: sub.customer_id }).first();
        customers.set(id, row ? await withAccountPrimaryContact(row, { db: database }) : null);
      }
      if (!prefRows.has(id)) prefRows.set(id, await ContactPrefs.loadContactPrefRows(sub.customer_id, { dbh: database }));
    } catch (err) {
      logger.warn(`[push] contact device check failed for ${id}: ${err.code || err.message} — holding contact devices`);
      continue;
    }
    const customer = customers.get(id);
    if (!customer || !findServiceContactSlotByPhoneKey(customer, sub.contact_phone_key)) continue;
    // The same authorization the login and the Documents tab apply (codex
    // #6364 security r1): a number whose attestation no longer covers it
    // may not be reached, and a contact the report rule withholds reports
    // from (a tenant; a non-manager on a managed account) gets no report
    // push — its body and link would hand them the report anyway. Deny
    // wins across EVERY slot carrying the number (codex #6364 r1 P1), as
    // contactSessionReportsWithheld decides it for the Documents tab.
    if (!contactSlotMayLogIn(customer, sub.contact_phone_key)) continue;
    const key = phoneKeyOf(sub.contact_phone_key);
    const slots = getServiceContactSlots(customer).filter((s) => s.phone && phoneKeyOf(s.phone) === key);
    if (purpose.column === 'service_completed' && slots.some((s) => serviceReportWithheldFromSlot(customer, s))) continue;
    // Push rides the contact's TEXT choice: a purpose they declined, texts
    // off, or an email-only delivery choice all hold the push too.
    if (!ContactPrefs.contactAllows(prefRows.get(id).get(String(sub.contact_phone_key)) || null, purpose.column, 'sms')) continue;
    kept.push(sub);
  }
  return [...holderSubs, ...kept];
}

class PushNotificationService {
  // opts.contactKey: a contact session's own status — only that contact's
  // devices count; a holder's status never counts a contact device.
  async customerStatus(customerId, database = db, { contactKey = null } = {}) {
    const context = await customerPushContext(customerId, database);
    if (!context) return { enabled: false, registered: false, fresh: false };
    const scopeIds = contactKey ? [customerId] : context.ids;
    const rows = (await database('push_subscriptions')
      .whereIn('customer_id', scopeIds).where({ active: true, role: 'customer' })
      .whereIn('platform', ['ios', 'android']).select('platform', 'updated_at', 'contact_phone_key'))
      .filter((row) => (contactKey ? String(row.contact_phone_key || '') === String(contactKey) : !row.contact_phone_key));
    const cutoff = Date.now() - PUSH_HEARTBEAT_HOURS * 3600000;
    const providers = { ios: apns.status().configured, android: fcm.status().configured };
    return {
      enabled: context.enabled,
      registered: rows.length > 0,
      fresh: rows.some((row) => providers[row.platform] && new Date(row.updated_at).getTime() >= cutoff),
    };
  }

  status() {
    return {
      available: Boolean(webpush),
      configured: vapidConfigured,
      error: vapidSetupError,
      apns: apns.status(),
      fcm: fcm.status(),
    };
  }

  // opts.shouldContinue: optional async gate re-checked before EVERY
  // provider leg (push-channel-routing passes its send-window boundary
  // check) — a sequential fan-out that straddles a cutoff stops instead of
  // delivering the remaining legs past it. Callers without the option
  // (bell notifications, admin alerts) are unaffected.
  async sendToCustomer(customerId, notification, opts = {}) {
    if (opts.notificationId) {
      try {
        const previous = await db('notifications').where({ id: opts.notificationId, recipient_type: 'customer', recipient_id: customerId }).first('metadata', 'created_at');
        if (previous?.metadata?.pushState === 'accepted') return { ...summarize([], 0), sent: 1, deduped: true,
          acceptedAt: previous.metadata.pushAcceptedAt || previous.created_at };
      } catch {
        return { ...summarize([], 0), reason: 'push_in_flight' };
      }
    }
    // opts.minUpdatedAt: only fan out to subscriptions with a heartbeat at or
    // after this instant (push_first freshness) — otherwise a stale
    // accepting-but-silent token could count as the delivery that suppresses
    // the SMS while the fresh device failed.
    let context;
    try { context = await customerPushContext(customerId); }
    catch (err) {
      logger.warn(`[push] Customer preference unavailable for ${customerId}: ${err.code || 'lookup_failed'}`);
      return { ...summarize([], 0), reason: 'preferences_unavailable' };
    }
    if (!context?.enabled) return { ...summarize([], 0), reason: 'push_disabled' };
    // Qualify the in-app destination under the app-notifications gate OR the
    // property scope (uncapped codex r1w P1): with the scope on and only the
    // legacy push routing delivering, a reminder for house B must still open
    // house B, not whichever house is selected. Off both: today's bare link.
    if (pushLinkQualificationEnabled() && String(notification.url || '').startsWith('/') && !notification.url.startsWith('//')) {
      // Saved-property destination (GATE_APP_PROPERTY_SCOPE): the app opens
      // the visit's HOUSE, not just the profile — from notification.propertyId
      // (a composer that knows it) or resolved here from the visit id every
      // appointment message already carries (see resolveNotificationPropertyId).
      const notifiedPropertyId = await resolveNotificationPropertyId(customerId, notification);
      notification = { ...notification, url: qualifyNotificationLink(notification.url, customerId, notifiedPropertyId) };
    }
    // This lookup is still preparation — no provider request has gone out
    // yet — so a DB failure here must resolve as a normal no-delivery
    // result, not an uncaught throw. A caller (push-channel-routing.js)
    // marks its outcome 'uncertain' the moment it calls in here, on the
    // premise that anything this function throws crossed the provider
    // boundary; letting this query's own exception escape would report a
    // never-attempted send as ambiguous instead of not_sent (codex P2).
    let subs;
    // opts.messageType: what this push is about (the routed message type or
    // the bell's preference key). Contact devices are included only for the
    // appointment / report purposes contactPushPurpose names; an untyped
    // push never reaches one.
    const contactPurpose = require('./contact-notification-prefs').contactPushPurpose(opts.messageType);
    try {
      const query = db('push_subscriptions').whereIn('customer_id', context.ids).where({ active: true, role: 'customer' });
      if (opts.minUpdatedAt) {
        query.where((fresh) => {
          fresh.where('updated_at', '>=', opts.minUpdatedAt);
          // A phone that says when an alert arrives needs no recent app open (messaging/app-backup-text.js).
          if (opts.confirmingSince) fresh.orWhere((q) => q.whereNotNull('alert_receipts_at').whereNull('contact_phone_key').where('updated_at', '>=', opts.confirmingSince));
        });
      }
      if (opts.nativeOnly) query.whereIn('platform', ['ios', 'android']);
      subs = (await contactDevicesAllowed(await query, contactPurpose, customerId))
        .filter((sub) => !androidChannelDisabled(sub, notification));
    } catch (err) {
      logger.warn(`[push] Subscription lookup failed for ${customerId}: ${err.code || err.message}`);
      return { ...summarize([], 0), reason: 'subscription_lookup_failed' };
    }
    const attemptToken = randomUUID();
    if (opts.notificationId) {
      // Reuse this bell/event claim with a bounded lease. Its native collapse
      // tag stays unchanged on crash recovery. The lease covers every bounded
      // provider stage plus headroom, rather than expiring mid-fan-out.
      const leaseUntil = new Date(Date.now() + Math.max(120000, subs.length * 20000 + 30000)).toISOString();
      try {
        const claimed = await db('notifications').where({ id: opts.notificationId, recipient_type: 'customer', recipient_id: customerId })
          .whereRaw(`COALESCE(metadata->>'pushState', '') <> 'accepted' AND (
            COALESCE(metadata->>'pushState', '') <> 'sending' OR
            COALESCE(NULLIF(metadata->>'pushLeaseUntil', '')::timestamptz,
              NULLIF(metadata->>'pushAttemptedAt', '')::timestamptz + interval '10 minutes',
              '-infinity'::timestamptz) < now())`)
          .update({ metadata: db.raw("COALESCE(metadata, '{}'::jsonb) || ?::jsonb", [JSON.stringify({ pushState: 'sending', pushAttemptToken: attemptToken, pushAttemptedAt: new Date().toISOString(), pushLeaseUntil: leaseUntil })]) });
        if (!claimed) {
          const current = await db('notifications').where({ id: opts.notificationId, recipient_type: 'customer', recipient_id: customerId }).first('metadata', 'created_at');
          const accepted = current?.metadata?.pushState === 'accepted';
          return { ...summarize([], 0), sent: Number(accepted), deduped: true, reason: accepted ? null : 'push_in_flight',
            ...(accepted ? { acceptedAt: current.metadata.pushAcceptedAt || current.created_at } : {}) };
        }
      } catch {
        return { ...summarize([], 0), reason: 'push_in_flight' };
      }
    }
    const results = [];
    let claimLost = false;
    for (const sub of subs) {
      let earliestValidUntil = null;
      const compositeShouldContinue = (typeof opts.shouldContinue === 'function' || opts.notificationId)
        ? async () => {
          if (typeof opts.shouldContinue === 'function') {
            let verdict;
            try { verdict = await opts.shouldContinue(); } catch { return false; }
            if (verdict !== true && verdict?.ok !== true) return false;
            if (verdict && typeof verdict === 'object'
              && Object.prototype.hasOwnProperty.call(verdict, 'validUntil')) {
              if (typeof verdict.validUntil !== 'number' || !Number.isFinite(verdict.validUntil)) return false;
              earliestValidUntil = earliestValidUntil == null
                ? verdict.validUntil : Math.min(earliestValidUntil, verdict.validUntil);
            }
          }
          if (opts.notificationId) {
            // The opaque caller check can wait while a newer worker reclaims
            // the lease. Verify ownership only after it returns; never hold a
            // notification row lock across caller code.
            const owned = await db('notifications').where({ id: opts.notificationId })
              .whereRaw("metadata->>'pushAttemptToken' = ? AND (metadata->>'pushLeaseUntil')::timestamptz > now()", [attemptToken])
              .first('id', 'metadata').catch(() => null);
            const ownedLeaseUntil = Date.parse(owned?.metadata?.pushLeaseUntil);
            if (!owned || !Number.isFinite(ownedLeaseUntil) || ownedLeaseUntil <= Date.now()) {
              claimLost = true;
              return false;
            }
          }
          if (earliestValidUntil != null && Date.now() >= earliestValidUntil) return false;
          if (typeof opts.shouldContinue?.isStillValid === 'function') {
            try { if (opts.shouldContinue.isStillValid() !== true) return false; } catch { return false; }
          }
          return true;
        }
        : undefined;
      if (compositeShouldContinue && !(await compositeShouldContinue())) {
        if (claimLost) break;
        results.push({ sent: false, skipped: true, reason: 'send_window_closed' });
        continue;
      }
      const result = await sendSubscription(sub, withToken(notification, sub), { shouldContinue: compositeShouldContinue })
        .catch(() => ({ sent: false, failed: true, reason: 'provider_failure' }));
      results.push({ ...result, ...legMeta(sub) });
      if (claimLost) break;
      if (acceptedHolderLeg(sub, result) && opts.notificationId) {
        // Persist the first acceptance before walking another device, so a
        // later provider crash does not erase an already accepted event.
        await db('notifications').where({ id: opts.notificationId })
          .whereRaw("metadata->>'pushAttemptToken' = ?", [attemptToken])
          .update({ metadata: db.raw("COALESCE(metadata, '{}'::jsonb) || ?::jsonb", [JSON.stringify({ pushState: 'accepted', pushAcceptedAt: new Date().toISOString(),
            // This phone will say whether the alert arrived: its text can wait for that answer.
            ...(isProven(sub, opts.confirmingSince) ? { pushConfirms: true } : {}) })]) })
          .catch((err) => logger.error(`[push] Acceptance persistence failed: ${err.code || 'db_error'}`));
      }
    }
    const stats = summarizeFanOut(results);
    if (opts.notificationId && !claimLost) {
      const accepted = stats.sent > 0;
      // A failed outcome write never discards KNOWN provider acceptance.
      await db('notifications').where({ id: opts.notificationId }).whereRaw("metadata->>'pushAttemptToken' = ?", [attemptToken]).update({
        metadata: db.raw("COALESCE(metadata, '{}'::jsonb) || ?::jsonb", [JSON.stringify({
          pushState: accepted ? 'accepted' : 'failed',
          pushAcceptedAt: accepted ? new Date().toISOString() : null,
        })]),
      }).catch((err) => logger.error(`[push] Outcome persistence failed: ${err.code || 'db_error'}`));
    }
    return claimLost && !stats.sent ? { ...stats, reason: 'push_in_flight' } : stats;
  }

  // Fail closed to admin-role devices by default so admin alerts never leak to
  // technicians unless a caller explicitly opts in with { adminOnly: false }.
  async sendToAdmins(notification, { adminOnly = true } = {}) {
    const subs = await staffMfaPushFilter(db('push_subscriptions as ps')
      .join('technicians as t', 'ps.admin_user_id', 't.id')
      .where({ 'ps.active': true, 't.active': true })
      .whereRaw('ps.staff_token_version = t.auth_token_version')
      .whereIn('t.role', adminOnly ? ['admin'] : ['admin', 'technician']))
      .select('ps.*');
    const results = [];
    for (const sub of subs) {
      results.push(await sendStaffAlert(sub, notification));
    }
    return summarize(results, subs.length);
  }

  // beforeDispatch runs after the subscription lookup and immediately before
  // the first provider handoff, so a caller's durable "push started" claim
  // is never burned by a lookup that failed or found nothing to send.
  // beforeHandoff is a staleness check at EVERY device's final boundary:
  // right before each web-push/APNs leg, and inside FCM after its OAuth
  // fetch (fcm.js shouldContinue), which can take most of a send window. A
  // false answer skips that device and every later one — the tech's lock
  // screen should end on the newer change's own push, not this one.
  async sendToAdminUsers(adminUserIds, notificationForUser, opts = {}) {
    const { beforeDispatch, beforeHandoff, deliveredSubscriptionIds, onDelivered } = opts;
    const ids = [...new Set((adminUserIds || []).filter(Boolean))];
    if (ids.length === 0) return summarize([], 0);
    const registered = await staffMfaPushFilter(db('push_subscriptions as ps')
      .join('technicians as t', 'ps.admin_user_id', 't.id')
      .whereIn('ps.admin_user_id', ids)
      .where({ 'ps.active': true, 't.active': true })
      .whereRaw('ps.staff_token_version = t.auth_token_version')
      .whereIn('t.role', ['admin', 'technician']))
      .select('ps.*');
    // Milestones reserve a daily slot at handoff, only for a usable transport.
    const subs = opts.staffMilestone ? registered.filter((sub) => milestoneDeviceReady(sub, opts)) : registered;
    if (subs.length && typeof beforeDispatch === 'function' && (await beforeDispatch()) === false) {
      return { ...summarize([], subs.length), superseded: true };
    }
    const results = [];
    const delivered = new Set(deliveredSubscriptionIds);
    let superseded = false;
    // A throw stops the remaining devices, as FCM's shouldContinue already
    // treats one — it never rejects the fan-out, which would discard the
    // earlier devices' results (and deliveredSubscriptionIds).
    const stillCurrent = beforeHandoff
      ? async (sub) => {
        if (superseded) return false;
        try {
          if ((await beforeHandoff(sub)) === false) superseded = true;
        } catch (err) {
          logger.warn(`[push] beforeHandoff failed (${err.code || err.name || 'error'}); remaining devices skipped`);
          superseded = true;
        }
        return !superseded;
      }
      : null;
    for (const sub of subs) {
      const leg = { subscriptionId: sub.id, platform: sub.platform };
      if (delivered.has(sub.id)) {
        results.push({ sent: true, deduped: true, ...leg });
        continue;
      }
      // Android defers the check to FCM's post-OAuth boundary (below).
      if (stillCurrent && sub.platform !== 'android' && !(await stillCurrent(sub))) {
        results.push({ sent: false, skipped: true, reason: 'superseded', ...leg });
        continue;
      }
      const notification = typeof notificationForUser === 'function'
        ? notificationForUser(sub.admin_user_id, sub)
        : notificationForUser;
      const result = await sendStaffAlert(sub, notification, stillCurrent ? { shouldContinue: () => stillCurrent(sub) } : undefined)
        .catch(() => ({ sent: false, failed: true, reason: 'provider_failure' }));
      results.push({ ...result, ...leg });
      if (result.sent) {
        delivered.add(sub.id);
        tellDelivered(onDelivered, sub);
      }
    }
    return { ...summarize(results, subs.length),
      ...(superseded ? { superseded: true } : {}),
      ...(deliveredSubscriptionIds ? { deliveredSubscriptionIds: [...delivered] } : {}),
    };
  }

  async sendToAdminUser(adminUserId, notification, opts = {}) {
    return this.sendToAdminUsers([adminUserId], notification, opts);
  }

  // Takes handled alerts off one Waves Admin iPhone, with nothing shown (shown-alerts.js).
  async takeDownAlerts(sub, keys) {
    return sendSubscription(sub, { clearAlerts: keys });
  }

  // One spoken alert to one Waves Admin iPhone (spoken-alert-push.js).
  async sendToPhone(sub, notification) {
    return sendSubscription(sub, notification);
  }

  async deactivateStaffUser(adminUserId, connection = db) {
    if (!adminUserId) return 0;
    return connection('push_subscriptions')
      .where({ admin_user_id: adminUserId, active: true })
      .update({ active: false });
  }
}

// Two-step sign-in (GATE_ADMIN_MFA, read at call time): the same rule
// adminAuthenticate applies to requests — an enrolled account's device
// registered by a session that never passed the code gets no staff push, and
// under GATE_ADMIN_MFA_ENFORCE neither does an admin still owed enrollment.
// Gate off = the query is unchanged.
function staffMfaPushFilter(query) {
  const { adminMfaLive, adminMfaEnforceLive } = require('./staff-mfa');
  if (!adminMfaLive()) return query;
  const scoped = query.whereRaw('(t.mfa_enabled_at IS NULL OR ps.staff_mfa = true)');
  if (!adminMfaEnforceLive()) return scoped;
  return scoped.whereRaw("NOT (t.role = 'admin' AND t.mfa_enabled_at IS NULL)");
}

// A holder device's accepted leg — the only kind that marks a bell accepted.
function acceptedHolderLeg(sub, result) {
  return Boolean(result.sent) && !sub.contact_phone_key;
}

// The stats a caller reads (push_first's "delivered, skip the SMS"; the
// bell's acceptance) describe the HOLDER's devices only (codex #6364 r1 P1):
// a contact device's accepted push never stands in for a holder whose own
// device failed. Contact legs are accounted apart, under `contactDevices`,
// present only when a contact device was in the fan-out.
// What each fan-out leg carries for summarizeFanOut.
function legMeta(sub) {
  return { contactDevice: Boolean(sub.contact_phone_key) };
}

function summarizeFanOut(results) {
  const holder = results.filter((r) => !r.contactDevice);
  const contact = results.filter((r) => r.contactDevice);
  const stats = summarize(holder, holder.length);
  if (contact.length) stats.contactDevices = summarize(contact, contact.length);
  return stats;
}

function summarize(results, subscriptions) {
  const retryable = results.filter((result) => result.retryable);
  return {
    subscriptions,
    sent: results.filter((r) => r.sent).length,
    expired: results.filter((r) => r.expired).length,
    failed: results.filter((r) => r.failed).length,
    skipped: results.filter((r) => r.skipped).length,
    ...(retryable.length ? { retryable: retryable.length,
      retryAfterMs: Math.max(60000, ...retryable.map((result) => Number(result.retryAfterMs) || 0)) } : {}),
    results,
  };
}

const service = new PushNotificationService();
service.PUSH_HEARTBEAT_HOURS = PUSH_HEARTBEAT_HOURS;
// Whose devices a customer's pushes may reach, and whether the customer has app pushes on: the one answer
// the Lock Screen card's registration route (routes/push.js) shares with the fan-out above.
service.customerPushContext = customerPushContext;
// Exposed for unit tests (platform routing); not part of the public API.
service._sendSubscription = sendSubscription;
// The staff push lookup's two-step filter, for a caller that rereads a staff
// member's devices at a handoff (tech-visit-notifications namedDevices).
service.staffMfaPushFilter = staffMfaPushFilter;
// The saved property a push is ABOUT (uncapped codex r1s P1 — the producer
// half of the lane's push item, pulled forward from PR 3): a composer that
// knows the house passes notification.propertyId; one that only knows the
// visit (appointmentId = scheduled_services.id, which every appointment
// message carries through sendCustomerMessage → twilio → push routing) gets
// it resolved here, ONCE, instead of at thirty composer sites. An unstamped
// visit resolves to nothing — the profile-only link, which the app reads as
// the profile's PRIMARY: exactly the house an unstamped visit belongs to.
// Best-effort: a lookup failure sends the profile-only link, never blocks
// the push. The visit must belong to the recipient profile.
async function resolveNotificationPropertyId(customerId, notification) {
  // Gate off (or rolled back): the app's list is profile-shaped and cannot
  // honor a house — a hint would only make the tap read "unavailable"
  // (uncapped codex r1t P1). Profile-only link, today's behavior.
  if (!appPropertyScopeEnabled()) return null;
  if (notification?.propertyId) return String(notification.propertyId);
  if (!notification?.appointmentId) return null;
  try {
    const row = await db('scheduled_services')
      .where({ id: notification.appointmentId, customer_id: customerId })
      .first('property_id');
    return row && row.property_id ? String(row.property_id) : null;
  } catch (err) {
    logger.warn(`[push] property lookup for appointment ${notification.appointmentId} failed: ${err.message}`);
    return null;
  }
}
function pushLinkQualificationEnabled() {
  return gateEnvValue('GATE_CUSTOMER_APP_NOTIFICATIONS') || appPropertyScopeEnabled();
}
service.resolveNotificationPropertyId = resolveNotificationPropertyId;
service.pushLinkQualificationEnabled = pushLinkQualificationEnabled;
service._resolveNotificationPropertyId = resolveNotificationPropertyId;

module.exports = service;
