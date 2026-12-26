// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import LawnReportViewPage from './LawnReportViewPage';
import PestReportViewPage from './PestReportViewPage';

// Staff preview of the photo report pages: /lawn-report/<assessment id>?adminPreview=1
// and the pest twin (the admin assessment sheet embeds them). Pins: the page reads
// the admin assessment detail with the staff JWT and never the customer's token
// route, posts nothing, keeps the customer's actions inert, says why when there
// is nothing to preview, and sends a signed-out session to the staff sign-in.

const ID = '11111111-2222-4333-8444-555555555555';

const PAGES = {
  lawn: {
    Page: LawnReportViewPage,
    heading: /Here's what we saw at your Venice lawn/i,
    note: /Preview of the customer.s lawn report/,
    report: {
      first_name: 'Dana', city: 'Venice', overall_status: 'Keep an eye on it',
      summary: 'We saw stress along the sunny edge.',
      findings: [{ name: 'Chinch bug pressure', confidence: 'moderate', severity: 'moderate', customer_note: 'Most consistent with insect pressure.' }],
      watering: {}, expectations: {}, watch_items: [],
    },
  },
  pest: {
    Page: PestReportViewPage,
    heading: /Dana, here's what we identified/i,
    note: /Preview of the customer.s pest report/,
    report: { first_name: 'Dana', city: 'Venice', identified: { label: 'Ghost Ants' }, urgency: 'low', about: 'Ghost ants trail along counters.', safety: {} },
  },
};

// A fresh Response per request (a body reads once).
const json = (status, body) => () => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

function renderPage(type, reply, search = '?adminPreview=1') {
  const calls = [];
  vi.stubGlobal('fetch', vi.fn(async (url, init) => {
    calls.push({ url: String(url), method: init?.method || 'GET', headers: init?.headers });
    return reply();
  }));
  const { Page } = PAGES[type];
  render(
    <MemoryRouter initialEntries={[`/${type}-report/${ID}${search}`]}>
      <Routes><Route path={`/${type}-report/:token`} element={<Page />} /></Routes>
    </MemoryRouter>,
  );
  return calls;
}

function stubLocation(type) {
  const assign = vi.fn();
  vi.stubGlobal('location', { ...window.location, pathname: `/${type}-report/${ID}`, search: '?adminPreview=1', hash: '', assign });
  return assign;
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
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe.each(['lawn', 'pest'])('%s report page — staff preview', (type) => {
  const page = PAGES[type];
  const detail = json(200, { assessment: { id: ID }, customer_preview: page.report });
  const signInUrl = `/admin/login?next=${encodeURIComponent(`/${type}-report/${ID}?adminPreview=1`)}`;

  it('reads the admin assessment detail with the staff JWT, never the token route, and posts nothing', async () => {
    const calls = renderPage(type, detail);
    expect(await screen.findByRole('heading', { level: 1, name: page.heading })).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent(page.note);

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toMatch(new RegExp(`/admin/photo-assessments/${type}/${ID}$`));
    expect(calls[0].method).toBe('GET');
    expect(calls[0].headers).toMatchObject({ Authorization: 'Bearer admin-jwt' });
    expect(calls[0].url).not.toMatch(/\/public\//);
  });

  it.each([
    [404, 'Assessment not found'],
    [403, 'Admin access required'],
  ])('says why there is no preview on a %i', async (status, reason) => {
    const assign = stubLocation(type);
    renderPage(type, json(status, { error: reason }));
    expect(await screen.findByText('No preview for this assessment')).toBeInTheDocument();
    expect(screen.getByText(reason)).toBeInTheDocument();
    // Not the customer's "link expired" card, and no trip to the sign-in.
    expect(screen.queryByText(/can.t find that report/i)).toBeNull();
    expect(assign).not.toHaveBeenCalled();
  });

  it.each([
    ['a signed-out session', 401, { error: 'Authentication required' }],
    ['a session that still owes its second step', 403, { error: 'MFA required', code: 'MFA_REQUIRED' }],
  ])('sends %s to the staff sign-in, coming back to this preview', async (_label, status, body) => {
    const assign = stubLocation(type);
    renderPage(type, json(status, body));
    await waitFor(() => expect(assign).toHaveBeenCalledWith(signInUrl));
    expect(screen.queryByText('No preview for this assessment')).toBeNull();
  });

  it('keeps a temporary failure retryable, still on the admin endpoint', async () => {
    const calls = renderPage(type, json(500, { error: 'Internal error' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls.every((c) => new RegExp(`/admin/photo-assessments/${type}/${ID}$`).test(c.url))).toBe(true);
  });

  it('without ?adminPreview=1 it is the customer\'s page: the token route, no staff JWT, no preview note', async () => {
    const calls = renderPage(type, json(200, { success: true, report: page.report }), '');
    expect(await screen.findByRole('heading', { level: 1, name: page.heading })).toBeInTheDocument();
    expect(screen.queryByText(page.note)).toBeNull();
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toMatch(new RegExp(`/public/[a-z-]+/${ID}$`));
    expect(calls[0].headers).toBeUndefined();
  });
});

describe('photo report pages — the customer\'s actions in staff preview', () => {
  it('lawn: the quote form shows as the customer gets it and sends nothing', async () => {
    const calls = renderPage('lawn', json(200, { customer_preview: PAGES.lawn.report }));
    const button = await screen.findByRole('button', { name: /get my free lawn plan/i });
    expect(button).toBeDisabled();
    for (const label of ['Your name', 'Phone', 'Email', 'Best time to reach you (optional)']) {
      expect(screen.getByLabelText(label)).toBeDisabled();
    }
    fireEvent.submit(button.closest('form'));
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls.filter((c) => c.method !== 'GET')).toEqual([]);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('lawn: the same form is live on the customer\'s page', async () => {
    renderPage('lawn', json(200, { success: true, report: PAGES.lawn.report }), '');
    expect(await screen.findByRole('button', { name: /get my free lawn plan/i })).toBeEnabled();
    expect(screen.getByLabelText('Phone')).toBeEnabled();
  });

  it('pest: Book now shows but is not a link out of the preview; on the customer\'s page it is', async () => {
    renderPage('pest', json(200, { customer_preview: PAGES.pest.report }));
    expect((await screen.findByText('Book now')).closest('a')).not.toHaveAttribute('href');
    cleanup();
    renderPage('pest', json(200, { success: true, report: PAGES.pest.report }), '');
    expect((await screen.findByText('Book now')).closest('a')).toHaveAttribute('href', expect.stringContaining('/book'));
  });
});
