// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, render } from '@testing-library/react';
import { MemoryRouter, useNavigate } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import useAdminNavigation, { AdminNavigationProvider } from './useAdminNavigation';
import { warmFieldViewLanding } from '../lib/fieldView';

vi.mock('../lib/fieldView', async (importOriginal) => ({ ...(await importOriginal()), warmFieldViewLanding: vi.fn(async () => true) }));

let navigation;
function Probe() { navigation = useAdminNavigation(); return null; }
const mount = (user) => render(<MemoryRouter><AdminNavigationProvider user={user} enabled><Probe /></AdminNavigationProvider></MemoryRouter>);
const saved = (id) => JSON.parse(localStorage.getItem(`waves_admin_navigation:${id}`) || 'null');

afterEach(() => { cleanup(); localStorage.clear(); navigation = null; warmFieldViewLanding.mockClear(); });

describe('Field view preference', () => {
  // applyFieldView hands the shell a technician profile while the switch is on.
  const FIELD = { id: 'acct-1', role: 'technician', fieldView: true };
  it('an admin in Field view readies Today, and tries anew when the signal returns or a worker takes control', () => {
    const worker = new EventTarget();
    Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: worker });
    try {
      mount({ id: 'acct-1', role: 'admin' });
      window.dispatchEvent(new Event('online'));
      expect(warmFieldViewLanding).not.toHaveBeenCalled();
      cleanup();
      mount(FIELD);
      window.dispatchEvent(new Event('online'));
      worker.dispatchEvent(new Event('controllerchange'));
      expect(warmFieldViewLanding.mock.calls).toEqual([[], [{ again: true }], [{ again: true }]]);
    } finally {
      delete navigator.serviceWorker;
    }
  });
  it('is on only for the profile the shell opened in Field view, not for the saved switch alone', () => {
    localStorage.setItem('waves_admin_navigation:acct-1', JSON.stringify({ version: 2, fieldView: true }));
    mount({ id: 'acct-1', role: 'admin' });
    expect(navigation.fieldView).toBe(false);
    cleanup();
    mount(FIELD);
    expect(navigation.fieldView).toBe(true);
  });
  it('an unverified login or non-staff role never readies Today, while a verified technician does', () => {
    for (const id of ['acct-1', 'acct-4']) localStorage.setItem(`waves_admin_navigation:${id}`, JSON.stringify({ version: 2, fieldView: true }));
    render(<MemoryRouter><AdminNavigationProvider user={{ id: 'acct-1', role: 'admin' }} enabled={false}><Probe /></AdminNavigationProvider></MemoryRouter>);
    cleanup();
    mount({ id: 'acct-4', role: 'customer' });
    expect(warmFieldViewLanding).not.toHaveBeenCalled();
    cleanup();
    mount({ id: 'acct-3', role: 'technician' });
    expect(warmFieldViewLanding).toHaveBeenCalledTimes(1);
    expect(warmFieldViewLanding).toHaveBeenCalledWith();
  });
  it('asks again on every page, so a failed try is not the last one', () => {
    let go;
    function Mover() { go = useNavigate(); return null; }
    render(<MemoryRouter initialEntries={['/admin/today']}><AdminNavigationProvider user={{ id: 'acct-3', role: 'technician' }} enabled><Mover /></AdminNavigationProvider></MemoryRouter>);
    act(() => go('/admin/customers'));
    expect(warmFieldViewLanding).toHaveBeenCalledTimes(2);
  });
  it('is off by default', () => {
    mount({ id: 'acct-1', role: 'admin' });
    expect(navigation.fieldView).toBe(false);
  });
  it('round-trips through this phone\'s storage and keeps the other saved settings', () => {
    mount({ id: 'acct-1', role: 'admin' });
    act(() => navigation.togglePin('schedule'));
    act(() => { expect(navigation.setFieldView(true)).toBe(true); });
    expect(saved('acct-1')).toMatchObject({ fieldView: true, version: 2 });
    expect(saved('acct-1').pins).toEqual(['schedule']);
    cleanup();
    mount(FIELD);
    act(() => navigation.setFieldView(false));
    expect(saved('acct-1').fieldView).toBe(false);
  });
  it('survives the version change that drops saved groups', () => {
    localStorage.setItem('waves_admin_navigation:acct-1', JSON.stringify({ version: 1, groups: { sales: true }, fieldView: true }));
    mount({ id: 'acct-1', role: 'admin' });
    act(() => navigation.togglePin('schedule'));
    expect(saved('acct-1').fieldView).toBe(true);
    expect(navigation.expanded.sales).toBeUndefined();
  });
  it("a menu change in a tab that missed another tab's switch keeps the newest saved value", () => {
    mount({ id: 'acct-1', role: 'admin' });
    // Another tab turned Field view on; this tab has had no event yet.
    localStorage.setItem('waves_admin_navigation:acct-1', JSON.stringify({ version: 2, groups: {}, pins: [], fieldView: true }));
    act(() => navigation.togglePin('schedule'));
    expect(saved('acct-1')).toMatchObject({ fieldView: true, pins: ['schedule'] });
  });
  // Pre-push P1 (round 2): the switch, a pin or a group in a tab that missed
  // another tab's pin keeps that pin; another tab's pins show at once.
  const otherTabSaved = (fields) => localStorage.setItem('waves_admin_navigation:acct-1', JSON.stringify({ version: 2, groups: {}, pins: [], fieldView: false, ...fields }));
  it("the switch in a tab that missed another tab's pin keeps that pin", () => {
    mount({ id: 'acct-1', role: 'admin' });
    otherTabSaved({ pins: ['schedule'] });
    act(() => navigation.setFieldView(true));
    expect(saved('acct-1')).toMatchObject({ fieldView: true, pins: ['schedule'] });
    expect(navigation.pinnedItems.map(({ id }) => id)).toEqual(['schedule']);
  });
  it("a pin in a tab that missed another tab's pin keeps both", () => {
    mount({ id: 'acct-1', role: 'admin' });
    otherTabSaved({ pins: ['schedule'] });
    act(() => navigation.togglePin('customers'));
    expect(saved('acct-1').pins).toEqual(['schedule', 'customers']);
  });
  // The app runs in StrictMode, which renders twice in development: a change
  // queued behind another change in the same event runs twice. One pin tap
  // must still pin exactly once.
  it('one pin tap pins once under StrictMode, also behind another change', () => {
    render(<React.StrictMode><MemoryRouter><AdminNavigationProvider user={{ id: 'acct-1', role: 'admin' }} enabled><Probe /></AdminNavigationProvider></MemoryRouter></React.StrictMode>);
    act(() => { navigation.setFieldView(true); navigation.togglePin('customers'); });
    expect(saved('acct-1')).toMatchObject({ fieldView: true, pins: ['customers'] });
    expect(navigation.pinnedItems.map(({ id }) => id)).toEqual(['customers']);
  });
  // Pre-push P1 (rounds 3 and 4): full storage still reads, but every write
  // fails. The shell remounts this provider on every page change, and a cold
  // open reads storage, so the switch moves only when the phone saved it.
  const withFullStorage = (run) => {
    const setItem = Storage.prototype.setItem;
    Storage.prototype.setItem = () => { throw new Error('QuotaExceededError'); };
    try { run(); } finally { Storage.prototype.setItem = setItem; }
  };
  it('with full storage the switch stays as saved, also after the shell remounts', () => {
    localStorage.setItem('waves_admin_navigation:acct-1', JSON.stringify({ version: 2, fieldView: false }));
    mount({ id: 'acct-1', role: 'admin' });
    let result;
    withFullStorage(() => {
      act(() => navigation.togglePin('schedule'));
      act(() => { result = navigation.setFieldView(true); });
      act(() => { navigation.togglePin('customers'); navigation.toggleGroup(navigation.groups[0].id); });
    });
    expect(result).toBe(false);
    expect(navigation.fieldView).toBe(false);
    // Pins and groups still change in this tab until the next page.
    expect(navigation.pinnedItems.map(({ id }) => id)).toEqual(['schedule', 'customers']);
    expect(saved('acct-1')).toEqual({ version: 2, fieldView: false });
    cleanup();
    mount({ id: 'acct-1', role: 'admin' });
    expect(navigation.fieldView).toBe(false);
  });
  it('with full storage the switch cannot turn off either', () => {
    localStorage.setItem('waves_admin_navigation:acct-1', JSON.stringify({ version: 2, fieldView: true }));
    mount(FIELD);
    let result;
    withFullStorage(() => { act(() => { result = navigation.setFieldView(false); }); });
    expect(result).toBe(false);
    expect(saved('acct-1').fieldView).toBe(true);
  });
  it("when saving works again, the switch saves with this tab's unsaved pins", () => {
    mount({ id: 'acct-1', role: 'admin' });
    withFullStorage(() => { act(() => navigation.togglePin('schedule')); });
    let result;
    act(() => { result = navigation.setFieldView(true); });
    expect(result).toBe(true);
    expect(saved('acct-1')).toMatchObject({ fieldView: true, pins: ['schedule'] });
  });
  // Pre-push P1 (round 11): only what this tab changed stays unsaved, so the
  // next change never writes back an old copy of another tab's settings.
  it("an unsaved pin never writes back another tab's switch or groups", () => {
    mount({ id: 'acct-1', role: 'admin' });
    const [first, second] = navigation.groups.map(({ id }) => id).filter((id) => !navigation.expanded[id]);
    act(() => navigation.toggleGroup(first));
    withFullStorage(() => { act(() => navigation.togglePin('schedule')); });
    // Another tab turned Field view on and closed that group; no event here yet.
    otherTabSaved({ fieldView: true, groups: { [first]: false } });
    act(() => navigation.toggleGroup(second));
    expect(saved('acct-1')).toMatchObject({ fieldView: true, pins: ['schedule'], groups: { [first]: false, [second]: true } });
  });
  it("an unsaved group saves with the next change and never writes back another tab's pins", () => {
    mount({ id: 'acct-1', role: 'admin' });
    const [first, second] = navigation.groups.map(({ id }) => id).filter((id) => !navigation.expanded[id]);
    withFullStorage(() => { act(() => navigation.toggleGroup(first)); });
    otherTabSaved({ pins: ['customers'] });
    act(() => navigation.toggleGroup(second));
    expect(saved('acct-1')).toMatchObject({ pins: ['customers'], groups: { [first]: true, [second]: true } });
  });
  // Pre-push P1 (follow-up round 1): an unsaved pin or unpin applies to the
  // newest saved pins, so another tab's pins stay.
  it("an unsaved pin joins another tab's newest pins, and an unsaved unpin removes only that pin", () => {
    mount({ id: 'acct-1', role: 'admin' });
    withFullStorage(() => { act(() => navigation.togglePin('schedule')); });
    otherTabSaved({ pins: ['customers'] });
    act(() => navigation.toggleGroup(navigation.groups[0].id));
    expect(saved('acct-1').pins).toEqual(['customers', 'schedule']);
    withFullStorage(() => { act(() => navigation.togglePin('schedule')); });
    otherTabSaved({ pins: ['customers', 'schedule', 'pipeline'] });
    act(() => navigation.toggleGroup(navigation.groups[0].id));
    expect(saved('acct-1').pins).toEqual(['customers', 'pipeline']);
  });
  it('an unsaved pin waits while another tab holds 3 pins', () => {
    mount({ id: 'acct-1', role: 'admin' });
    withFullStorage(() => { act(() => navigation.togglePin('schedule')); });
    otherTabSaved({ pins: ['customers', 'pipeline', 'schedule'] });
    act(() => navigation.toggleGroup(navigation.groups[0].id));
    expect(saved('acct-1').pins).toEqual(['customers', 'pipeline', 'schedule']);
  });
  it("another tab's pins show here at once", () => {
    mount({ id: 'acct-1', role: 'admin' });
    otherTabSaved({ pins: ['schedule'] });
    act(() => { window.dispatchEvent(new StorageEvent('storage', { key: 'waves_admin_navigation:acct-1' })); });
    expect(navigation.pinnedItems.map(({ id }) => id)).toEqual(['schedule']);
  });
  it('never applies to a login that is not an admin', () => {
    localStorage.setItem('waves_admin_navigation:acct-3', JSON.stringify({ version: 2, fieldView: true }));
    mount({ id: 'acct-3', role: 'technician' });
    expect(navigation.fieldView).toBe(false);
  });
});
