/**
 * Native (iOS + Android) push registration for the Capacitor shell.
 *
 * Uses the real Capacitor plugin APIs. `@capacitor/core` is web-safe — its
 * `isNativePlatform()` returns false in a browser — and gates everything. The
 * heavier `@capacitor/push-notifications` is dynamically imported only on the
 * native platform; importing it is what registers its JS proxy on
 * `window.Capacitor.Plugins` (compiling the native plugin alone does NOT — Codex
 * P1 on #1963). On the web this module is an inert no-op.
 *
 * Flow:
 *   1. requestPermissions() → register() (registers with APNs on iOS, FCM on Android)
 *   2. 'registration' event fires with the device token (APNs token / FCM token)
 *   3. POST the token to the backend with the REAL platform ('ios'|'android') so it
 *      routes to APNs vs FCM. A fresh install lands on /login unauthenticated, so if
 *      no JWT exists yet the token is cached and flushNativePushToken() (wired into
 *      the auth flow) posts it after login.
 *
 * The web push path (lib/push-subscribe.js + /admin/push/subscribe) is untouched.
 */
import api, { tokenSessionIdentity, sameRequestSession } from '../utils/api';
import { isNativeApp, nativePlatform } from './platform';
import { navigateToCustomerUrl } from './nativeLinks';
import { reportError } from '../lib/reportError';
import { reportPushOpen } from '../lib/portalActivity';
import { reportVisitCard } from './visitCard';

export { isNativeApp };

let pendingToken = null;
// Last token this session posted (or tried to). Capacitor's 'registration'
// event only fires once per app session, so logout/login and property
// switches must reuse it to deactivate/re-point the subscription. Persisted
// so a logout in a LATER app session (no registration event yet) can still
// scope the unsubscribe to this device's token.
let lastToken = null;
const LAST_TOKEN_KEY = 'waves_native_push_token';
// A denied-permission revocation that could not be confirmed yet (signed
// out, offline, or zero-row) — persisted so the next login or launch
// retries it instead of leaving a heartbeated token silently active.
const PENDING_REVOKE_KEY = 'waves_native_push_revoke_pending';
let listenersBound = false;
let listenersBindPromise = null;
let pushPluginPromise = null;
// Logout's unsubscribe request while it's on the wire. postToken() awaits it
// so a quick logout→login re-subscribe can't reach the server first and then
// be deactivated when the older unsubscribe lands.
let inflightDeactivation = null;
// Serializes concurrent postToken() calls so two registrations for the same
// device never race each other on the wire.
let registrationQueue = Promise.resolve();
// Monotonic epoch incremented whenever logout begins so any in-flight
// registration awaiting async plugin work (e.g. listChannels) aborts before
// touching the server, or cleans up with its captured JWT if it was already
// on the wire when logout ran.
let registrationEpoch = 0;
// Captures the signing-out session JWT so any registration callback arriving
// *during* logout is also refused until a different authenticated session starts.
let signingOutJwt = null;
const registrationWaiters = new Set();

function finishRegistration(state) {
  for (const finish of registrationWaiters) finish(state);
  registrationWaiters.clear();
}

function rememberToken(token) {
  lastToken = token;
  try { localStorage.setItem(LAST_TOKEN_KEY, token); } catch { /* storage unavailable */ }
}

function rememberedToken() {
  if (lastToken) return lastToken;
  try { return localStorage.getItem(LAST_TOKEN_KEY) || null; } catch { return null; }
}

function authToken() {
  if (typeof localStorage === 'undefined') return '';
  // Customer-only: this is the customer App Store app. Staff/tech use the
  // separate WavesPay app, and /admin + /tech are redirected out of the native
  // shell, so we never register a staff token here (no admin-token fallback —
  // that would leave a staff APNs token stranded since the customer login flow
  // is the only flush path).
  return localStorage.getItem('waves_token') || '';
}

async function readDisabledAndroidChannels() {
  if (nativePlatform() !== 'android') return null;
  try {
    const { PushNotifications } = await pushPlugin();
    if (typeof PushNotifications?.listChannels !== 'function') return null;
    const res = await PushNotifications.listChannels();
    if (!Array.isArray(res?.channels)) return null;
    const known = new Set(ANDROID_NOTIFICATION_CHANNELS.map((c) => c.id));
    return res.channels
      .filter((ch) => known.has(ch?.id) && Number(ch?.importance) === 0)
      .map((ch) => ch.id)
      .sort();
  } catch {
    return null;
  }
}

function postToken(token) {
  rememberToken(token);
  const jwt = authToken();
  if (!jwt) {
    // Not authenticated yet — hold the token; the login flow flushes it.
    pendingToken = token;
    return Promise.resolve(false);
  }
  const epoch = registrationEpoch;
  if (registrationAborted(epoch, jwt)) return Promise.resolve(false);
  const run = registrationQueue.catch(() => {}).then(() => postTokenSerialized(token, epoch));
  registrationQueue = run;
  return run;
}

function isSigningOutSession(jwt) {
  if (!signingOutJwt || !jwt) return false;
  if (jwt === signingOutJwt) return true;
  const a = tokenSessionIdentity(jwt);
  const b = tokenSessionIdentity(signingOutJwt);
  return Boolean(a && b && sameRequestSession(a, b));
}

function registrationAborted(epoch, jwt = authToken()) {
  return epoch !== registrationEpoch || !jwt || isSigningOutSession(jwt);
}

async function postTokenSerialized(token, epoch) {
  rememberToken(token);
  const jwt = authToken();
  if (!jwt) {
    // Not authenticated yet — hold the token; the login flow flushes it.
    pendingToken = token;
    return false;
  }
  if (registrationAborted(epoch, jwt)) return false;
  // Post the real platform so the backend routes iOS tokens to APNs and Android
  // tokens to FCM. (On Android, Capacitor's 'registration' event delivers an FCM
  // token here.) Default to 'ios' for anything non-Android (this only runs on a
  // native platform — initNativePush gates on isNativeApp).
  const platform = nativePlatform() === 'android' ? 'android' : 'ios';
  const disabledChannels = platform === 'android' ? await readDisabledAndroidChannels() : null;
  if (registrationAborted(epoch)) return false;
  try {
    if (inflightDeactivation) await inflightDeactivation;
    // Re-check after awaiting deactivation (and listChannels above): if logout
    // started in the meantime, abort cleanly so we never reactivate the prior
    // customer's notifications after unsubscribe.
    if (registrationAborted(epoch)) return false;
    await api.request('/push/native-subscribe', {
      method: 'POST',
      body: JSON.stringify({
        platform,
        token,
        deviceInfo: `${platform} · WavesApp`,
        // Send disabledChannels ONLY when listChannels() succeeded (including []
        // to clear prior mutes); omit on lookup failure so the server preserves
        // any previously reported mutes.
        ...(disabledChannels !== null ? { disabledChannels } : {}),
      }),
    });
    if (registrationAborted(epoch, jwt)) {
      // Logout started while /push/native-subscribe was already on the wire and
      // may have cleared localStorage tokens. Await cleanup inside the serialized
      // registration queue so a quick same-account re-login never starts a fresh
      // subscribe before this late unsubscribe finishes.
      await api.request('/push/native-unsubscribe', {
        method: 'POST',
        headers: { Authorization: `Bearer ${jwt}` },
        body: JSON.stringify({ token }),
      }).catch(() => {});
      return false;
    }
    const currentJwt = authToken();
    if (currentJwt !== jwt && !sameRequestSession(tokenSessionIdentity(jwt), tokenSessionIdentity(currentJwt))) return false;
    pendingToken = null;
    // The Lock Screen visit card rides on this registration: the server keeps the card's start token on
    // the row this request just wrote. iPhone only; a no-op in an app version without the card.
    if (platform === 'ios') void reportVisitCard(token);
    return true;
  } catch (err) {
    if (epoch !== registrationEpoch) return false;
    console.warn('[nativePush] token registration failed:', err?.message || err);
    pendingToken = token; // retry on next flush
    return false;
  }
}

function pushPlugin() {
  if (!pushPluginPromise) {
    // Keep the module wrapper: the Capacitor proxy has a callable `then`.
    // Resolving a promise with that proxy stalls before any native API runs.
    pushPluginPromise = import('@capacitor/push-notifications')
      .catch((error) => {
        pushPluginPromise = null;
        throw error;
      });
  }
  return pushPluginPromise;
}

const ANDROID_NOTIFICATION_CHANNELS = [
  {
    id: 'waves_service_updates',
    name: 'Service & Arrival Updates',
    description: 'Appointment reminders, technician on-the-way alerts, and completed service reports.',
    importance: 4,
    vibration: true,
    visibility: 1,
  },
  {
    id: 'waves_billing',
    name: 'Billing & Receipts',
    description: 'Invoice reminders, payment confirmations, and Auto Pay notices.',
    importance: 3,
    vibration: true,
    visibility: 0,
  },
  {
    id: 'waves_messages',
    name: 'Messages from Waves',
    description: 'Replies and updates from the Waves team.',
    importance: 4,
    vibration: true,
    visibility: 1,
  },
];

const createdAndroidChannels = new Set();
async function ensureAndroidChannels(PushNotifications) {
  if (nativePlatform() !== 'android') return;
  if (typeof PushNotifications?.createChannel !== 'function') return;
  const missing = ANDROID_NOTIFICATION_CHANNELS.filter((ch) => !createdAndroidChannels.has(ch.id));
  if (!missing.length) return;
  await Promise.all(
    missing.map((ch) => PushNotifications.createChannel(ch)
      .then(() => { createdAndroidChannels.add(ch.id); })
      .catch(() => {})),
  );
}

const BIND_LISTENERS_TIMEOUT_MS = 10000;

function createBindTimeoutError() {
  const err = new Error('push listener bind timed out');
  err.name = 'TimeoutError';
  return err;
}

async function cleanupListenerHandles(handles) {
  while (handles.length) {
    const handle = handles.pop();
    try { await handle?.remove?.(); } catch { /* best-effort */ }
  }
}

async function bindPushListeners(PushNotifications) {
  if (listenersBound) {
    await ensureAndroidChannels(PushNotifications);
    return;
  }
  if (listenersBindPromise) {
    await listenersBindPromise;
    return;
  }
  let aborted = false;
  const handles = [];
  const register = async (promise) => {
    const handle = await promise;
    if (aborted) {
      try { await handle?.remove?.(); } catch { /* best-effort */ }
      throw createBindTimeoutError();
    }
    handles.push(handle);
    return handle;
  };
  let timer = null;
  const bind = new Promise((resolve, reject) => {
    timer = setTimeout(() => {
      aborted = true;
      if (listenersBindPromise === bind) listenersBindPromise = null;
      void cleanupListenerHandles(handles);
      reject(createBindTimeoutError());
    }, BIND_LISTENERS_TIMEOUT_MS);
    (async () => {
      try {
        await ensureAndroidChannels(PushNotifications);
        if (aborted) throw createBindTimeoutError();
        await register(PushNotifications.addListener('registration', async (t) => {
          const registered = t?.value && await postToken(t.value);
          finishRegistration(registered ? 'granted' : 'registration_unavailable');
        }));
        await register(PushNotifications.addListener('registrationError', (err) => {
          // Native errors carry no attempt ID and may arrive after a timeout.
          // Keep them diagnostic: each active attempt has its own deadline,
          // so a stale error cannot cancel a retry that is still registering.
          console.error('[nativePush] push registration error:', err?.error || err);
        }));
        await register(PushNotifications.addListener('pushNotificationActionPerformed', (action) => {
          // Best-effort "opened from a push" beacon (server-gated by
          // GATE_PORTAL_ACTIVITY). It goes out BEFORE the navigation below (which
          // replaces the page) and can never block or break the tap handling. It is
          // one fire-and-forget request; the server records it only for a bell
          // notification it can prove belongs to the signed-in customer (routed-SMS
          // pushes and other-profile taps are not counted). A lost beacon is an
          // uncounted open (no parking or replay).
          try { reportPushOpen(action?.notification?.data); } catch { /* best-effort */ }
          const url = action?.notification?.data?.url;
          if (url && typeof window !== 'undefined') navigateToCustomerUrl(url);
        }));
        await register(PushNotifications.addListener('pushNotificationReceived', () => {
          window.dispatchEvent(new Event('waves:native-notification'));
        }));
        const { App } = await import('@capacitor/app');
        if (aborted) throw createBindTimeoutError();
        await register(App.addListener('appStateChange', ({ isActive }) => {
          // Permission may change in OS Settings without restarting this app.
          // Reconcile the token on every return, including outside Settings.
          if (isActive) {
            void initNativePush();
            window.dispatchEvent(new Event('waves:native-notification'));
          }
        }));
        if (aborted) throw createBindTimeoutError();
        clearTimeout(timer);
        listenersBound = true;
        if (listenersBindPromise === bind) listenersBindPromise = null;
        resolve();
      } catch (error) {
        clearTimeout(timer);
        aborted = true;
        await cleanupListenerHandles(handles);
        if (listenersBindPromise === bind) listenersBindPromise = null;
        reject(error);
      }
    })();
  });
  listenersBindPromise = bind;
  await bind;
}

function permissionValue(permission) {
  const state = permission?.receive;
  if (state === 'granted' || state === 'denied' || state === 'prompt' || state === 'prompt-with-rationale') {
    return state;
  }
  return 'unavailable';
}

/** Return the current native permission without triggering an OS prompt. */
export async function nativePushPermissionState() {
  if (!isNativeApp()) return 'unavailable';
  try {
    const { PushNotifications } = await pushPlugin();
    try {
      await bindPushListeners(PushNotifications);
    } catch {
      // Listener setup failures must not mask live OS permission or trigger
      // revocation of a still-granted device token.
    }
    return permissionValue(await PushNotifications.checkPermissions());
  } catch {
    return 'unavailable';
  }
}

/**
 * Ask for native push once the authenticated customer app is unlocked, or
 * from the notification drawer's retry button. The OS owns the permission
 * popup and remembers an existing Allow/Don't Allow choice.
 */
export async function requestNativePushPermission() {
  if (!isNativeApp()) return 'unavailable';
  let settled = false;
  let failureState = 'setup_unavailable';
  let finish;
  // Start the existing deadline before ANY bridge work. A plugin load,
  // listener bind, or permission call can stall before register() is reached.
  const confirmation = new Promise((resolve) => {
    finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      registrationWaiters.delete(finish);
      resolve(result);
    };
    const timeout = setTimeout(() => {
      reportError({ name: 'TimeoutError' });
      finish(failureState);
    }, 15000);
  });
  void (async () => {
    const { PushNotifications } = await pushPlugin();
    if (settled) return;
    failureState = 'permission_unavailable';
    // requestPermissions already returns the saved OS choice when one exists.
    // Do not put a separate permission probe in front of the system popup.
    const state = permissionValue(await PushNotifications.requestPermissions());
    if (settled) return;
    if (state !== 'granted') {
      finish(state);
      return;
    }
    failureState = 'setup_unavailable';
    await bindPushListeners(PushNotifications);
    if (settled) return;
    failureState = 'registration_unavailable';
    registrationWaiters.add(finish);
    // This task is detached: the event/deadline completes the action even if
    // register() never resolves. A late failure belongs only to this attempt.
    await PushNotifications.register();
  })().catch((err) => {
    if (settled) return;
    console.error('[nativePush] permission request failed:', err?.message || err);
    reportError(err);
    finish(failureState);
  });
  return confirmation;
}

/** Confirm this device's registration, separately from its OS permission. */
export async function nativePushConnectionState() {
  const permission = await nativePushPermissionState();
  if (permission !== 'granted') {
    await revokeRegistrationForDeniedPermission();
    return permission;
  }
  const token = rememberedToken();
  if (token) return await postToken(token) ? 'granted' : 'registration_unavailable';
  return requestNativePushPermission();
}

/**
 * Bind listeners + request permission + register with APNs. Call once at
 * startup. No-op on web; safe to call again.
 */
export async function initNativePush() {
  if (!isNativeApp()) return;
  try {
    const { PushNotifications } = await pushPlugin();
    await bindPushListeners(PushNotifications);

    // Bootstrap can run before authentication or Face ID unlock. Only recover
    // granted registrations here; the mounted customer bell requests the OS
    // permission popup automatically after sign-in and unlock.
    const state = permissionValue(await PushNotifications.checkPermissions());
    if (state === 'granted') {
      await PushNotifications.register();
    } else {
      // Permission was REVOKED in OS Settings after a registration existed:
      // APNs/FCM still accept the token but the OS never presents the alert,
      // so the server would count a push "delivered" and skip the SMS —
      // leaving the customer with no visible message at all. Release the
      // server row so channel routing falls back to SMS for this account.
      await revokeRegistrationForDeniedPermission();
    }
  } catch (err) {
    console.error('[nativePush] init failed:', err?.message || err);
  }
}

// Deactivate this device's server registration because notification
// permission is no longer granted. Unlike logout deactivation this CLEARS
// the remembered token on success instead of re-arming it — re-posting a
// token the OS will never present would just re-open the silent-drop gap.
// On failure the memory stays, so the next app launch retries.
async function sendDeniedPermissionUnsubscribe(token) {
  try {
    const res = await api.request('/push/native-unsubscribe', {
      method: 'POST',
      body: JSON.stringify({ token }),
    });
    // The release is account-scoped server-side, so zero rows now means
    // the token is not held by ANY profile this session may touch (already
    // released, or a cross-account edge). Keep the memory so a later
    // re-point can supersede the row; clearing on an unconfirmed release
    // could orphan an active row.
    if (Number(res?.deactivated) > 0) {
      pendingToken = null;
      lastToken = null;
      try { localStorage.removeItem(LAST_TOKEN_KEY); } catch { /* storage unavailable */ }
      try { localStorage.removeItem(PENDING_REVOKE_KEY); } catch { /* storage unavailable */ }
    } else {
      console.warn('[nativePush] denied-permission revoke matched no row under this profile — keeping token for a later re-point/retry');
    }
  } catch (err) {
    console.warn('[nativePush] denied-permission revoke failed (will retry next launch):', err?.message || err);
  }
}

async function revokeRegistrationForDeniedPermission({ insideDeactivationLatch = false } = {}) {
  // Invalidate any in-flight registration (e.g. awaiting Android listChannels)
  // as soon as OS permission is lost, so it cannot reactivate a silent token
  // after this revocation unsubscribes the device.
  registrationEpoch += 1;
  const token = rememberedToken();
  if (!token) return; // this device never registered — nothing to release
  // Mark the revocation as owed BEFORE any early return — a signed-out
  // cold launch can't release the row, and login only calls
  // flushNativePushToken(); the marker is what makes that flush retry us.
  try { localStorage.setItem(PENDING_REVOKE_KEY, '1'); } catch { /* storage unavailable */ }
  let refreshJwt = null;
  try { refreshJwt = localStorage.getItem('waves_refresh_token'); } catch { /* storage unavailable */ }
  if (!authToken() && !refreshJwt) return;
  if (insideDeactivationLatch) {
    await sendDeniedPermissionUnsubscribe(token);
    return;
  }
  const prev = inflightDeactivation;
  const chained = prev
    ? prev.catch(() => {}).then(() => sendDeniedPermissionUnsubscribe(token))
    : sendDeniedPermissionUnsubscribe(token);
  inflightDeactivation = chained;
  try {
    await chained;
  } finally {
    if (inflightDeactivation === chained) inflightDeactivation = null;
  }
}

/**
 * Flush a token captured before login. Call from the auth flow once a JWT is
 * present (see hooks/useAuth.jsx). No-op on web or when nothing is pending.
 */
export function flushNativePushToken() {
  if (!isNativeApp()) return;
  // A fresh sign-in is flushing credentials: lift the signing-out session block.
  signingOutJwt = null;
  // A revocation owed from a signed-out/offline denied-permission launch
  // retries now that credentials exist. Two ordering rules:
  //   1. CHAIN onto any in-flight logout unsubscribe rather than replacing
  //      the latch — clobbering it would let this flush's subscribe bypass
  //      that unsubscribe.
  //   2. Snapshot pendingToken only AFTER the retry settles — the retry
  //      clears it when permission is denied, and a pre-captured token
  //      would re-subscribe a token the OS will never present.
  const prior = inflightDeactivation;
  const revocation = (async () => {
    if (prior) {
      try { await prior; } catch { /* prior latch settles regardless */ }
    }
    await retryPendingRevocation();
  })();
  inflightDeactivation = revocation;
  revocation.finally(() => {
    if (inflightDeactivation === revocation) inflightDeactivation = null;
  });
  void (async () => {
    try { await revocation; } catch { /* retry never throws, belt-and-suspenders */ }
    if (!pendingToken) return;
    const token = pendingToken;
    pendingToken = null;
    postToken(token);
  })();
}

async function retryPendingRevocation() {
  let owed = null;
  try { owed = localStorage.getItem(PENDING_REVOKE_KEY); } catch { return; }
  if (!owed) return;
  try {
    const { PushNotifications } = await pushPlugin();
    const state = permissionValue(await PushNotifications.checkPermissions());
    if (state === 'granted') {
      // Permission came back — the registration/flush path re-points the
      // row legitimately; the owed revocation is moot.
      try { localStorage.removeItem(PENDING_REVOKE_KEY); } catch { /* storage unavailable */ }
      return;
    }
    await revokeRegistrationForDeniedPermission({ insideDeactivationLatch: true });
  } catch (err) {
    console.warn('[nativePush] pending revocation retry failed:', err?.message || err);
  }
}

/**
 * Deactivate this customer's native push registration. AWAIT from logout
 * BEFORE clearTokens — it may need the api client's 401→refresh retry,
 * which needs live tokens — so the device stops receiving the previous
 * account's service/billing pushes. Best-effort; no-op on web. Re-arms
 * pendingToken so a later login on this device re-subscribes (the
 * registration event won't re-fire this session).
 */
export async function deactivateNativePushToken() {
  if (!isNativeApp()) return;
  // Invalidate any registration already awaiting async plugin work (such as
  // Android listChannels) AND block new registrations for this signing-out
  // session until a fresh sign-in calls flushNativePushToken().
  registrationEpoch += 1;
  signingOutJwt = authToken() || signingOutJwt;
  // The access JWT can be expired at logout while the 30-day refresh token
  // is still valid (7d vs 30d defaults) — so this goes through the api
  // client, whose 401→refresh→retry path recovers that case. A raw fetch
  // with the stale Bearer just 401s and leaves this device receiving the
  // old account's pushes. Requires logout to await this BEFORE clearTokens
  // (the refresh path dies once tokens are cleared).
  let refreshJwt = null;
  try { refreshJwt = localStorage.getItem('waves_refresh_token'); } catch { /* storage unavailable */ }
  if (!authToken() && !refreshJwt) return;
  const token = rememberedToken();
  // Never unsubscribe without the device token: the server route deactivates
  // EVERY native subscription for the customer when token is omitted, which
  // would kill the household's other devices. No token remembered means this
  // device never registered — nothing to deactivate for it.
  if (!token) return;
  // Re-arm BEFORE the network round-trip: a quick logout→login flushes
  // pendingToken during loadCustomer, and a post-await assignment can run
  // after that flush already no-opped — leaving the device unsubscribed
  // until the next Capacitor registration event (app restart).
  pendingToken = token;
  const request = (async () => {
    try {
      // Send /push/native-unsubscribe immediately while logout credentials are
      // still live (never block behind a slow registration that could outlast
      // logout's credential cleanup window). Any already-in-flight subscribe
      // that finishes later sees epoch !== registrationEpoch and cleans up
      // with its own captured JWT.
      await api.request('/push/native-unsubscribe', {
        method: 'POST',
        body: JSON.stringify({ token }),
      });
    } catch (err) {
      console.warn('[nativePush] token deactivation failed:', err?.message || err);
    }
  })();
  inflightDeactivation = request;
  try {
    await request;
  } finally {
    if (inflightDeactivation === request) inflightDeactivation = null;
  }
}

/**
 * Re-post the current device token under the now-authenticated customer —
 * used after a property switch so the subscription row re-points to the
 * new customer_id instead of silently notifying the old one.
 */
export function repostNativePushToken() {
  if (!isNativeApp()) return;
  const token = rememberedToken();
  if (!token) return;
  postToken(token);
}
