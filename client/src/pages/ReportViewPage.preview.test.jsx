// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ReportViewPage, { ReportPreviewPage } from './ReportViewPage';
import lawnReportV2 from './__fixtures__/lawn-report-v2.json';

// Admin report preview (/admin/report-preview/:serviceId): the report for a visit
// that is NOT completed. Pins: it reads the admin endpoint with the staff JWT (no
// token route), shows the not-sent banner, and makes no token-keyed call at all.

const SERVICE_ID = '11111111-2222-4333-8444-555555555555';

function renderPreview(response) {
  const calls = [];
  vi.stubGlobal('fetch', vi.fn(async (url, init) => {
    calls.push({ url: String(url), method: init?.method || 'GET', headers: init?.headers });
    return response;
  }));
  render(
    <MemoryRouter initialEntries={[`/admin/report-preview/${SERVICE_ID}`]}>
      <Routes><Route path="/admin/report-preview/:serviceId" element={<ReportPreviewPage />} /></Routes>
    </MemoryRouter>,
  );
  return calls;
}

beforeEach(() => {
  const store = { waves_admin_token: 'admin-jwt' };
  vi.stubGlobal('localStorage', {
    getItem: (key) => (key in store ? store[key] : null),
    setItem: (key, value) => { store[key] = String(value); },
    removeItem: (key) => { delete store[key]; },
    clear: () => {},
  });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('ReportViewPage — admin preview', () => {
  it('loads the admin endpoint with the staff JWT, shows the banner, and posts nothing', async () => {
    const calls = renderPreview({
      ok: true, status: 200,
      json: async () => ({ ...lawnReportV2, preview: true, token: null, pdfUrl: null, mapSvgUrl: null }),
    });
    expect(await screen.findByText(/Preview — not sent to the customer/)).toBeInTheDocument();
    await waitFor(() => expect(calls.length).toBeGreaterThan(0));

    expect(calls[0].url).toMatch(new RegExp(`/admin/report-preview/${SERVICE_ID}/data$`));
    expect(calls[0].headers).toEqual({ Authorization: 'Bearer admin-jwt' });
    // No /reports/<token> call of any kind, and nothing was POSTed (events, ask, referral-link).
    expect(calls.filter((c) => c.method !== 'GET')).toEqual([]);
    expect(calls.filter((c) => /\/reports\//.test(c.url))).toEqual([]);
  });

  it('renders Reschedule as a disabled control, never a link into the live customer flow', async () => {
    renderPreview({
      ok: true, status: 200,
      json: async () => ({
        ...lawnReportV2, preview: true, token: null, pdfUrl: null, mapSvgUrl: null,
        upcomingVisitsCard: { merged: true, visits: [{ serviceType: 'Lawn Care Treatment', scheduledDate: '2099-11-10', windowStart: '08:00:00', rescheduleUrl: null, reschedulePreview: true }] },
      }),
    });
    const control = await screen.findByText('Reschedule');
    expect(control.tagName).toBe('SPAN');
    expect(control).toHaveAttribute('aria-disabled', 'true');
    expect(screen.queryByRole('link', { name: /reschedule/i })).toBeNull();
  });

  it('sends an expired or missing staff session to the admin sign-in, coming back here', async () => {
    const assign = vi.fn();
    vi.stubGlobal('location', { ...window.location, pathname: `/admin/report-preview/${SERVICE_ID}`, search: '', hash: '', assign });
    renderPreview({ ok: false, status: 401, json: async () => ({ error: 'Token expired', code: 'TOKEN_EXPIRED' }) });
    await waitFor(() => expect(assign).toHaveBeenCalledWith(`/admin/login?next=${encodeURIComponent(`/admin/report-preview/${SERVICE_ID}`)}`));
    expect(screen.queryByText(/No preview for this visit/)).toBeNull();
  });

  it('says why there is no preview when the visit is already completed', async () => {
    renderPreview({ ok: false, status: 409, json: async () => ({ error: 'This visit is already completed. Open its real report instead.' }) });
    expect(await screen.findByText(/already completed/i)).toBeInTheDocument();
    expect(screen.getByText(/Preview — not sent to the customer/)).toBeInTheDocument();
  });

  it('falls through to customer waves_token on live /report/:token when waves_admin_token is expired, while admin preview still sends staff token', async () => {
    const makeJwt = (expSec) => `eyJhbGciOiJIUzI1NiJ9.${btoa(JSON.stringify({ exp: expSec })).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_')}.sig`;
    const expiredAdminJwt = makeJwt(Math.floor(Date.now() / 1000) - 300);
    const validCustomerJwt = makeJwt(Math.floor(Date.now() / 1000) + 3600);
    const store = { waves_admin_token: expiredAdminJwt, waves_token: validCustomerJwt };
    vi.stubGlobal('localStorage', {
      getItem: (key) => (key in store ? store[key] : null),
      setItem: (key, value) => { store[key] = String(value); },
      removeItem: (key) => { delete store[key]; },
      clear: () => {},
    });

    const liveCalls = [];
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      liveCalls.push({ url: String(url), headers: init?.headers });
      return { ok: true, status: 200, json: async () => ({ ...lawnReportV2, token: 'a1b2c3d4e5f60718293a4b5c6d7e8f90' }) };
    }));
    render(
      <MemoryRouter initialEntries={['/report/a1b2c3d4e5f60718293a4b5c6d7e8f90']}>
        <Routes><Route path="/report/:token" element={<ReportViewPage />} /></Routes>
      </MemoryRouter>,
    );
    await waitFor(() => expect(liveCalls.some((c) => c.url.includes('/reports/a1b2c3d4e5f60718293a4b5c6d7e8f90/data'))).toBe(true));
    const dataCall = liveCalls.find((c) => c.url.includes('/data'));
    expect(dataCall.headers).toEqual({ Authorization: `Bearer ${validCustomerJwt}` });

    cleanup();
    const previewCalls = renderPreview({
      ok: true, status: 200,
      json: async () => ({ ...lawnReportV2, preview: true, token: null, pdfUrl: null, mapSvgUrl: null }),
    });
    await waitFor(() => expect(previewCalls.length).toBeGreaterThan(0));
    expect(previewCalls[0].headers).toEqual({ Authorization: `Bearer ${expiredAdminJwt}` });
  });
});
