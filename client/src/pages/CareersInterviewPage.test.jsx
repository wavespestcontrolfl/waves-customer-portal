// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../glass/glass-engine', () => ({ useGlassSurface: () => {} }));

import CareersInterviewPage from './CareersInterviewPage';

function jsonResponse(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

function openPayload(overrides = {}) {
  return {
    first_name: 'Jordan',
    status: 'open',
    mode_options: ['phone', 'in_person'],
    in_person_address: '13649 Luxe Ave #110, Bradenton',
    timezone: 'America/New_York',
    booked: null,
    slots: [
      { start: '2026-09-22T20:30:00.000Z', end: '2026-09-22T21:00:00.000Z', date: '2026-09-22', label: 'Tue Sep 22, 4:30 PM' },
      { start: '2026-09-22T21:00:00.000Z', end: '2026-09-22T21:30:00.000Z', date: '2026-09-22', label: 'Tue Sep 22, 5:00 PM' },
      { start: '2026-09-23T16:00:00.000Z', end: '2026-09-23T16:30:00.000Z', date: '2026-09-23', label: 'Wed Sep 23, 12:00 PM' },
    ],
    ...overrides,
  };
}

function bookedPayload(overrides = {}) {
  return openPayload({
    status: 'booked',
    booked: { mode: 'phone', start: '2026-09-22T20:30:00.000Z', end: '2026-09-22T21:00:00.000Z', label: 'Tue Sep 22, 4:30 PM' },
    ...overrides,
  });
}

const TOKEN = 'a'.repeat(64);

function renderPage(path = `/careers/interview/${TOKEN}`) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/careers/interview/:token" element={<CareersInterviewPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('CareersInterviewPage — open state', () => {
  it('renders the greeting and slots grouped by day, then books a chosen time', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse(openPayload()))
      .mockResolvedValueOnce(jsonResponse(bookedPayload()));
    vi.stubGlobal('fetch', fetchMock);

    renderPage();

    expect(await screen.findByText(/Hi Jordan/)).toBeInTheDocument();
    expect(screen.getByText('Tue Sep 22')).toBeInTheDocument();
    expect(screen.getByText('Wed Sep 23')).toBeInTheDocument();

    const slotButton = screen.getByRole('button', { name: '4:30 PM' });
    expect(slotButton).toHaveAttribute('aria-pressed', 'false');

    // The address shows before a choice, and picking one way to interview clears the other.
    expect(screen.getByText('In person: 13649 Luxe Ave #110, Bradenton')).toBeInTheDocument();
    const [phone, inPerson] = ['Phone call', 'In person'].map((name) => screen.getByRole('button', { name }));
    fireEvent.click(inPerson);
    fireEvent.click(phone);
    expect(phone).toHaveAttribute('aria-pressed', 'true');
    expect(inPerson).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(slotButton);
    expect(slotButton).toHaveAttribute('aria-pressed', 'true');

    fireEvent.click(screen.getByRole('button', { name: 'Confirm interview time' }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    const [, bookCall] = fetchMock.mock.calls;
    expect(bookCall[0]).toBe(`/api/public/careers/interview/${TOKEN}/book`);
    expect(JSON.parse(bookCall[1].body)).toEqual({ mode: 'phone', start: '2026-09-22T20:30:00.000Z' });

    expect(await screen.findByText(/You’re booked|You're booked/)).toBeInTheDocument();
    expect(screen.getByText('Change time')).toBeInTheDocument();
  });
});

describe('CareersInterviewPage — booking failure clears the selected slot', () => {
  it('a non-409 failed book response clears the picked time before refreshing, disabling Confirm', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse(openPayload()))
      .mockResolvedValueOnce(jsonResponse({ error: 'That time is no longer available.' }, 400))
      .mockResolvedValueOnce(jsonResponse(openPayload()));
    vi.stubGlobal('fetch', fetchMock);

    renderPage();

    expect(await screen.findByText(/Hi Jordan/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Phone call/i }));
    const slotButton = screen.getByRole('button', { name: '4:30 PM' });
    fireEvent.click(slotButton);
    expect(slotButton).toHaveAttribute('aria-pressed', 'true');

    fireEvent.click(screen.getByRole('button', { name: 'Confirm interview time' }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    await screen.findByText(/no longer available/i);

    // selectedSlot was cleared BEFORE the refresh — Confirm stays disabled
    // rather than showing the now-vanished time as still picked.
    expect(screen.getByRole('button', { name: 'Confirm interview time' })).toBeDisabled();
  });
});

describe('CareersInterviewPage — a slow slot refresh never undoes a booking that committed after it', () => {
  it('keeps the booked state when the conflict-triggered GET resolves after a later successful POST', async () => {
    let releaseRefresh;
    const slowRefresh = new Promise((resolve) => { releaseRefresh = resolve; });
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse(openPayload()))                                  // initial load
      .mockResolvedValueOnce(jsonResponse({ error: 'That time is no longer available.' }, 400)) // first book: conflict
      .mockReturnValueOnce(slowRefresh)                                                      // conflict refresh (slow)
      .mockResolvedValueOnce(jsonResponse(bookedPayload({ booked: { mode: 'phone', start: '2026-09-22T21:00:00.000Z', end: '2026-09-22T21:30:00.000Z', label: 'Tue Sep 22, 5:00 PM' } }))); // second book: success
    vi.stubGlobal('fetch', fetchMock);

    renderPage();
    expect(await screen.findByText(/Hi Jordan/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Phone call/i }));
    fireEvent.click(screen.getByRole('button', { name: '4:30 PM' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm interview time' }));
    await screen.findByText(/no longer available/i);

    // the applicant picks another time and books it while the refresh is still in flight
    fireEvent.click(screen.getByRole('button', { name: '5:00 PM' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm interview time' }));
    expect(await screen.findByText(/booked/i)).toBeInTheDocument();
    expect(screen.getByText(/Tue Sep 22, 5:00 PM/)).toBeInTheDocument();

    // the stale refresh finally resolves with "open" data — it must be ignored
    releaseRefresh(jsonResponse(openPayload()));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(4));
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.getByText(/Tue Sep 22, 5:00 PM/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Confirm interview time' })).not.toBeInTheDocument();
  });
});

describe('CareersInterviewPage — a lost booking response is re-read, not reported as a failure (audit R5)', () => {
  async function pickAndConfirm() {
    renderPage();
    expect(await screen.findByText(/Hi Jordan/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Phone call/i }));
    fireEvent.click(screen.getByRole('button', { name: '4:30 PM' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm interview time' }));
  }

  it('shows the booking when the re-read finds the time that committed', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse(openPayload()))         // initial load
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))     // book committed, response lost
      .mockResolvedValueOnce(jsonResponse(bookedPayload()));       // re-read: the booking is there
    vi.stubGlobal('fetch', fetchMock);

    await pickAndConfirm();

    expect(await screen.findByText(/You’re booked|You're booked/)).toBeInTheDocument();
    expect(fetchMock.mock.calls[2][0]).toBe(`/api/public/careers/interview/${TOKEN}`);
    expect(screen.queryByText(/could not/i)).not.toBeInTheDocument();
  });

  it('says the time is unconfirmed when the re-read shows no booking, and keeps Confirm usable for a safe retry', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse(openPayload()))
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(jsonResponse(openPayload()));
    vi.stubGlobal('fetch', fetchMock);

    await pickAndConfirm();

    expect(await screen.findByText(/could not confirm that time/i)).toBeInTheDocument();
    expect(screen.queryByText(/Could not book that time/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Confirm interview time' })).toBeEnabled();
  });

  it('changing time: a re-read that still shows the OLD booking is not taken as the new time', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse(bookedPayload()))        // booked at 4:30 PM
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))     // change to 5:00 PM, response lost
      .mockResolvedValueOnce(jsonResponse(bookedPayload()));       // re-read: still 4:30 PM
    vi.stubGlobal('fetch', fetchMock);

    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Change time' }));
    fireEvent.click(screen.getByRole('button', { name: '5:00 PM' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm interview time' }));

    expect(await screen.findByText(/could not confirm that time/i)).toBeInTheDocument();
    expect(screen.queryByText(/You’re booked|You're booked/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Confirm interview time' })).toBeInTheDocument();
  });
});

describe('CareersInterviewPage — book returns 404 (application left the Interview stage)', () => {
  it('a 404 from /book is treated as the same inactive-link terminal state as a 409, not a slot conflict', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse(openPayload()))
      .mockResolvedValueOnce(jsonResponse({ error: 'Not found' }, 404));
    vi.stubGlobal('fetch', fetchMock);

    renderPage();

    expect(await screen.findByText(/Hi Jordan/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Phone call/i }));
    fireEvent.click(screen.getByRole('button', { name: '4:30 PM' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm interview time' }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

    // Same terminal state a 409 gets — not the "pick another time" slot-
    // conflict banner, since the application isn't in the Interview stage
    // any more (withdrawn/advanced), not merely racing on one slot.
    expect(await screen.findByText(/This interview link is no longer active/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Confirm interview time' })).not.toBeInTheDocument();
    expect(screen.queryByText(/no longer available/i)).not.toBeInTheDocument();
  });
});

describe('CareersInterviewPage — inactive link', () => {
  it('renders the inactive-link state on a 404', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ error: 'Not found' }, 404)));

    renderPage();

    expect(await screen.findByText(/This interview link is no longer active/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Confirm interview time' })).not.toBeInTheDocument();
  });
});

describe('CareersInterviewPage — withdraw', () => {
  it('confirms before withdrawing and shows the thank-you state after', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse(bookedPayload()))
      .mockResolvedValueOnce(jsonResponse({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);

    renderPage();

    fireEvent.click(await screen.findByText(/no longer interested/i));
    expect(screen.getByText('Withdraw your application?')).toBeInTheDocument();

    // Cancel backs out without calling withdraw.
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByText('Withdraw your application?')).not.toBeInTheDocument();

    fireEvent.click(screen.getByText(/no longer interested/i));
    fireEvent.click(screen.getByRole('button', { name: 'Yes, withdraw' }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(fetchMock.mock.calls[1][0]).toBe(`/api/public/careers/interview/${TOKEN}/withdraw`);
    expect(fetchMock.mock.calls[1][1]).toMatchObject({ method: 'POST' });

    expect(await screen.findByText(/Thanks for letting us know/)).toBeInTheDocument();
  });
});

describe('CareersInterviewPage — token guard, privacy meta & Spanish copy', () => {
  it('rejects malformed or percent-encoded tokens without hitting the API', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    renderPage('/careers/interview/not-a-valid-token');
    expect(await screen.findByText(/This interview link is no longer active/)).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sets noindex and no-referrer meta tags and renders Spanish copy when language is es', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(openPayload({ language: 'es' }))));
    const view = renderPage();
    expect(await screen.findByText(/Hola Jordan/)).toBeInTheDocument();
    expect(screen.getByText(/Todas las horas en hora del Este \(ET\)/)).toBeInTheDocument();
    expect(document.head.querySelector('meta[name="robots"]').content).toMatch(/noindex/);
    expect(document.head.querySelector('meta[name="referrer"]').content).toBe('no-referrer');
    view.unmount();
    expect(document.head.querySelector('meta[name="robots"]')).toBeNull();
  });
});
