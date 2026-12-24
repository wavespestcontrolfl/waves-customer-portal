// Staff alerts inside Waves Admin, the iOS staff app (ios/WavesPay). Its web
// view cannot run web push or the Badging API, so the app delivers alerts as
// iPhone notifications and sets the icon badge itself.
//
// The signed-in page asks the app for its APNs device token (the app asks the
// staff member for permission first) and registers the token under its own
// staff sign-in, so the app never holds the staff token. The app answers with
// a 'wavesadmin:pushtoken' window event: detail = { token, environment }.
// Sign-out releases the token again (releaseInAppPush), and the app stops
// this install's notifications until the next sign-in registers again.
//
// Each sign-in's sign-up carries its own id (`reg`), stored with the token and
// kept for every token event and page reload of that sign-in. A release names
// it, so a late release can never switch off a later sign-in's sign-up of the
// same token (the server matches both in one update).
//
// A tapped alert, while a staff page is open, arrives as a cancelable
// 'wavesadmin:openlink' window event (detail = { url }). The page cancels it
// (so the app does not load the link itself) and navigates, so its
// unsaved-changes prompt and the field visit lock still apply. An alert's
// Call action arrives the same way as 'wavesadmin:alertcall' (detail =
// { value }); the bell takes it (NotificationBell.jsx).
//
// An alert handled in Waves leaves the iPhone's screen too (server
// shown-alerts.js). While the page is open it asks the app which alerts the
// phone still shows ('shownAlerts', answered by a 'wavesadmin:shownalerts'
// event, detail = { keys }), asks the server which are handled, and has the
// app take those down ('clearAlerts'). It starts when the token event says the
// app can (`clearsAlerts`), so an older app is never asked.
//
// An app that says alerts in the glasses (`speaks`) keeps a receipt for each
// one: spoken, or why not. The open page asks for them ('spokenReceipts',
// answered by a 'wavesadmin:spokenreceipts' event, detail = { receipts }),
// saves them on the server, and tells the app which it can forget
// ('spokenReceiptsSaved').

import { adminFetch } from '../lib/adminFetch';
import { isWavesAdminApp } from './platform';

const TOKEN_EVENT = 'wavesadmin:pushtoken';
const SHOWN_EVENT = 'wavesadmin:shownalerts';
const RECEIPTS_EVENT = 'wavesadmin:spokenreceipts';
// For the open settings page (SpokenAlertsCard): the server has new receipts.
export const RECEIPTS_SAVED_EVENT = 'wavesadmin:spokenreceiptssaved';
const ASK_EVERY_MS = 30000;
const OPEN_EVENT = 'wavesadmin:openlink';
// This iPhone's sign-up ({ token, reg }). Stored, so a sign-out after a page
// reload still releases it.
const SIGN_UP_KEY = 'waves_admin_push_signup';
const RELEASE_ATTEMPTS = 3;
const MAX_RETRY_MS = 60000;

// The last sign-up and release requests; each new step waits for the one
// before it, so they reach the server in order.
let lastStep = Promise.resolve();
// Bumped by every registerInAppPush and every release: a sign-up retry or a
// token that belongs to an earlier sign-in stops.
let epoch = 0;

function postToApp(message) {
  window.webkit.messageHandlers.wavesAdmin.postMessage(message);
}

function newSignUpId() {
  try {
    return crypto.randomUUID();
  } catch {
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
  }
}

function readSignUp() {
  try {
    return JSON.parse(localStorage.getItem(SIGN_UP_KEY) || 'null');
  } catch {
    return null; // storage unavailable or unreadable
  }
}

// Waits before the next try: longer each time, or less when the connection
// comes back.
function retryDelay(attempt) {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      window.removeEventListener('online', done);
      resolve();
    };
    const timer = setTimeout(done, Math.min(attempt * 5000, MAX_RETRY_MS));
    window.addEventListener('online', done);
  });
}

// Asks the app while the page is open: now, when the app comes back, and every
// 30 seconds. `onAnswer` gets the event it answers with. Returns a cleanup.
function askWhileOpen(type, answerEvent, onAnswer) {
  const ask = () => { if (document.visibilityState === 'visible') postToApp({ type }); };
  const answered = (event) => { void onAnswer(event?.detail || {}); };
  window.addEventListener(answerEvent, answered);
  document.addEventListener('visibilitychange', ask);
  const timer = setInterval(ask, ASK_EVERY_MS);
  ask();
  return () => {
    clearInterval(timer);
    document.removeEventListener('visibilitychange', ask);
    window.removeEventListener(answerEvent, answered);
  };
}

// Takes handled alerts off this iPhone's screen.
const clearHandledInAppAlerts = () => askWhileOpen('shownAlerts', SHOWN_EVENT, async ({ keys }) => {
  if (!Array.isArray(keys) || !keys.length) return;
  const response = await adminFetch('/admin/push/handled-alerts', { method: 'POST', body: { keys } }).catch(() => null);
  const { handled } = (response?.ok && await response.json().catch(() => null)) || {};
  if (handled?.length) postToApp({ type: 'clearAlerts', keys: handled });
});

const saveSpokenReceipts = () => askWhileOpen('spokenReceipts', RECEIPTS_EVENT, async ({ receipts }) => {
  if (!Array.isArray(receipts) || !receipts.length) return;
  const response = await adminFetch('/admin/push/spoken/receipts', { method: 'POST', body: { receipts } }).catch(() => null);
  if (!response?.ok) return;
  postToApp({ type: 'spokenReceiptsSaved', ids: receipts.map((receipt) => receipt.id) });
  window.dispatchEvent(new Event(RECEIPTS_SAVED_EVENT));
});

// Returns a cleanup for sign-out and account switches.
// The shell passes the renewal helpers because adminAuth itself imports
// releaseInAppPush for sign-out.
export function registerInAppPush({ subscribeAdminTokenRefresh, isSameStaffSessionRenewal }) {
  if (!isWavesAdminApp()) return () => {};
  let session = localStorage.getItem('waves_admin_token');
  if (!session) return () => {};
  const mine = ++epoch;
  // One id for this sign-in. Every end of a session removes the stored
  // sign-up, so a stored id is this sign-in's: a reload or a second token
  // event reuses it, and a release names whichever sign-up reached the server.
  const reg = readSignUp()?.reg || newSignUpId();
  const current = (auth) => mine === epoch && auth === localStorage.getItem('waves_admin_token');
  const stopRefresh = subscribeAdminTokenRefresh((next) => {
    if (next === session || !current(next) || !isSameStaffSessionRenewal(session, next)) return;
    session = next;
    // Ask iOS again, even on older sign-ups. Only the main view can answer,
    // and the app holds registration while a customer has the phone.
    postToApp({ type: 'registerPush' });
  });
  let stopAsking = [];
  const stopAll = () => { stopAsking.forEach((stop) => stop()); stopAsking = []; };
  const onToken = (event) => {
    const { token, environment, clearsAlerts, speaks } = event?.detail || {};
    const auth = session;
    if (!token || !current(auth)) return;
    try { localStorage.setItem(SIGN_UP_KEY, JSON.stringify({ token, reg })); } catch { /* storage unavailable */ }
    stopAll();
    if (clearsAlerts) stopAsking.push(clearHandledInAppAlerts());
    if (speaks) stopAsking.push(saveSpokenReceipts());
    // Retried while this sign-in lasts: an offline launch registers once the
    // connection is back. A refusal (expired sign-in, bad input) stops.
    const signUp = async () => {
      for (let attempt = 1; current(auth); attempt += 1) {
        const response = await adminFetch('/admin/push/native-subscribe', { method: 'POST', body: { token, environment, reg, ...(clearsAlerts ? { clearsAlerts } : {}), ...(speaks ? { speaks } : {}) } }).catch(() => null);
        if (response && (response.ok || (response.status < 500 && response.status !== 429))) return;
        await retryDelay(attempt);
      }
    };
    lastStep = lastStep.then(signUp, signUp);
  };
  window.addEventListener(TOKEN_EVENT, onToken);
  postToApp({ type: 'registerPush' });
  return () => {
    stopRefresh();
    stopAll();
    window.removeEventListener(TOKEN_EVENT, onToken);
    // Ends this mount's sign-up retries; a newer mount keeps its own.
    if (mine === epoch) epoch += 1;
  };
}

// Every end of a staff session (clearStaffDeviceData: a sign-out button, a
// 401, a forced password change) stops this iPhone's staff alerts. The app
// clears shown alerts and the badge and stops this install's notifications at
// once, so nothing more shows even when the server cannot be reached (APNs
// then answers Unregistered and the server deactivates the row). While the
// sign-in still stands (the buttons call this before the credentials go),
// the server release also runs, after any sign-up in flight, with retries.
// Never rejects.
export function releaseInAppPush() {
  if (!isWavesAdminApp()) return Promise.resolve();
  epoch += 1;
  postToApp({ type: 'signOut' });
  const signUp = readSignUp();
  try { localStorage.removeItem(SIGN_UP_KEY); } catch { /* storage unavailable */ }
  const auth = localStorage.getItem('waves_admin_token');
  if (!signUp?.token || !signUp?.reg || !auth) return Promise.resolve();
  const release = async () => {
    for (let attempt = 1; attempt <= RELEASE_ATTEMPTS; attempt += 1) {
      const response = await adminFetch('/admin/push/native-unsubscribe', {
        method: 'POST',
        body: { token: signUp.token, reg: signUp.reg },
        headers: { Authorization: `Bearer ${auth}` },
      }).catch(() => null);
      if (response?.ok) return;
      if (attempt < RELEASE_ATTEMPTS) await new Promise((resolve) => setTimeout(resolve, attempt * 2000));
    }
  };
  lastStep = lastStep.then(release, release);
  return lastStep;
}

// Calls open(path) for a tapped alert's portal page. Returns a cleanup.
export function onInAppAlertTap(open) {
  if (!isWavesAdminApp()) return () => {};
  const onOpen = (event) => {
    event.preventDefault();
    let target;
    try {
      target = new URL(event?.detail?.url, window.location.origin);
    } catch {
      return;
    }
    if (target.origin !== window.location.origin) return;
    open(`${target.pathname}${target.search}${target.hash}`);
  };
  window.addEventListener(OPEN_EVENT, onOpen);
  return () => window.removeEventListener(OPEN_EVENT, onOpen);
}

// True when the app took the count, so the caller skips the Badging API.
export function setInAppBadge(count) {
  if (!isWavesAdminApp()) return false;
  const value = Number.isSafeInteger(count) && count > 0 ? count : 0;
  postToApp({ type: 'badge', count: value });
  return true;
}
