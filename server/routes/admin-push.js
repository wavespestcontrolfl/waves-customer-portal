/**
 * Admin push notification routes.
 *
 *   GET    /api/admin/push/vapid-key             — public key for browser subscribe
 *   POST   /api/admin/push/subscribe              — register a browser subscription
 *   POST   /api/admin/push/unsubscribe            — remove a subscription
 *   GET    /api/admin/push/notifications          — bell list (paginated)
 *   GET    /api/admin/push/notifications/unread   — unread count for badge
 *   POST   /api/admin/push/notifications/:id/read — mark one read
 *   POST   /api/admin/push/notifications/read-all — mark all read
 *   GET    /api/admin/push/preferences            — load this user's prefs
 *   PUT    /api/admin/push/preferences            — bulk update prefs
 *   GET    /api/admin/push/alert-settings         — this login's alerts and what it picked
 *   PUT    /api/admin/push/alert-settings         — save one pick { id, level }
 *   GET    /api/admin/push/spoken                 — spoken alerts in the glasses: on/off, and today's list
 *   PUT    /api/admin/push/spoken                 — turn them on or off
 *   POST   /api/admin/push/spoken/receipts        — what this user's iPhone did with each one
 *   PUT    /api/admin/push/spoken/:id/not-useful  — mark one not useful
 *   POST   /api/admin/push/test                    — fire a test notification to current user
 */
const express = require('express');
const crypto = require('crypto');
const router = express.Router();
const db = require('../models/db');
const { listTriggers, TRIGGER_REGISTRY } = require('../services/notification-triggers');
const {
  OVERRIDABLE_CATEGORY_SET, DEFAULT_ON_CATEGORIES,
  clearOverrideCache, isBellPolicyEnabled, _private: bellPolicyPrivate,
} = require('../services/notification-bell-policy');
const { readAlertSettings, saveAlertChoice } = require('../services/alert-choices');
const PushService = require('../services/push-notifications');
const spokenPush = require('../services/spoken-alert-push');
const { STAFF_APP_BUNDLE_ID } = require('../services/apns');
const {
  adminAuthenticate,
  requireAdmin,
  requireTechOrAdmin,
  staffTokenVersionMatches,
} = require('../middleware/admin-auth');
const { isStaffTokenRevoked } = require('../services/staff-token-revocation');
const { ibFullAccess } = require('../services/intelligence-bar/ib-access');

// VAPID public key is public by design (browsers need it to subscribe).
// Keep this endpoint UNAUTHENTICATED so an expired admin token can't
// silently break "Enable push" with a 401 that looks like a missing key.
router.get('/vapid-key', (req, res) => {
  const key = (process.env.VAPID_PUBLIC_KEY || '').trim();
  res.json({
    publicKey: key || null,
    configured: !!key && !!(process.env.VAPID_PRIVATE_KEY || '').trim(),
  });
});

// Admin-only diagnostic — reveals whether the server sees the env vars,
// without leaking the private key. Hit this from the browser console
// when push fails to confirm what's actually loaded.
router.get('/diagnostics', adminAuthenticate, requireAdmin, (req, res) => {
  const pushStatus = PushService.status();
  res.json({
    vapid_public_key_set: !!(process.env.VAPID_PUBLIC_KEY || '').trim(),
    vapid_public_key_length: (process.env.VAPID_PUBLIC_KEY || '').trim().length,
    vapid_private_key_set: !!(process.env.VAPID_PRIVATE_KEY || '').trim(),
    vapid_private_key_length: (process.env.VAPID_PRIVATE_KEY || '').trim().length,
    vapid_subject: (process.env.VAPID_SUBJECT || '').trim() || 'mailto:contact@wavespestcontrol.com (default)',
    web_push_loaded: (() => { try { require('web-push'); return true; } catch { return false; } })(),
    apns_configured: Boolean(pushStatus.apns?.configured),
    fcm_configured: Boolean(pushStatus.fcm?.configured),
    node_env: process.env.NODE_ENV || 'unset',
  });
});

// Subscription and preference operations require a signed-in admin portal user.
router.use(adminAuthenticate, requireTechOrAdmin);

// The staff row a push registration binds to, revalidated under its row lock:
// credential mutations either commit first and reject this stale request, or
// wait and deactivate the newly registered subscription after this
// transaction commits. Null when the session no longer stands.
async function lockCurrentStaff(trx, req) {
  const technician = await trx('technicians')
    .where({ id: req.technicianId })
    .forUpdate()
    .first('id', 'active', 'role', 'auth_token_version', 'must_change_password');
  if (
    !technician
    || !technician.active
    || !['admin', 'technician'].includes(technician.role)
    || technician.must_change_password
    || !staffTokenVersionMatches(req.staffToken, technician)
    || await isStaffTokenRevoked(req.staffToken?.jti, trx)
  ) {
    return null;
  }
  return technician;
}

async function subscribe(req, res, next) {
  try {
    const { subscription, deviceInfo } = req.body;
    if (!subscription?.endpoint) return res.status(400).json({ error: 'subscription required' });

    const adminUserId = req.technicianId;
    const subData = JSON.stringify(subscription);
    const userAgent = typeof req.headers['user-agent'] === 'string'
      ? req.headers['user-agent'].slice(0, 100)
      : null;
    const safeDeviceInfo = typeof deviceInfo === 'string' && deviceInfo
      ? deviceInfo.slice(0, 100)
      : userAgent;

    // Match the existing row by ENDPOINT, not the full subscription JSON.
    // The push service can rotate the encryption keys while keeping the
    // endpoint — a full-JSON match would miss the row, insert a duplicate,
    // and leave the stale row active (the server then keeps pushing to a
    // subscription whose keys no longer decrypt). Endpoint identifies the
    // device; refresh keys in place. Pre-existing duplicates (from the old
    // full-JSON-match era) are deactivated here — the senders push to
    // EVERY active row, so leaving them active means failed attempts or
    // duplicate notifications to the same device.
    const outcome = await db.transaction(async (trx) => {
      const technician = await lockCurrentStaff(trx, req);
      if (!technician) return { revoked: true };
      const staffTokenVersion = Number(technician.auth_token_version);

      // A browser Web Push endpoint belongs to one browser profile at a time:
      // deactivate any OTHER staff user's active subscription sharing this
      // exact endpoint so owner alerts never keep pushing after a hand-off on
      // a shared browser.
      await trx('push_subscriptions')
        .where({ active: true })
        .whereRaw("admin_user_id IS NOT NULL AND admin_user_id <> ? AND subscription_data::jsonb->>'endpoint' = ?", [adminUserId, subscription.endpoint])
        .update({ active: false });

      const existingRows = await trx('push_subscriptions')
        .where({ admin_user_id: adminUserId })
        .whereRaw("subscription_data::jsonb->>'endpoint' = ?", [subscription.endpoint])
        .orderBy('created_at', 'asc')
        .catch(() => []);

      if (existingRows.length) {
        const [keep, ...dupes] = existingRows;
        await trx('push_subscriptions').where({ id: keep.id }).update({
          subscription_data: subData,
          active: true,
          device_info: safeDeviceInfo || keep.device_info,
          role: technician.role,
          staff_token_version: staffTokenVersion,
          // Two-step proof of the registering session (GATE_ADMIN_MFA).
          staff_mfa: req.staffToken?.mfa === true,
        });
        if (dupes.length) {
          await trx('push_subscriptions')
            .whereIn('id', dupes.map((row) => row.id))
            .update({ active: false });
        }
        return { id: keep.id, reactivated: true };
      }

      const [row] = await trx('push_subscriptions').insert({
        admin_user_id: adminUserId,
        role: technician.role,
        subscription_data: subData,
        device_info: safeDeviceInfo,
        active: true,
        staff_token_version: staffTokenVersion,
        staff_mfa: req.staffToken?.mfa === true,
      }).returning('*');
      return { id: row.id, reactivated: false };
    });

    if (outcome.revoked) {
      return res.status(401).json({
        error: 'Session has been revoked',
        code: 'TOKEN_REVOKED',
      });
    }
    return res.json({
      ok: true,
      id: outcome.id,
      ...(outcome.reactivated ? { reactivated: true } : {}),
    });
  } catch (err) { next(err); }
}

router.post('/subscribe', subscribe);

// Waves Admin (the iOS staff app) registers its APNs device token here. The
// signed-in page posts it under its own staff session, so the app never holds
// the staff token. The row names the app's bundle and APNs environment
// (development installs use the sandbox), which the APNs sender routes by,
// and the sign-up's own id (`reg`), which a sign-out release must name.
const DEVICE_TOKEN = /^[0-9a-f]{64,200}$/i;
const SIGN_UP_ID = /^[A-Za-z0-9-]{8,64}$/;

async function nativeSubscribe(req, res, next) {
  try {
    const { token, environment, reg, clearsAlerts, speaks } = req.body || {};
    if (typeof token !== 'string' || !DEVICE_TOKEN.test(token)) {
      return res.status(400).json({ error: 'device token required' });
    }
    if (environment !== 'sandbox' && environment !== 'production') {
      return res.status(400).json({ error: 'environment must be sandbox or production' });
    }
    if (typeof reg !== 'string' || !SIGN_UP_ID.test(reg)) {
      return res.status(400).json({ error: 'sign-up id required' });
    }
    // When this sign-in ends (its token's expiry, epoch seconds): a push names
    // a visit on this iPhone only while it stands (tech-visit-notifications
    // namedDevices). The next sign-up of the token replaces it.
    const sessionExp = Number.isFinite(req.staffToken?.exp) ? req.staffToken.exp : null;
    const outcome = await db.transaction(async (trx) => {
      const technician = await lockCurrentStaff(trx, req);
      if (!technician) return { revoked: true };
      const row = {
        admin_user_id: technician.id,
        // A token belongs to one install of one app: re-point it whole.
        customer_id: null,
        contact_phone_key: null,
        role: technician.role,
        platform: 'ios',
        device_token: token,
        subscription_data: JSON.stringify({ token, topic: STAFF_APP_BUNDLE_ID, environment, reg, clears_alerts: clearsAlerts === true || undefined, speaks: speaks === true || undefined,
          session_exp: sessionExp ?? undefined, session_jti: req.staffToken?.jti, session_sid: req.staffToken?.sid }),
        device_info: 'Waves Admin (iPhone)',
        active: true,
        staff_token_version: Number(technician.auth_token_version),
        // Two-step proof of the registering session (GATE_ADMIN_MFA).
        staff_mfa: req.staffToken?.mfa === true,
      };
      const [saved] = await trx('push_subscriptions')
        .insert(row)
        .onConflict('device_token')
        .merge({ ...row, updated_at: db.fn.now() })
        .returning('id');
      return { id: saved?.id ?? saved };
    });
    if (outcome.revoked) {
      return res.status(401).json({ error: 'Session has been revoked', code: 'TOKEN_REVOKED' });
    }
    return res.json({ ok: true, id: outcome.id });
  } catch (err) { next(err); }
}

router.post('/native-subscribe', nativeSubscribe);

// The open Waves Admin page asks which of the alerts its iPhone still shows are handled (services/shown-alerts.js).
router.post('/handled-alerts', async (req, res, next) => {
  try { res.json({ handled: await require('../services/shown-alerts').handledAlerts(req.technicianId, req.body?.keys) }); }
  catch (err) { next(err); }
});

// Spoken alerts in the glasses, each staff member's own (services/spoken-alert-push.js).
router.get('/spoken', async (req, res, next) => {
  try { res.json(await spokenPush.speechSettings(req.technicianId)); } catch (err) { next(err); }
});

router.put('/spoken', async (req, res, next) => {
  try {
    if (typeof req.body?.on !== 'boolean') return res.status(400).json({ error: 'on must be true or false' });
    await spokenPush.setOn(req.technicianId, req.body.on);
    return res.json({ ok: true, on: req.body.on });
  } catch (err) { return next(err); }
});

router.post('/spoken/receipts', async (req, res, next) => {
  try {
    // The app keeps at most this many. A longer list is refused whole: the page tells the phone to forget what was saved.
    const receipts = req.body?.receipts;
    if (!Array.isArray(receipts) || receipts.length > spokenPush.RECEIPTS_MAX) return res.status(400).json({ error: `receipts must be a list of at most ${spokenPush.RECEIPTS_MAX}` });
    await spokenPush.saveReceipts(req.technicianId, receipts);
    return res.json({ ok: true });
  } catch (err) { return next(err); }
});

router.put('/spoken/:id/not-useful', async (req, res, next) => {
  try {
    if (!spokenPush.UUID_RE.test(req.params.id) || typeof req.body?.notUseful !== 'boolean') return res.status(400).json({ error: 'notUseful must be true or false' });
    const updated = await spokenPush.markNotUseful(req.technicianId, req.params.id, req.body.notUseful);
    return updated ? res.json({ ok: true }) : res.status(404).json({ error: 'Not found' });
  } catch (err) { return next(err); }
});

// Sign-out on Waves Admin: the page releases this device's sign-up before its
// credentials go, so the iPhone stops getting this staff member's alerts. It
// matches the sign-up id in the same update, so a late release cannot switch
// off a newer sign-up of the same token.
async function nativeUnsubscribe(req, res, next) {
  try {
    const { token, reg } = req.body || {};
    if (typeof token !== 'string' || !DEVICE_TOKEN.test(token)) {
      return res.status(400).json({ error: 'device token required' });
    }
    if (typeof reg !== 'string' || !SIGN_UP_ID.test(reg)) {
      return res.status(400).json({ error: 'sign-up id required' });
    }
    const deactivated = await db('push_subscriptions')
      .where({ admin_user_id: req.technicianId, device_token: token, platform: 'ios' })
      .whereRaw("subscription_data::jsonb->>'reg' = ?", [reg])
      .update({ active: false });
    return res.json({ ok: true, deactivated: Number(deactivated) || 0 });
  } catch (err) { next(err); }
}

router.post('/native-unsubscribe', nativeUnsubscribe);

async function unsubscribe(req, res, next) {
  try {
    const endpoint = typeof req.body?.endpoint === 'string' ? req.body.endpoint.trim() : '';
    const adminUserId = req.technicianId;
    if (!endpoint) {
      await db('push_subscriptions').where({ admin_user_id: adminUserId }).update({ active: false });
    } else {
      await db('push_subscriptions')
        .where({ admin_user_id: adminUserId })
        .whereRaw("subscription_data::jsonb->>'endpoint' = ?", [endpoint])
        .update({ active: false });
    }
    res.json({ ok: true });
  } catch (err) { next(err); }
}

router.post('/unsubscribe', unsubscribe);

// Bell list/read endpoints live at /api/admin/notifications (admin-notifications.js).
// This file owns push subscriptions + per-trigger preferences + test fire only.

router.get('/subscription-status', async (req, res, next) => {
  try {
    const rows = await db('push_subscriptions')
      .where({ admin_user_id: req.technicianId })
      .select('id', 'active', 'device_info', 'created_at');
    const active = rows.filter((r) => r.active).length;
    res.json({
      ok: true,
      active,
      total: rows.length,
      devices: rows.map((r) => ({
        id: r.id,
        active: !!r.active,
        deviceInfo: r.device_info,
        createdAt: r.created_at,
      })),
    });
  } catch (err) { next(err); }
});

// A technician receives (and so can mute) only the alert types the registry
// marks techVisible; the Push Settings page lists nothing else for a technician
// login (owner 2026-11-04). An admin sees every type, as before.
// Personal delivery only. Never register these with the shared admin broadcast dispatcher.
const WIN_PREFERENCE = { key: 'tech_wins', label: 'Sales, reviews and commissions · Keep Bell on for browser alerts', group: 'Scoreboard', priority: 'low' };
const techMayMute = (key) => key === WIN_PREFERENCE.key || TRIGGER_REGISTRY?.[key]?.techVisible === true;

function rowUpdatedAtMs(row) {
  if (!row?.updated_at) return 0;
  const ms = new Date(row.updated_at).getTime();
  return Number.isFinite(ms) ? ms : 0;
}

// Monotonic revision hash of an admin's persisted notification_preferences
// rows (values + updated_at timestamps). Every accepted save advances
// updated_at strictly past the prior max so even re-saving identical values
// invalidates an earlier timed-out request carrying the old expectedVersion.
// The spoken alerts line has its own switch (PUT /spoken), so it never makes this page's Save stale.
function preferencesVersion(rows) {
  const canonical = (rows || []).filter((r) => r.trigger_key !== spokenPush.PREFERENCE_KEY)
    .map((r) => `${r.trigger_key}:${r.push_enabled ? 1 : 0}:${r.bell_enabled ? 1 : 0}:${r.sound_enabled ? 1 : 0}:${rowUpdatedAtMs(r)}`)
    .sort()
    .join('|');
  return crypto.createHash('sha256').update(canonical).digest('hex').slice(0, 32);
}

// Acquire the shared per-user advisory lock inside a read transaction so a
// retry GET after a gateway timeout waits for any in-flight PUT transaction
// to commit before loading rows and computing the revision hash.
async function readAdminPreferencesRows(adminUserId) {
  if (typeof db.transaction !== 'function') {
    return db('notification_preferences').where({ admin_user_id: adminUserId });
  }
  return db.transaction(async (trx) => {
    if (typeof trx.raw === 'function') {
      await trx.raw('SELECT pg_advisory_xact_lock_shared(hashtext(?))', [`admin_push_prefs:${adminUserId}`]);
    }
    return trx('notification_preferences').where({ admin_user_id: adminUserId });
  });
}

router.get('/preferences', async (req, res, next) => {
  try {
    const adminUserId = req.technicianId;
    const denylisted = typeof isBellPolicyEnabled === 'function' && isBellPolicyEnabled()
      ? (bellPolicyPrivate?.TRIGGER_BELL_DENYLIST || new Set())
      : new Set();
    const ownerAccess = ibFullAccess(req);
    const visibleTriggers = listTriggers()
      .filter((t) => !denylisted.has(t.key))
      .filter((t) => !t.ownerOnly || ownerAccess);
    const triggers = req.techRole === 'admin' ? visibleTriggers : visibleTriggers.filter((t) => techMayMute(t.key));

    if (req.techRole === 'technician') triggers.push(WIN_PREFERENCE);
    const rows = await readAdminPreferencesRows(adminUserId);

    const byKey = new Map(rows.map((r) => [r.trigger_key, r]));
    const merged = triggers.map((t) => {
      const r = byKey.get(t.key);
      // Absent row = the trigger's default, so the page shows the live state
      // (quietByDefault triggers read OFF, not on).
      const on = !t.quietByDefault;
      return {
        ...t,
        push_enabled: r ? r.push_enabled !== false : on,
        bell_enabled: r ? r.bell_enabled !== false : on,
        sound_enabled: r ? r.sound_enabled !== false : on,
      };
    });
    // Bell-category overrides ('category:<cat>' pseudo-keys) for the admin
    // bell policy (GATE_ADMIN_BELL_POLICY). Default OFF — no row means the
    // category stays silenced while the gate is on. ADMIN-ONLY on read as
    // well as write: the PUT 403s category keys from techs, so returning
    // them here would make the settings page unsavable for technicians
    // (the client round-trips whatever it received).
    const bellCategories = req.techRole === 'admin'
      ? [...OVERRIDABLE_CATEGORY_SET].map((cat) => {
        const r = byKey.get(`category:${cat}`);
        return {
          key: `category:${cat}`,
          category: cat,
          // Absent row = the policy default: off for most categories, ON for
          // the default-on set (so the page shows the live state and a
          // round-trip save cannot silently create an "off" override).
          bell_enabled: r ? r.bell_enabled === true : DEFAULT_ON_CATEGORIES.has(cat),
        };
      })
      : [];
    res.json({ preferences: merged, bellCategories, version: preferencesVersion(rows) });
  } catch (err) { next(err); }
});

router.put('/preferences', async (req, res, next) => {
  try {
    const adminUserId = req.technicianId;
    const updates = Array.isArray(req.body.preferences) ? req.body.preferences : [];
    const expectedVersion = typeof req.body.expectedVersion === 'string' && req.body.expectedVersion
      ? req.body.expectedVersion
      : null;

    // INSERT ... ON CONFLICT replaces the previous select-then-insert
    // shape — two tabs saving the same trigger key simultaneously can't
    // race past each other now (the unique constraint on
    // (admin_user_id, trigger_key) is enforced atomically by Postgres).
    // 'category:<cat>' pseudo-keys are the bell-policy category overrides —
    // validate against the fixed list BEFORE writing anything so a typo'd
    // key can't take a notification_preferences slot the policy then reads.
    for (const u of updates) {
      if (typeof u.key === 'string' && u.key.startsWith('category:')) {
        const cat = u.key.slice('category:'.length);
        if (!OVERRIDABLE_CATEGORY_SET.has(cat)) {
          return res.status(400).json({ error: `Unknown bell category: ${cat}` });
        }
        // Category overrides re-open the SHARED admin bell — owner
        // controls, admin role only. Techs keep their per-user push/sound
        // preferences; they don't get to widen the global bell.
        if (req.techRole !== 'admin') {
          return res.status(403).json({ error: 'Bell category overrides require the admin role' });
        }
      }
    }
    let touchedCategoryKey = false;
    const outcome = await db.transaction(async (trx) => {
      if (typeof trx.raw === 'function') {
        await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [`admin_push_prefs:${adminUserId}`]);
      }
      const prefsTable = trx('notification_preferences');
      const currentRows = typeof prefsTable?.where === 'function'
        ? await prefsTable.where({ admin_user_id: adminUserId })
        : null;
      if (expectedVersion) {
        const currentVersion = preferencesVersion(currentRows || []);
        if (currentVersion !== expectedVersion) {
          return { conflict: true, version: currentVersion };
        }
      }
      const prevMaxMs = (currentRows || []).reduce((max, r) => Math.max(max, rowUpdatedAtMs(r)), 0);
      const saveAt = new Date(Math.max(Date.now(), prevMaxMs + 1));
      const ownerAccess = ibFullAccess(req);
      for (const u of updates) {
        if (!u.key) continue;
        // A technician mutes only the types it can receive; any other key is skipped.
        if (req.techRole !== 'admin' && !techMayMute(u.key)) continue;
        // Owner-only triggers (e.g. business card spend & regulatory alerts) are private to full-access owner logins.
        if (TRIGGER_REGISTRY[u.key]?.ownerOnly && !ownerAccess) continue;
        const isCategoryKey = typeof u.key === 'string' && u.key.startsWith('category:');
        // Category rows only carry bell_enabled (push/sound are meaningless
        // for the bell policy) — store the other flags as true so the
        // /diagnose "disabled prefs" check doesn't flag them as muted pushes.
        const row = isCategoryKey
          ? { push_enabled: true, bell_enabled: !!u.bell_enabled, sound_enabled: true }
          : {
            push_enabled: !!u.push_enabled,
            bell_enabled: !!u.bell_enabled,
            sound_enabled: !!u.sound_enabled,
          };
        await trx('notification_preferences')
          .insert({
            admin_user_id: adminUserId,
            trigger_key: u.key,
            ...row,
            created_at: saveAt,
            updated_at: saveAt,
          })
          .onConflict(['admin_user_id', 'trigger_key'])
          // This page knows no level: what it saves counts by its switches again (alert-choices.js levelOf).
          .merge({ ...row, level: null, updated_at: saveAt });
        if (isCategoryKey) touchedCategoryKey = true;
      }
      if (!expectedVersion) return { conflict: false, version: null };
      const afterRows = await trx('notification_preferences').where({ admin_user_id: adminUserId });
      return { conflict: false, version: preferencesVersion(afterRows) };
    });
    if (outcome.conflict) {
      return res.status(409).json({
        error: 'Notification preferences changed on the server. Reload and try again.',
        code: 'VERSION_CONFLICT',
        version: outcome.version,
      });
    }
    // Apply an override toggle immediately instead of after the policy's
    // ~60s cache window.
    if (touchedCategoryKey) clearOverrideCache();
    res.json({ ok: true, ...(outcome.version ? { version: outcome.version } : {}) });
  } catch (err) { next(err); }
});

// The notification settings page (services/alert-choices.js): one login's lanes, and one pick saved per tap.
const viewerOf = (req) => ({ role: req.techRole, fullAccess: ibFullAccess(req) });

router.get('/alert-settings', async (req, res, next) => {
  try {
    res.json(await readAlertSettings(req.technicianId, viewerOf(req)));
  } catch (err) { next(err); }
});

router.put('/alert-settings', async (req, res, next) => {
  try {
    const { id, level } = req.body || {};
    if (!(await saveAlertChoice(req.technicianId, viewerOf(req), { id, level }))) {
      return res.status(400).json({ error: 'That alert cannot be set that way.' });
    }
    res.json({ ok: true });
  } catch (err) { next(err); }
});

router.post('/test', async (req, res, next) => {
  try {
    const preview = req.body?.preview;
    if (preview !== undefined && preview !== 'irrigation') {
      return res.status(400).json({ error: 'Unknown notification preview' });
    }
    const status = PushService.status();
    const webConfigured = Boolean(status.available && status.configured);
    const apnsConfigured = Boolean(status.apns?.configured);
    const fcmConfigured = Boolean(status.fcm?.configured);
    if (!webConfigured && !apnsConfigured && !fcmConfigured) {
      return res.status(503).json({
        ok: false,
        error: status.error || 'No push transport (Web Push, APNs, or FCM) is configured on the server',
        status,
      });
    }

    const result = await PushService.sendToAdminUser(req.technicianId, {
      title: preview === 'irrigation' ? 'Your weekly watering plan' : 'Waves test notification',
      body: preview === 'irrigation'
        ? 'Preview only: Your watering plan is ready. Check this week’s watering guidance in the Waves app.'
        : 'Push is working on this device.',
      url: '/admin/today/more#notifications',
      tag: preview === 'irrigation' ? 'waves-irrigation-preview' : 'waves-test',
      priority: 'normal',
      vibrate: [150],
      silent: false,
    });
    if (result.sent === 0) {
      return res.status(409).json({
        ok: false,
        sent: 0,
        result,
        error: result.subscriptions === 0
          ? 'No active push subscription found for this admin user. Enable push on this iPhone first.'
          : 'No push notifications were delivered. The stored subscription may be expired; disable and re-enable push on this device.',
      });
    }
    res.json({ ok: true, sent: result.sent, result, message: 'Test notification delivered' });
  } catch (err) { next(err); }
});

module.exports = router;
module.exports._handlers = { subscribe, nativeSubscribe, nativeUnsubscribe, unsubscribe };
