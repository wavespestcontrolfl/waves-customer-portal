import api from '../utils/api';

// The visit updates a customer can receive in the app (channel keys on /notifications/preferences).
export const VISIT_APP_CHANNEL_KEYS = ['appointmentConfirmationChannel', 'serviceReminder72hChannel', 'serviceReminder24hChannel', 'enRouteChannel', 'techArrivedChannel', 'serviceCompleteChannel', 'requestChannel'];

// Raised when the customer allows alerts from the bell, so the invite offers to move their updates too.
export const APP_ALERTS_ALLOWED_EVENT = 'waves:app-alerts-allowed';

const ASK_AGAIN_DAYS = 30;
const snoozeKey = (customerId) => `waves_app_alerts_ask_after:${customerId}`;

export function appAlertsSnoozed(customerId, now = Date.now()) {
  try {
    return Number(localStorage.getItem(snoozeKey(customerId))) > now;
  } catch {
    return true; // Storage unavailable: "Not now" could not be kept, so never ask.
  }
}

export function snoozeAppAlerts(customerId, now = Date.now()) {
  try { localStorage.setItem(snoozeKey(customerId), String(now + ASK_AGAIN_DAYS * 86400000)); } catch { /* storage unavailable */ }
}

// Visit updates that would move to the app, with the channel each has now.
// One the customer set themselves (visitChannelsChosen) keeps their choice.
// Null chosen list = an older server that cannot say, so nothing moves.
export function updatesToMove(prefs) {
  if (!prefs?.appPreferencesAvailable || prefs.pushEnabled === false || !Array.isArray(prefs.visitChannelsChosen)) return {};
  return Object.fromEntries(VISIT_APP_CHANNEL_KEYS
    .filter((key) => prefs[key] && prefs[key] !== 'push' && !prefs.visitChannelsChosen.includes(key))
    .map((key) => [key, prefs[key]]));
}

// Moves the untouched visit updates to the app. Returns what they were, for Keep texts.
export async function moveVisitUpdatesToApp() {
  const before = updatesToMove(await api.getNotificationPrefs());
  const keys = Object.keys(before);
  if (keys.length) await api.updateNotificationPrefs(Object.fromEntries(keys.map((key) => [key, 'push'])));
  return before;
}
