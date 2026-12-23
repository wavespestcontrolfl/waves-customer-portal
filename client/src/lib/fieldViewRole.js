// Field view (owner 2026-12-22): an admin login sees Waves the way a technician does. The switch is saved on
// this device, for that login only. While it is on, this module does both halves of the change:
//   1. every staff request carries FIELD_VIEW_HEADER, and the server answers it as it answers a technician
//      (server/middleware/admin-auth.js), so prices and office records never arrive;
//   2. the profile the screens read says role 'technician', so they draw what a technician gets.
// The stored profile and the offline pass keep the login's real role. The header can only lower access.

export const FIELD_VIEW_HEADER = 'X-Waves-Field-View';
const API_PATH = /\/api\//;

export const adminNavigationPreferenceKey = (accountId) => `waves_admin_navigation:${accountId}`;

// A missing, malformed or non-boolean value reads as off.
export function readFieldViewPreference(accountId, storage) {
  if (!accountId) return false;
  try {
    const saved = JSON.parse((storage || localStorage).getItem(adminNavigationPreferenceKey(accountId)) || '{}');
    return saved?.fieldView === true;
  } catch { return false; }
}

// Read once per login and page load, so requests and screens never disagree while another tab flips the switch.
// Flipping it in this tab loads the page again (reloadAdmin).
const activeByAccount = new Map();
export function fieldViewActive(accountId) {
  if (!accountId) return false;
  const key = String(accountId);
  if (!activeByAccount.has(key)) activeByAccount.set(key, readFieldViewPreference(key));
  return activeByAccount.get(key);
}
export function forgetFieldView() { activeByAccount.clear(); }

export function reloadAdmin(target = window.location) {
  forgetFieldView();
  target.assign('/admin');
}

// The profile the screens read. Billing is a per-technician extra, off for a new technician. Office messages show:
// the admin reads them anyway, and it is how the owner checks what that switch gives.
export function applyFieldView(profile) {
  if (profile?.role !== 'admin' || !fieldViewActive(profile.id)) return profile;
  return { ...profile, role: 'technician', canManageBilling: false, canUseOfficeMessages: true, fieldView: true };
}

function tokenStaff(token) {
  try {
    const segment = String(token).split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    return JSON.parse(atob(segment.padEnd(Math.ceil(segment.length / 4) * 4, '=')));
  } catch { return null; }
}

function staffHeaders(input, init, token) {
  const url = typeof input === 'string' ? input : (input?.url || String(input || ''));
  if (!API_PATH.test(url)) return null;
  const headers = new Headers(init?.headers || input?.headers);
  return headers.get('Authorization') === `Bearer ${token}` ? headers : null;
}

// Wraps fetch once for the whole app (main.jsx), inside the session guards, so their retries carry it too.
export function installFieldViewHeader({ getToken, target = globalThis }) {
  const original = target.fetch;
  if (typeof original !== 'function') return () => {};
  const withFieldView = function fieldViewFetch(input, init) {
    const token = getToken();
    const staff = token ? tokenStaff(token) : null;
    if (staff?.role !== 'admin' || !fieldViewActive(staff.technicianId)) return original.call(this, input, init);
    const headers = staffHeaders(input, init, token);
    if (!headers) return original.call(this, input, init);
    headers.set(FIELD_VIEW_HEADER, 'technician');
    return original.call(this, input, { ...init, headers });
  };
  target.fetch = withFieldView;
  return () => { if (target.fetch === withFieldView) target.fetch = original; };
}
