// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getAdminUser } from './adminAuth';
import {
  adminNavigationPreferenceKey, applyFieldView, FIELD_VIEW_HEADER, forgetFieldView, installFieldViewHeader,
} from './fieldViewRole';

const ADMIN = { id: 'acct-1', name: 'Fixture Admin', role: 'admin', canManageBilling: true };
const jwt = (payload) => `h.${btoa(JSON.stringify(payload))}.s`;
const ADMIN_TOKEN = jwt({ technicianId: 'acct-1', role: 'admin' });
const turn = (on, id = 'acct-1') => {
  localStorage.setItem(adminNavigationPreferenceKey(id), JSON.stringify({ version: 2, fieldView: on }));
  forgetFieldView();
};
afterEach(() => { localStorage.clear(); forgetFieldView(); });

describe('applyFieldView', () => {
  it('reads an admin as a technician without billing while the switch is on, and never changes the stored profile', () => {
    localStorage.setItem('waves_admin_user', JSON.stringify(ADMIN));
    expect(getAdminUser()).toEqual(ADMIN);
    turn(true);
    expect(getAdminUser()).toEqual({ ...ADMIN, role: 'technician', canManageBilling: false, canUseOfficeMessages: true, fieldView: true });
    expect(JSON.parse(localStorage.getItem('waves_admin_user')).role).toBe('admin');
  });
  it('leaves every other login alone', () => {
    turn(true);
    turn(true, 'tech-1');
    for (const user of [null, { id: 'acct-2', role: 'admin' }, { id: 'tech-1', role: 'technician' }]) expect(applyFieldView(user)).toBe(user);
  });
  it('keeps this page as it loaded when another tab flips the switch', () => {
    expect(applyFieldView(ADMIN).role).toBe('admin');
    localStorage.setItem(adminNavigationPreferenceKey('acct-1'), JSON.stringify({ fieldView: true }));
    expect(applyFieldView(ADMIN).role).toBe('admin');
  });
});

describe('installFieldViewHeader', () => {
  function app(token = ADMIN_TOKEN) {
    const sent = vi.fn(async () => ({ status: 200 }));
    const target = { fetch: sent };
    installFieldViewHeader({ getToken: () => token, target });
    const headerOf = async (url, init) => {
      sent.mockClear();
      await target.fetch(url, init);
      const [input, given] = sent.mock.calls[0];
      return new Headers(given?.headers || input?.headers).get(FIELD_VIEW_HEADER);
    };
    return { sent, target, headerOf };
  }
  const auth = { Authorization: `Bearer ${ADMIN_TOKEN}` };

  it('marks every staff request of an admin in Field view, and keeps the rest of the request', async () => {
    turn(true);
    const { sent, target, headerOf } = app();
    expect(await headerOf('/api/admin/schedule', { headers: auth })).toBe('technician');
    expect(await headerOf('/api/admin/schedule', { headers: new Headers(auth) })).toBe('technician');
    expect(await headerOf(new Request('https://portal.test/api/tech/x', { headers: auth }))).toBe('technician');
    await target.fetch('/api/x', { method: 'POST', body: '{}', headers: { ...auth, 'Content-Type': 'application/json' } });
    const init = sent.mock.calls.at(-1)[1];
    expect(init).toMatchObject({ method: 'POST', body: '{}' });
    expect(init.headers.get('Content-Type')).toBe('application/json');
  });
  it('leaves other requests, other logins and the switch off alone', async () => {
    turn(true);
    const { headerOf } = app();
    expect(await headerOf('/api/public/x')).toBeNull();
    expect(await headerOf('/assets/x.js', { headers: auth })).toBeNull();
    expect(await headerOf('/api/admin/x', { headers: { Authorization: 'Bearer other' } })).toBeNull();
    const tech = jwt({ technicianId: 'acct-1', role: 'technician' });
    expect(await app(tech).headerOf('/api/admin/x', { headers: { Authorization: `Bearer ${tech}` } })).toBeNull();
    turn(false);
    expect(await headerOf('/api/admin/x', { headers: auth })).toBeNull();
  });
});
