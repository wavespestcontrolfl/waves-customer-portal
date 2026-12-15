/**
 * Customer-facing native push routes (iOS / APNs + Android / FCM).
 *
 *   POST /api/push/native-subscribe    — register an APNs (iOS) or FCM (Android) device token
 *   POST /api/push/native-unsubscribe  — deactivate a device token
 *
 * The browser/web-push subscribe path lives in admin-push.js + the
 * client lib/push-subscribe.js helper. This file is only for the native
 * Capacitor shell (client/src/native/nativePush.js posts here). It is scoped
 * to the customer session — the native apps we ship are the customer app.
 */
const express = require('express');
const router = express.Router();
const db = require('../models/db');
const { authenticate } = require('../middleware/auth');

router.use(authenticate);

router.get('/status', async (req, res, next) => {
  try {
    const { gateEnvValue } = require('../config/feature-gates');
    res.set('Cache-Control', 'no-store');
    if (!gateEnvValue('GATE_CUSTOMER_APP_NOTIFICATIONS')) return res.json({ available: false });
    // A contact session (contact login) asks about ITS devices only.
    const status = await require('../services/push-notifications')
      .customerStatus(req.customerId, undefined, { contactKey: req.contactSession?.phoneKey || null });
    return res.json({ available: true, ...status });
  } catch (err) { next(err); }
});

function preservedAndroidChannels(prevSub, knownAndroidChannels) {
  if (!prevSub) return [];
  try {
    const parsed = typeof prevSub.subscription_data === 'string'
      ? JSON.parse(prevSub.subscription_data)
      : prevSub.subscription_data;
    if (!Array.isArray(parsed?.disabledChannels)) return [];
    return [...new Set(parsed.disabledChannels.filter((id) => typeof id === 'string' && knownAndroidChannels.has(id)))];
  } catch {
    return [];
  }
}

async function markReassignedLiveActivities(trx, prevSub, sameAccount, newContactKey, now) {
  if (!prevSub || prevSub.platform !== 'ios') return [];
  const switchedAccount = !sameAccount;
  const becameContact = prevSub.contact_phone_key == null && newContactKey != null;
  if (!switchedAccount && !becameContact) return [];
  // Scope strictly to cards targeting this reassigned iPhone whose start is pending, accepted, or
  // uncertain (a phone that definitively rejected APNs start never holds a card on this channel).
  const pendingMatch = JSON.stringify([{ device: prevSub.id, ok: null }]);
  const acceptedMatch = JSON.stringify([{ device: prevSub.id, ok: true }]);
  const uncertainMatch = JSON.stringify([{ device: prevSub.id, uncertain: true }]);
  return require('../services/visit-live-activity').markSessionsForDismissal(
    trx,
    (q) => q.where(function activeRecipientScope() {
      this.whereRaw('start_results @> ?::jsonb', [pendingMatch])
        .orWhereRaw('start_results @> ?::jsonb', [acceptedMatch])
        .orWhereRaw('start_results @> ?::jsonb', [uncertainMatch]);
    }),
    'device_reassigned',
    now,
  );
}

router.post('/native-subscribe', async (req, res, next) => {
  try {
    const { platform, token, deviceInfo, disabledChannels: rawDisabledChannels } = req.body || {};
    if (!['ios', 'android'].includes(platform)) return res.status(400).json({ error: 'unsupported platform' });
    if (!token || typeof token !== 'string') return res.status(400).json({ error: 'device token required' });

    // On Android, record any Waves notification channels the user explicitly
    // muted in OS settings (IMPORTANCE_NONE) so push-first routing falls back
    // to SMS for those channels instead of letting FCM accept a suppressed alert.
    // When disabledChannels is omitted (e.g. listChannels() failed on device or
    // older binary), preserve any previously recorded mutes on the row.
    const knownAndroidChannels = new Set(Object.values(require('../services/fcm').ANDROID_CHANNELS || {}));
    const hasChannelSnapshot = platform === 'android' && Array.isArray(rawDisabledChannels);
    const reportedDisabledChannels = hasChannelSnapshot
      ? [...new Set(rawDisabledChannels.filter((id) => typeof id === 'string' && knownAndroidChannels.has(id)))]
      : [];

    // deviceInfo is optional client metadata — only trust it if it's a string,
    // else fall back to the user-agent. Guards against a non-string (e.g. a JSON
    // object) 500ing on .slice() before the token is saved.
    const safeDeviceInfo = (typeof deviceInfo === 'string' && deviceInfo) || req.headers['user-agent'] || (platform === 'android' ? 'Android' : 'iOS');

    const baseRow = {
      customer_id: req.customerId,
      role: 'customer',
      platform,
      device_token: token,
      device_info: safeDeviceInfo.slice(0, 100),
      active: true,
      // Whose device this is (contact login, GATE_CONTACT_LOGIN): the
      // contact's phone key, or NULL for the account holder. Re-stamped on
      // every registration (and in the merge below) so a device changing
      // hands between a contact and the holder never keeps the old stamp.
      contact_phone_key: req.contactSession ? req.contactSession.phoneKey : null,
    };

    // Serialize against DELETE /api/auth/account and visit-live-activity startCard using the
    // canonical lock order: customers -> push_subscriptions -> live_activity_sessions.
    const txResult = await db.transaction(async (trx) => {
      const customer = await trx('customers')
        .where({ id: req.customerId })
        .forUpdate()
        .first('id', 'deleted_at', 'account_id');
      if (!customer || customer.deleted_at) return null;

      const prevSub = await trx('push_subscriptions')
        .where({ device_token: token })
        .forUpdate()
        .first('id', 'customer_id', 'contact_phone_key', 'platform', 'subscription_data');
      const prevCustomer = prevSub && String(prevSub.customer_id) !== String(customer.id)
        ? await trx('customers').where({ id: prevSub.customer_id }).first('id', 'account_id')
        : customer;
      const sameAccount = !prevSub
        || String(prevSub.customer_id) === String(customer.id)
        || Boolean(customer.account_id && prevCustomer?.account_id && String(customer.account_id) === String(prevCustomer.account_id));

      const effectiveDisabledChannels = (platform === 'android' && !hasChannelSnapshot)
        ? preservedAndroidChannels(prevSub, knownAndroidChannels)
        : reportedDisabledChannels;

      const row = {
        ...baseRow,
        // subscription_data is NOT NULL on the table; store the token (plus any
        // user-disabled Android channel IDs) as JSON so the constraint holds
        // without a schema change for the web column.
        subscription_data: JSON.stringify({
          token,
          ...(effectiveDisabledChannels.length ? { disabledChannels: effectiveDisabledChannels } : {}),
        }),
      };

      // Upsert by device_token so re-launch re-registration (or a device changing
      // hands) is idempotent and re-points the token at the current customer.
      // Clear ActivityKit Live Activity columns atomically whenever customer_id OR
      // contact_phone_key changes (account switch or holder -> contact takeover).
      const clearLiveActivityOnActorChange = (col) => {
        const sql = `CASE WHEN push_subscriptions.customer_id IS DISTINCT FROM EXCLUDED.customer_id OR push_subscriptions.contact_phone_key IS DISTINCT FROM EXCLUDED.contact_phone_key THEN NULL ELSE push_subscriptions.${col} END`;
        return typeof trx.raw === 'function' ? trx.raw(sql) : db.raw(sql);
      };
      const [inserted] = await trx('push_subscriptions')
        .insert(row)
        .onConflict('device_token')
        .merge({
          customer_id: row.customer_id,
          role: row.role,
          // Re-point platform + payload too, so a token previously stored under the
          // wrong platform (e.g. an old build that posted 'ios' on Android) self-heals
          // to the correct APNs/FCM routing on its next registration.
          platform: row.platform,
          subscription_data: row.subscription_data,
          device_info: row.device_info,
          contact_phone_key: row.contact_phone_key,
          live_activity_start_token: clearLiveActivityOnActorChange('live_activity_start_token'),
          live_activity_os_major: clearLiveActivityOnActorChange('live_activity_os_major'),
          live_activity_token_at: clearLiveActivityOnActorChange('live_activity_token_at'),
          active: true,
          // Heartbeat: registration re-fires on every app launch, so bumping
          // updated_at here makes it a "customer recently opened the app"
          // signal — push-channel-routing requires a FRESH heartbeat before a
          // push may replace an SMS (provider acceptance alone cannot prove
          // the OS will display the alert).
          updated_at: trx.fn.now(),
        })
        .returning('id');
      const pendingDismissIds = await markReassignedLiveActivities(trx, prevSub, sameAccount, row.contact_phone_key, new Date());
      return { saved: inserted, pendingDismissIds };
    });

    if (!txResult) return res.status(401).json({ error: 'Account deleted' });
    await require('../services/visit-live-activity')
      .dismissPendingSessions(txResult.pendingDismissIds)
      .catch((err) => require('../services/logger').warn(`[push] reassigned live-activity dismiss failed: ${err.message}`));
    res.json({ ok: true, id: txResult.saved?.id || txResult.saved });
  } catch (err) { next(err); }
});

router.post('/native-unsubscribe', async (req, res, next) => {
  try {
    const { token } = req.body || {};
    // A contact session (GATE_CONTACT_LOGIN) may release only the device it
    // presents: the token-less "deactivate all of my devices" form belongs to
    // the account holder, whose devices those are (codex #6363 r5 P2).
    if (req.contactSession && (!token || typeof token !== 'string')) {
      return res.status(400).json({ error: 'device token required', code: 'DEVICE_TOKEN_REQUIRED' });
    }
    // A CONTACT session's token-bearing release is keyed on the device token
    // alone, whatever row holds it (codex #6363 r7 P1): the device is
    // presenting its own token after a holder's logout failed to release it,
    // and that registration sits under the HOLDER's account — which may be
    // another account than the one this contact signed into. The token is
    // the device's own credential, so deactivating exactly it stops pushes
    // to this device only; a contact session never subscribes, so there is
    // nothing of its own to protect here.
    if (req.contactSession) {
      const deactivated = await db('push_subscriptions')
        .where({ device_token: token })
        .whereIn('platform', ['ios', 'android'])
        .update({ active: false });
      return res.json({ ok: true, deactivated: Number(deactivated) || 0 });
    }
    // Token-bearing releases are ACCOUNT-scoped: this device is presenting
    // its own token, and after a failed property re-point the row can sit
    // under a SIBLING profile of the same account — a release scoped to the
    // current profile would zero-row forever while the orphan row keeps
    // accepting invisible pushes. Never cross accounts. Token-less releases
    // (deactivate all of MY devices) stay scoped to the current profile —
    // account-wide would kill the household's other devices.
    let customerScope = [req.customerId];
    if (token) {
      const accountId = req.accountId || req.customer?.account_id || null;
      if (accountId) {
        const siblings = await db('customers')
          .where({ account_id: accountId })
          .select('id')
          .catch(() => []);
        if (siblings.length) customerScope = siblings.map((r) => r.id);
      }
    }
    const q = db('push_subscriptions').whereIn('customer_id', customerScope).whereIn('platform', ['ios', 'android']);
    if (token) q.andWhere({ device_token: token });
    // A holder's release never touches a contact's device rows (a contact's
    // own release is the exact-token form above).
    q.whereNull('contact_phone_key');
    // deactivated count matters to the client: zero rows means this token
    // is not held by any profile the session may release — keep local
    // memory so a later re-point can supersede the row.
    const deactivated = await q.update({ active: false });
    res.json({ ok: true, deactivated: Number(deactivated) || 0 });
  } catch (err) { next(err); }
});

// An ActivityKit push-to-start token is the hex form of the token data the iPhone hands the app.
const LIVE_ACTIVITY_START_TOKEN = /^[0-9a-f]{32,512}$/i;

// "18.5.1" -> 18. Anything else -> null (the phone then gets no card: channel updates need iOS 18).
function iosMajorOf(osVersion) {
  const major = Number.parseInt(String(osVersion || '').split('.')[0], 10);
  return Number.isInteger(major) && major > 0 && major < 1000 ? major : null;
}

// POST /api/push/live-activity-token: the iPhone app reports what the server needs to start the Lock Screen
// visit card on it (GATE_VISIT_LIVE_ACTIVITY): its ActivityKit push-to-start token and its iOS version.
// Contract: docs/mobile/live-activity.md.
//
// The values are stored on THIS phone's own registration row, named by the APNs device token the same app
// posted to /native-subscribe, so the card follows that row's whole life (sign-out, notification permission
// off, a property switch). Only an active account-holder iPhone row inside the session's own device scope
// (the scope every customer push uses) is written; a contact session cannot reach this route at all
// (middleware/auth.js). `enabled: false` (Live Activities off in iOS Settings) or no start token clears the
// stored token. Gate off = nothing is stored.
router.post('/live-activity-token', async (req, res, next) => {
  try {
    res.set('Cache-Control', 'no-store');
    const { deviceToken, startToken, osVersion, enabled } = req.body || {};
    if (!deviceToken || typeof deviceToken !== 'string' || deviceToken.length > 512) {
      return res.status(400).json({ error: 'device token required' });
    }
    const clearing = enabled === false || startToken == null || startToken === '';
    if (!clearing && (typeof startToken !== 'string' || !LIVE_ACTIVITY_START_TOKEN.test(startToken))) {
      return res.status(400).json({ error: 'start token is not valid' });
    }
    if (!require('../config/feature-gates').visitLiveActivityLive()) return res.json({ ok: true, stored: false });

    const context = await require('../services/push-notifications').customerPushContext(req.customerId);
    if (!context) return res.json({ ok: true, stored: false });
    const token = clearing ? null : startToken.toLowerCase();
    const updated = await db('push_subscriptions')
      .whereIn('customer_id', context.ids)
      .where({ device_token: deviceToken, platform: 'ios', role: 'customer', active: true })
      .whereNull('contact_phone_key')
      .update({
        live_activity_start_token: token,
        live_activity_os_major: token ? iosMajorOf(osVersion) : null,
        live_activity_token_at: db.fn.now(),
      });
    return res.json({ ok: true, stored: Boolean(token) && Number(updated) > 0 });
  } catch (err) { return next(err); }
});

module.exports = router;
