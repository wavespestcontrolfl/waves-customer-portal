// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { MemoryRouter } from 'react-router-dom';
import { cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import DispatchPageV2 from './DispatchPageV2';
import { adminFetch } from '../../utils/admin-fetch';

vi.mock('../../utils/admin-fetch', () => ({ adminFetch: vi.fn(), isRateLimitError: () => false }));
vi.mock('../../components/schedule/TimeGridDay', () => ({ default: () => <div>Schedule visits</div> }));
vi.mock('../../components/schedule/MobileDispatchList', () => ({ default: () => null }));
vi.mock('../../hooks/useFeatureFlag', () => ({ useFeatureFlag: () => false, useFeatureFlagReady: () => ({ enabled: false, ready: true, known: true }) }));

beforeEach(() => {
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ alerts: [] }) })));
  vi.mocked(adminFetch).mockImplementation(async (path) => (String(path).startsWith('/admin/schedule?')
    ? { services: [], technicians: [], weather: {} }
    : { products: [], types: [] }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  localStorage.clear();
});

// The held-visits strip and the recurring-series alerts read office-only
// routes; a technician's schedule never asks for them (it would get a 403).
describe('office-only schedule strips', () => {
  function mountDay(role) {
    localStorage.setItem('waves_admin_user', JSON.stringify({ role }));
    render(
      <MemoryRouter initialEntries={['/admin/dispatch?tab=schedule&date=2026-09-05']}>
        <DispatchPageV2 />
      </MemoryRouter>,
    );
  }
  const heldVisitsAsked = () => vi.mocked(adminFetch).mock.calls.some(([path]) => String(path).startsWith('/admin/schedule/held-visits'));
  const alertsAsked = () => fetch.mock.calls.some(([url]) => String(url).includes('/admin/schedule/recurring-alerts'));

  it('load for an admin', async () => {
    mountDay('admin');
    await vi.waitFor(() => expect(heldVisitsAsked()).toBe(true));
    await vi.waitFor(() => expect(alertsAsked()).toBe(true));
  });

  it('are never requested for a technician', async () => {
    mountDay('technician');
    await vi.waitFor(() => expect(vi.mocked(adminFetch).mock.calls.some(([path]) => String(path).startsWith('/admin/schedule?'))).toBe(true));
    expect(heldVisitsAsked()).toBe(false);
    expect(alertsAsked()).toBe(false);
  });
});
