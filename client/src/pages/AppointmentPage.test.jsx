// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import AppointmentPage from './AppointmentPage';

// jsdom has no canvas, so VisitPrepPhotoForm's real photo picker (which
// downscales through the shared client/src/utils/imageCompression.js
// encoder) never resolves without this. A working default keeps these
// wiring-level tests deterministic; the encoder's own resize/decode-
// failure/sequential-processing behavior is covered by
// VisitPrepPhotoForm.test.jsx directly, and imageCompression.js has its
// own test suite for the canvas pipeline itself.
vi.mock('../utils/imageCompression', () => ({
  encodeJpegFile: vi.fn(async (file) => new File(['jpeg'], file.name.replace(/\.[^.]+$/, '.jpg'), { type: 'image/jpeg' })),
}));

// PublicStateCard and BrandCard come through for real: they are leaf
// presentational components, and these suites assert on the terminal-state
// markup they produce. Everything heavier stays stubbed.
vi.mock('../components/brand', async (importOriginal) => ({
  ...(await importOriginal()),
  WavesShell: ({ children }) => <div>{children}</div>,
  CustomerColumn: ({ children, ...props }) => <div {...props}>{children}</div>,
}));

function jsonResponse(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

function upcomingPayload(overrides = {}) {
  return {
    state: 'upcoming',
    // The server no longer sends this. It stays in the fixture on purpose:
    // the greeting assertions prove the page ignores it even when present.
    customerFirstName: 'Pat',
    service: { type: 'Quarterly Pest Control' },
    // arrivalWindow is derived SERVER-side by the canonical helper; the page
    // renders it verbatim and must not recompute it from windowStart.
    // windowStart is still sent so the confirm POST can pin the slot.
    appointment: { date: '2026-08-05', windowStart: '09:00', arrivalWindow: '9:00 AM - 11:00 AM' },
    confirmed: false,
    confirmable: true,
    tech: { firstName: 'Adam', photoUrl: null, sameAsLastVisit: true },
    plan: { isRecurring: true, collectiveAnchor: true },
    weather: { rainChance: 15, stormy: false },
    rescheduleToken: 'deadbeef',
    // Dead-link guard (C3/C6): true unless the visit already starts inside
    // the self-serve move-notice window, where /reschedule/:token would
    // refuse the move.
    canMoveOnline: true,
    // Server-computed ICS servability (codex r33 P2) — the page renders the
    // Add-to-calendar action only when the .ics route would serve it.
    calendarEligible: true,
    ...overrides,
  };
}

function renderPage() {
  return render(
    <MemoryRouter initialEntries={['/appointment/deadbeef']}>
      <Routes>
        <Route path="/appointment/:token" element={<AppointmentPage />} />
      </Routes>
    </MemoryRouter>
  );
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function stubFetch({ get, post } = {}) {
  const fetchMock = vi.fn((url, opts = {}) => {
    if (opts.method === 'POST') {
      return Promise.resolve(post || jsonResponse({ error: 'unexpected POST' }, 500));
    }
    return Promise.resolve(get || jsonResponse(upcomingPayload()));
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

describe('AppointmentPage upcoming visit', () => {
  it('renders the server-derived arrival window verbatim, never the job block', async () => {
    stubFetch();

    renderPage();

    // The server sends the canonical range; the page prints what it is given.
    const time = await screen.findByText('9:00 AM - 11:00 AM');
    // The time comes first, with the label on its own line under it (owner 2026-12-28).
    expect(time.nextElementSibling).toHaveTextContent(/^2-hour arrival window$/);
    const promise = screen.getByText(/in this 2-hour window/);
    // Confirm sits right under the date, above everything else about the visit.
    const confirm = screen.getByRole('button', { name: 'Confirm this appointment' });
    expect(promise.nextElementSibling).toBe(confirm);
    expect(document.querySelectorAll('[data-glass-accent]')).toHaveLength(1);
  });

  it('omits the window line and its promise when the server sends no range', async () => {
    // A missing or malformed window_start yields arrivalWindow: null. The
    // page must not fall back to computing one, and "inside this 2-hour
    // window" must not dangle with no window on the card.
    stubFetch({
      get: jsonResponse(upcomingPayload({
        appointment: { date: '2026-08-05', windowStart: null, arrivalWindow: null },
      })),
    });

    renderPage();

    expect(await screen.findByText(/Wednesday, August 5/)).toBeInTheDocument();
    expect(screen.queryByText(/2-hour arrival window/)).not.toBeInTheDocument();
    expect(screen.queryByText(/in this 2-hour window/)).not.toBeInTheDocument();
  });

  it('day-only: shows the date and "Arrival window: texted the day before", no hour, and the confirm still posts', async () => {
    const fetchMock = stubFetch({
      get: jsonResponse(upcomingPayload({
        appointment: {
          date: '2026-08-05', windowStart: null, arrivalWindow: null, day_only: true, arrival_note: 'Arrival window texted the day before',
        },
      })),
      post: jsonResponse({ success: true, confirmed: true }),
    });

    renderPage();

    expect(await screen.findByText(/Wednesday, August 5/)).toBeInTheDocument();
    expect(screen.getByText('Arrival window: texted the day before')).toBeInTheDocument();
    expect(screen.queryByText(/2-hour arrival window/)).not.toBeInTheDocument();
    expect(screen.queryByText(/in this 2-hour window/)).not.toBeInTheDocument();

    fireEvent.click(await screen.findByRole('button', { name: 'Confirm this appointment' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Confirm this appointment' })).not.toBeInTheDocument());
    const posted = fetchMock.mock.calls.find(([, o]) => o?.method === 'POST');
    // The page holds no hour, so it echoes none; the server fills the visit's current slot in.
    expect(JSON.parse(posted[1].body)).toEqual({ date: '2026-08-05', windowStart: null, membershipKey: null });
  });

  it('an older payload (no day_only) with no window shows no day-only note', async () => {
    stubFetch({ get: jsonResponse(upcomingPayload({ appointment: { date: '2026-08-05', windowStart: null, arrivalWindow: null } })) });
    renderPage();
    expect(await screen.findByText(/Wednesday, August 5/)).toBeInTheDocument();
    expect(screen.queryByText(/texted the day before/)).not.toBeInTheDocument();
  });

  it('names the service in the heading and shows the tech with the tracking promise', async () => {
    stubFetch();

    renderPage();

    // No greeting by name: the token is per-visit and reaches spouses,
    // tenants and buyers, each of whom the SMS greeted by THEIR name.
    expect(await screen.findByText(/Your quarterly pest control is/)).toBeInTheDocument();
    expect(screen.queryByText(/Hi Pat/)).not.toBeInTheDocument();
    expect(screen.getByText('Adam is your technician')).toBeInTheDocument();
    expect(screen.getByText('The same technician as your last visit.')).toBeInTheDocument();
    expect(screen.getByText(/live tracking link/)).toBeInTheDocument();
  });

  it('shows the calm first-visit handoff line with first name only when assigned to a new tech', async () => {
    stubFetch({
      get: jsonResponse(upcomingPayload({
        tech: { firstName: 'Jordan', photoUrl: null, sameAsLastVisit: false, isNewTechForCustomer: true },
      })),
    });

    renderPage();

    expect(await screen.findByText('Jordan is your technician')).toBeInTheDocument();
    expect(screen.getByText('First visit with Jordan. Glad to care for your home.')).toBeInTheDocument();
    expect(screen.queryByText('The same technician as your last visit.')).not.toBeInTheDocument();

    cleanup();
    stubFetch({
      get: jsonResponse(upcomingPayload({
        tech: { firstName: 'Jordan', photoUrl: 'https://img.test/jordan.jpg', sameAsLastVisit: false, isNewTechForCustomer: false },
      })),
    });
    renderPage();
    expect(await screen.findByText('Jordan is your technician')).toBeInTheDocument();
    expect(screen.queryByText(/First visit with Jordan/)).not.toBeInTheDocument();
  });

  it('shows the plan note for a recurring visit and a neutral note for a one-time', async () => {
    stubFetch();
    renderPage();
    expect(await screen.findByText(/Part of your regular plan/)).toBeInTheDocument();
    expect(screen.getByText(/re-anchor around the new date/)).toBeInTheDocument();
    cleanup();

    stubFetch({ get: jsonResponse(upcomingPayload({ plan: { isRecurring: false, collectiveAnchor: false } })) });
    renderPage();
    expect(await screen.findByText(/One-time treatment/)).toBeInTheDocument();
    // NO guarantee language on one-time visits: coverage varies by service
    // and some one-time work (Bora-Care) carries a SIGNED no-retreatment
    // agreement a blanket promise would contradict (codex P1).
    expect(screen.queryByText(/Guarantee/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/activity comes back/i)).not.toBeInTheDocument();
    expect(screen.getByText(/service report will cover/)).toBeInTheDocument();
  });

  it('shows the storm heads-up only when the forecast is stormy', async () => {
    stubFetch();
    renderPage();
    await screen.findByText(/15% rain/);
    expect(screen.queryByText(/Storms are possible/)).not.toBeInTheDocument();
    cleanup();

    stubFetch({ get: jsonResponse(upcomingPayload({ weather: { rainChance: 70, stormy: true } })) });
    renderPage();
    expect(await screen.findByText(/Storms are possible that day/)).toBeInTheDocument();
    expect(screen.getByText(/dry hours to bond/)).toBeInTheDocument();
  });

  it('confirms in place and drops the CTA once confirmed', async () => {
    const fetchMock = stubFetch({ post: jsonResponse({ success: true, confirmed: true }) });

    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: 'Confirm this appointment' }));

    await waitFor(() => {
      expect(screen.queryByRole('button', { name: 'Confirm this appointment' })).not.toBeInTheDocument();
    });
    const posted = fetchMock.mock.calls.find(([, o]) => o?.method === 'POST');
    expect(String(posted[0])).toContain('/confirm');
    // The POST carries the slot on screen so the server can refuse to
    // confirm a visit an office bulk reschedule moved underneath it.
    expect(JSON.parse(posted[1].body)).toEqual({ date: '2026-08-05', windowStart: '09:00', membershipKey: null });
    // The tap has visible feedback — plain text, no chip (codex P1).
    expect(await screen.findByRole('status')).toHaveTextContent("Confirmed. We'll see you then.");
    expect(screen.queryByRole('button', { name: 'Confirm this appointment' })).not.toBeInTheDocument();
  });

  it('a grouped visit (no reschedule token) lists its services and offers the call/text path instead of a slot picker', async () => {
    stubFetch({ get: jsonResponse(upcomingPayload({
      service: { type: 'Quarterly Pest Control', names: ['Quarterly Pest Control', 'Lawn Fertilization'], visit: { serviceCount: 2 } },
      rescheduleToken: null,
    })) });
    renderPage();
    expect([...(await screen.findByTestId('visit-services')).children].map((li) => li.textContent)).toEqual(['Quarterly Pest Control', 'Lawn Fertilization']);
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(/^Your services are (booked|tomorrow)\.$/);
    expect(screen.getByTestId('visit-grouped-reschedule')).toHaveTextContent("we'll move the whole visit together");
    expect(screen.queryByText('See open times')).toBeNull();
  });

  it('an already-confirmed visit shows no Confirm CTA', async () => {
    stubFetch({ get: jsonResponse(upcomingPayload({ confirmed: true })) });

    renderPage();

    await screen.findByText(/is booked/);
    expect(screen.queryByRole('button', { name: 'Confirm this appointment' })).not.toBeInTheDocument();
  });

  it('honors the server confirmable flag — no CTA that would deterministically 409', async () => {
    // Dispatch-owned pending rows return confirmable:false with the visit
    // still viewable; the button must not render (codex P1).
    stubFetch({ get: jsonResponse(upcomingPayload({ confirmable: false })) });

    renderPage();

    expect(await screen.findByText(/quarterly pest control/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Confirm this appointment' })).not.toBeInTheDocument();
  });

  it('a visit that changed under the customer reloads instead of retrying a stale action', async () => {
    const fetchMock = stubFetch({
      post: jsonResponse({ error: 'gone', code: 'NOT_CONFIRMABLE' }, 409),
    });

    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: 'Confirm this appointment' }));

    expect(await screen.findByText(/just changed/)).toBeInTheDocument();
    await waitFor(() => {
      const loads = fetchMock.mock.calls.filter(([, o]) => o?.method !== 'POST');
      expect(loads.length).toBeGreaterThan(1);
    });
  });

  it('links the calendar file and the reschedule page', async () => {
    stubFetch();

    renderPage();

    const cal = await screen.findByText('Add to calendar');
    expect(cal.closest('a')).toHaveAttribute('href', expect.stringContaining('/calendar.ics'));
    expect(screen.getByText('See open times').closest('a')).toHaveAttribute('href', '/reschedule/deadbeef');
  });

  it('a visit already too close to move online (canMoveOnline: false) hides the See open times card and the pre-confirm hint, but keeps the token-independent Questions card (C3/C6)', async () => {
    stubFetch({ get: jsonResponse(upcomingPayload({ canMoveOnline: false })) });

    renderPage();

    await screen.findByRole('button', { name: 'Confirm this appointment' });
    expect(screen.queryByText('See open times')).toBeNull();
    expect(screen.queryByText('Need a different time?')).toBeNull();
    // The always-present contact fallback still renders.
    expect(screen.getByText('Questions?')).toBeInTheDocument();
  });
});

// GATE_VISIT_PREP_PHOTOS (customer-visit-photos-scope-20260928.md). The
// form's own behavior (chips, disabled Send, error-code mapping) is unit
// tested in components/visit-prep/VisitPrepPhotoForm.test.jsx — these cover
// only the page-level wiring: whether the block mounts, and that a real
// submit reaches the right multipart URL.
describe('AppointmentPage visit prep photos block', () => {
  it('renders nothing when the payload omits prepPhotos (gate off)', async () => {
    stubFetch();
    renderPage();
    await screen.findByText(/is booked/);
    expect(screen.queryByText('Anything you want your technician to look at?')).not.toBeInTheDocument();
  });

  it('renders nothing when prepPhotos.eligible is false', async () => {
    stubFetch({ get: jsonResponse(upcomingPayload({ prepPhotos: { eligible: false, photoCount: 0, photosRemaining: 6 } })) });
    renderPage();
    await screen.findByText(/is booked/);
    expect(screen.queryByText('Anything you want your technician to look at?')).not.toBeInTheDocument();
  });

  it('renders the block when prepPhotos.eligible is true, below Add to calendar and above Need a different time', async () => {
    stubFetch({ get: jsonResponse(upcomingPayload({ prepPhotos: { eligible: true, photoCount: 0, photosRemaining: 6 } })) });
    renderPage();

    expect(await screen.findByText('Anything you want your technician to look at?')).toBeInTheDocument();
    const order = [...document.body.querySelectorAll('[data-glass="card"]')]
      .map((el) => el.textContent);
    const calIdx = order.findIndex((t) => t.includes('Add to calendar'));
    const prepIdx = order.findIndex((t) => t.includes('Anything you want your technician'));
    const needIdx = order.findIndex((t) => t.includes('Need a different time'));
    expect(calIdx).toBeGreaterThanOrEqual(0);
    expect(prepIdx).toBeGreaterThan(calIdx);
    expect(needIdx).toBeGreaterThan(prepIdx);
  });

  it('sends a real POST to the token-scoped photos route and shows the acknowledgment on success', async () => {
    const fetchMock = stubFetch({
      get: jsonResponse(upcomingPayload({ prepPhotos: { eligible: true, photoCount: 0, photosRemaining: 6 } })),
      post: jsonResponse({ ok: true, prepPhotos: { eligible: true, photoCount: 1, photosRemaining: 5, photosAdded: 1 } }, 201),
    });
    renderPage();

    await screen.findByText('Anything you want your technician to look at?');
    const file = new File(['photo'], 'bug.jpg', { type: 'image/jpeg' });
    fireEvent.change(screen.getByTestId('visit-prep-library-input'), { target: { files: [file] } });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Send' })).not.toBeDisabled());
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));

    expect(await screen.findByText('Got it.')).toBeInTheDocument();
    expect(screen.getByText('1 photo sent')).toBeInTheDocument();

    const posted = fetchMock.mock.calls.find(([, o]) => o?.method === 'POST');
    expect(String(posted[0])).toContain('/appointment/deadbeef/photos');
    expect(posted[1].body).toBeInstanceOf(FormData);
    // No manual Content-Type — the browser must set the multipart boundary.
    expect(posted[1].headers).toBeUndefined();
  });

  it('a 404 on submit hides the form behind one neutral line', async () => {
    stubFetch({
      get: jsonResponse(upcomingPayload({ prepPhotos: { eligible: true, photoCount: 0, photosRemaining: 6 } })),
      post: jsonResponse({ error: 'Not found' }, 404),
    });
    renderPage();

    await screen.findByText('Anything you want your technician to look at?');
    const file = new File(['photo'], 'bug.jpg', { type: 'image/jpeg' });
    fireEvent.change(screen.getByTestId('visit-prep-library-input'), { target: { files: [file] } });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Send' })).not.toBeDisabled());
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));

    expect(await screen.findByText('Photos can no longer be added to this visit.')).toBeInTheDocument();
  });

  it('a 409 cap response retires the form to the terminal full state', async () => {
    stubFetch({
      get: jsonResponse(upcomingPayload({ prepPhotos: { eligible: true, photoCount: 6, photosRemaining: 3 } })),
      post: jsonResponse({ error: "You've reached the photo limit for this visit.", code: 'PREP_CAP_REACHED' }, 409),
    });
    renderPage();

    await screen.findByText('Anything you want your technician to look at?');
    const file = new File(['photo'], 'bug.jpg', { type: 'image/jpeg' });
    fireEvent.change(screen.getByTestId('visit-prep-library-input'), { target: { files: [file] } });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Send' })).not.toBeDisabled());
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));

    expect(await screen.findByText('This visit already has the most photos it can take.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Send' })).not.toBeInTheDocument();
  });

  it('a 503 response shows a short retry line', async () => {
    stubFetch({
      get: jsonResponse(upcomingPayload({ prepPhotos: { eligible: true, photoCount: 0, photosRemaining: 6 } })),
      post: jsonResponse({ error: 'Photo storage is unavailable — try again shortly.', code: 'PREP_STORAGE_UNAVAILABLE' }, 503),
    });
    renderPage();

    await screen.findByText('Anything you want your technician to look at?');
    const file = new File(['photo'], 'bug.jpg', { type: 'image/jpeg' });
    fireEvent.change(screen.getByTestId('visit-prep-library-input'), { target: { files: [file] } });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Send' })).not.toBeDisabled());
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));

    expect(await screen.findByText('Please try again in a moment.')).toBeInTheDocument();
  });
});

describe('AppointmentPage lawn prep card', () => {
  it('renders nothing when the payload has no lawnPrep key', async () => {
    stubFetch();
    renderPage();
    await screen.findByText(/Wednesday, August 5/);
    expect(screen.queryByTestId('lawn-prep-card')).not.toBeInTheDocument();
    expect(screen.queryByText('Before your lawn visit')).not.toBeInTheDocument();
  });

  it('petsOnFile false: the three lines and an Add your pets link to the portal Pets section', async () => {
    stubFetch({ get: jsonResponse(upcomingPayload({ lawnPrep: { petsOnFile: false } })) });
    renderPage();
    const card = await screen.findByTestId('lawn-prep-card');
    expect(card).toHaveTextContent('Before your lawn visit');
    expect(card.querySelectorAll('li')).toHaveLength(3);
    expect(card).toHaveTextContent('Keep sprinklers off the night before and the morning of your visit. We treat a dry lawn.');
    expect(card).toHaveTextContent('Mowing due? Mow at least 2 days before your visit, and wait 2 days after.');
    expect(card).toHaveTextContent('Clear the lawn: toys, hoses, pet bowls and pet waste. Unlock the gate. Keep pets and kids inside while we treat.');
    expect(card).toHaveTextContent('Tell us about your pets, so we can plan each visit around them.');
    expect(screen.getByRole('link', { name: 'Add your pets' })).toHaveAttribute('href', '/?tab=property#pets');
    expect(screen.queryByRole('link', { name: 'Update your pets' })).not.toBeInTheDocument();
  });

  // Owner 2026-11-14: once the customer has added pets, no pets link before or after the visit.
  it('petsOnFile true: the three lines and no pets ask or pets link', async () => {
    stubFetch({ get: jsonResponse(upcomingPayload({ lawnPrep: { petsOnFile: true } })) });
    renderPage();
    const card = await screen.findByTestId('lawn-prep-card');
    expect(card.querySelectorAll('li')).toHaveLength(3);
    expect(card).toHaveTextContent('Keep pets and kids inside while we treat.');
    expect(card).not.toHaveTextContent('Your pets');
    expect(card).not.toHaveTextContent('Tell us about your pets');
    expect(card.querySelector('a')).toBeNull();
    expect(document.querySelector('a[href*="#pets"]')).toBeNull();
  });
});

describe('AppointmentPage lawn prep card watering line', () => {
  const LINE = 'On your watering day, use the 12:01 to 4 AM window, not the evening one. A lawn that stays wet all night gets more fungus.';

  it('shows the server-chosen wateringLine as a fourth bullet after the three lines, with or without pets on file', async () => {
    for (const petsOnFile of [false, true]) {
      stubFetch({ get: jsonResponse(upcomingPayload({ lawnPrep: { petsOnFile, wateringLine: LINE } })) });
      const { unmount } = renderPage();
      const card = await screen.findByTestId('lawn-prep-card');
      const bullets = [...card.querySelectorAll('li')];
      expect(bullets).toHaveLength(4);
      expect(bullets[3]).toHaveTextContent(LINE);
      expect(bullets[3]).toBe(screen.getByTestId('lawn-prep-watering-line'));
      expect(bullets[2]).toHaveTextContent('Clear the lawn');
      unmount();
    }
  });

  it('shows no fourth bullet and no hour words when the payload has no wateringLine (or an empty or non-text one)', async () => {
    for (const lawnPrep of [{ petsOnFile: false }, { petsOnFile: false, wateringLine: '' }, { petsOnFile: false, wateringLine: 42 }]) {
      stubFetch({ get: jsonResponse(upcomingPayload({ lawnPrep })) });
      const { unmount } = renderPage();
      const card = await screen.findByTestId('lawn-prep-card');
      expect(card.querySelectorAll('li')).toHaveLength(3);
      expect(screen.queryByTestId('lawn-prep-watering-line')).not.toBeInTheDocument();
      expect(card).not.toHaveTextContent(/\bAM\b|\bPM\b/);
      unmount();
    }
  });
});

describe('AppointmentPage non-upcoming states', () => {
  it('each terminal state gets its own copy and contact options, never the appointment card', async () => {
    const cases = [
      ['completed', /This visit is complete/],
      ['cancelled', /This appointment was cancelled/],
      ['in_progress', /Your technician is on the way/],
      ['past', /time has passed/],
      ['not_available', /can't show this appointment/],
    ];
    for (const [state, matcher] of cases) {
      stubFetch({ get: jsonResponse({ state, service: { type: 'Pest Control' }, appointment: {} }) });
      renderPage();
      expect(await screen.findByText(matcher)).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Confirm this appointment' })).not.toBeInTheDocument();
      expect(screen.queryByText('Add to calendar')).not.toBeInTheDocument();
      expect(screen.getByText('Text Waves')).toBeInTheDocument();
      cleanup();
    }
  });

  it('a confirm answer of confirmed:false (a sibling stayed pending) still retires the CTA without erroring', async () => {
    stubFetch({ post: jsonResponse({ success: true, confirmed: false }) });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm this appointment' }));
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: 'Confirm this appointment' })).not.toBeInTheDocument();
    });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('a past grouped visit gets the call/text guidance, never a "Pick a new time" link that /reschedule refuses', async () => {
    stubFetch({ get: jsonResponse({ state: 'past', service: { type: 'Pest Control' }, appointment: {} }) });
    renderPage();
    expect(await screen.findByText(/time has passed/)).toBeInTheDocument();
    expect(screen.getByText('Pick a new time')).toHaveAttribute('href', '/reschedule/deadbeef');
    cleanup();

    stubFetch({ get: jsonResponse({
      state: 'past',
      service: { type: 'Pest Control', visit: { serviceCount: 2, services: ['Pest Control', 'Lawn Fertilization'], windowStart: '09:00' } },
      appointment: {},
    }) });
    renderPage();
    expect(await screen.findByText(/time has passed/)).toBeInTheDocument();
    expect(screen.getByText(/move the whole visit together/)).toBeInTheDocument();
    expect(screen.queryByText('Pick a new time')).not.toBeInTheDocument();
    expect(screen.getByText('Text Waves')).toBeInTheDocument();
  });

  it('a 404 token shows the friendly not-found card', async () => {
    stubFetch({ get: jsonResponse({ error: 'Not found' }, 404) });

    renderPage();

    expect(await screen.findByText('We can’t find that appointment')).toBeInTheDocument();
  });

  it('a temporary outage is distinguished from a bad link and can be retried', async () => {
    const fetchMock = stubFetch({ get: jsonResponse({ error: 'unavailable' }, 503) });

    renderPage();

    expect(await screen.findByText('We can’t load your appointment')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(fetchMock.mock.calls.length).toBeGreaterThan(1));
  });
});
