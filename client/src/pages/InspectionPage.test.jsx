// @vitest-environment jsdom
//
// Public consultation-booking link (/inspection/:token) — the `inspection`
// flow in ScheduleFlowPage.jsx ("Book with Adam", scope doc
// lead-inspection-link-scope.md §3). Gone/expired/already_booked/converted
// terminal cards, the address-first gate (including its own out-of-area
// stop), the page-level out-of-area stop raised from the commit response
// (+ waitlist join), the happy-path booking, SLOT_TAKEN recovery, and the
// ?slot= preselect with its nearest-slot fallback notice.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import ScheduleFlowPage from './ScheduleFlowPage';

// PublicStateCard and BrandCard come through for real — see ReservicePage.test.jsx.
vi.mock('../components/brand', async (importOriginal) => ({
  ...(await importOriginal()),
  WavesShell: ({ children }) => <div>{children}</div>,
  CustomerColumn: ({ children, ...props }) => <div {...props}>{children}</div>,
}));

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

function okPayload(overrides = {}) {
  return {
    state: 'ok',
    lead: { first_name: 'Pat', phone_masked: '***0101', has_address: true, address_display: '123 Palm Ave, Bradenton 34209' },
    needs_address: false,
    selfServeNotice: true,
    availability: {
      slots: [],
      nearby: false,
      rangeFrom: '2026-07-11',
      rangeTo: '2026-07-24',
      days: [
        {
          date: '2026-07-12',
          fullDate: 'Sunday, July 12',
          nearby: false,
          slots: [
            { start_time: '13:00', end_time: '13:30', start_label: '1:00 PM', end_label: '1:30 PM', technician_id: 'tech-1' },
          ],
        },
      ],
    },
    ...overrides,
  };
}

// One open start on Monday, July 13 (a list for another address than okPayload's).
function mondayAvailability(start, label) {
  return {
    ...okPayload().availability,
    days: [{ date: '2026-07-13', fullDate: 'Monday, July 13', nearby: false, slots: [{ start_time: start, end_time: '09:30', start_label: label, end_label: '9:30 AM', technician_id: 'tech-1' }] }],
  };
}

function renderPage(path = '/inspection/deadbeef') {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/inspection/:token" element={<ScheduleFlowPage flow="inspection" />} />
      </Routes>
    </MemoryRouter>
  );
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

// URL-aware fetch stub. `post` answers the commit (POST base token URL, no
// suffix); `availability` answers POST .../availability; `waitlist` answers
// POST .../waitlist; `findSlots` answers POST .../find-slots.
function stubFetch({ get, post, availability, waitlist, findSlots } = {}) {
  const fetchMock = vi.fn((url, opts = {}) => {
    const u = String(url);
    if (u.includes('/public/ui-flags')) {
      return Promise.resolve(jsonResponse({ portalGlass: false }));
    }
    if (u.includes('/find-slots')) {
      return Promise.resolve(findSlots || jsonResponse({ error: 'unexpected find-slots call' }, 500));
    }
    if (u.includes('/waitlist')) {
      return Promise.resolve(waitlist || jsonResponse({ error: 'unexpected waitlist call' }, 500));
    }
    if (u.includes('/availability') && opts.method === 'POST') {
      return Promise.resolve(availability || jsonResponse({ error: 'unexpected availability call' }, 500));
    }
    if (opts.method === 'POST') {
      return Promise.resolve(post || jsonResponse({ error: 'unexpected POST' }, 500));
    }
    return Promise.resolve(get || jsonResponse(okPayload()));
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

describe('InspectionPage terminal states', () => {
  it('gone: renders a helpful card, never a dead link', async () => {
    stubFetch({ get: jsonResponse({ state: 'gone' }) });
    renderPage();
    expect(await screen.findByText(/couldn.t find that lead/i)).toBeInTheDocument();
  });

  it('expired: link-expired card', async () => {
    stubFetch({ get: jsonResponse({ state: 'expired' }) });
    renderPage();
    expect(await screen.findByText(/this link has expired/i)).toBeInTheDocument();
  });

  it('already_booked: shows the existing visit and its reschedule link', async () => {
    stubFetch({
      get: jsonResponse({
        state: 'already_booked',
        lead: { first_name: 'Pat', phone_masked: '***0101', has_address: true, address_display: null },
        visit: { date: '2026-07-15', window: { start: '09:00', end: '09:30' }, serviceType: 'Waves Assessment' },
        rescheduleUrl: '/reschedule/feedface',
      }),
    });
    renderPage();
    expect(await screen.findByText(/already on the calendar/i)).toBeInTheDocument();
    const move = screen.getByRole('link', { name: /Move that visit/i });
    expect(move).toHaveAttribute('href', '/reschedule/feedface');
  });

  it('converted: same shape, "already a Waves customer" copy', async () => {
    stubFetch({
      get: jsonResponse({
        state: 'converted',
        lead: { first_name: 'Pat', phone_masked: '***0101', has_address: true, address_display: null },
        visit: { date: '2026-08-01', window: { start: '10:00', end: '11:00' }, serviceType: 'General Pest Control' },
        rescheduleUrl: '/reschedule/abc123',
      }),
    });
    renderPage();
    expect((await screen.findAllByText(/already a Waves customer/i)).length).toBeGreaterThan(0);
  });

  // Codex #4737 r4 P2: a converted lead with no upcoming visit is never told
  // they are "on the calendar".
  it('converted with no visit: customer wording, never "already on the calendar"', async () => {
    stubFetch({
      get: jsonResponse({
        state: 'converted',
        lead: { first_name: 'Pat', phone_masked: '***0101', has_address: true, address_display: null },
        visit: null,
        rescheduleUrl: null,
      }),
    });
    renderPage();
    expect((await screen.findAllByText(/already a Waves customer/i)).length).toBeGreaterThan(0);
    expect(screen.queryByText(/already on the calendar/i)).toBeNull();
  });

  // Codex #4737 r4 P2: the page shows the catalog duration the server books with.
  it('ok: shows the server-supplied catalog duration, not a hardcoded one', async () => {
    stubFetch({ get: jsonResponse({ ...okPayload(), durationMinutes: 45 }) });
    renderPage();
    expect(await screen.findByText(/about 45 minutes/)).toBeInTheDocument();
    expect(screen.queryByText(/About 30 minutes/)).toBeNull();
  });

  // Round 9 (Codex pre-push P1, 2026-09-24): GET now routes through
  // finalizeBookingLocation, same as every other producer of a booking
  // location — a stored address outside the service area stops the page
  // right from initial load instead of falling through to needs_address:
  // false with an empty calendar.
  it('out_of_area (GET): a stored address that resolves outside the service area gets the same stop card as the commit-time version', async () => {
    stubFetch({
      get: jsonResponse({
        state: 'out_of_area',
        county: 'Hardee',
        lead: { first_name: 'Pat', phone_masked: '***0101', has_address: true, address_display: '1 Somewhere Rd, Wauchula 33873' },
      }),
      waitlist: jsonResponse({ ok: true }),
    });
    renderPage();

    expect(await screen.findByText(/we don.t service this area yet/i)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Email address'), { target: { value: 'pat@example.com' } });
    fireEvent.click(screen.getByRole('button', { name: /Notify me/i }));
    expect(await screen.findByText(/you.re on the list/i)).toBeInTheDocument();
  });

  it.each([
    ['a refusal says the customer is not on the list', 400, "We couldn't add you to the list."],
    ['a server failure does not, because the signup may be saved', 500, 'Something went wrong.'],
  ])('waitlist signup: %s', async (_name, status, words) => {
    stubFetch({ get: jsonResponse({ state: 'out_of_area', county: 'Hardee' }), waitlist: jsonResponse({}, status) });
    renderPage();
    fireEvent.change(await screen.findByLabelText('Email address'), { target: { value: 'pat@example.com' } });
    fireEvent.click(screen.getByRole('button', { name: /Notify me/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent(words);
  });

  it('service_area_unavailable (GET): a recoverable retry message where the calendar would be, never an empty-times card', async () => {
    const fetchMock = stubFetch({
      get: jsonResponse({
        state: 'ok',
        lead: { first_name: 'Pat', phone_masked: '***0101', has_address: true, address_display: '123 Palm Ave, Bradenton 34209' },
        needs_address: false,
        availability: null,
        selfServeNotice: true,
        service_area_unavailable: true,
      }),
    });
    renderPage();

    expect(await screen.findByText(/couldn.t confirm your service area/i)).toBeInTheDocument();
    expect(screen.queryByText(/don.t have open times to offer online/i)).not.toBeInTheDocument();

    const before = fetchMock.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: /Try again/i }));
    await waitFor(() => expect(fetchMock.mock.calls.length).toBeGreaterThan(before));
  });
});

describe('InspectionPage address-first gate', () => {
  it('needs_address: asks for an address, resolves it, then shows the picker', async () => {
    const fetchMock = stubFetch({
      get: jsonResponse(okPayload({
        needs_address: true,
        availability: null,
        lead: { first_name: 'Pat', phone_masked: '***0101', has_address: false, address_display: null },
      })),
      availability: jsonResponse({ availability: okPayload().availability, needs_address: false }),
    });
    renderPage();

    expect(await screen.findByText(/where should we come by/i)).toBeInTheDocument();
    expect(screen.getByLabelText('Address for the visit')).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Address for the visit'), { target: { value: '123 Palm Ave, Bradenton, FL 34209' } });
    fireEvent.click(screen.getByRole('button', { name: /Show open times/i }));

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Choose 1:00 PM on Sunday, July 12/i })).toBeInTheDocument();
    });
    const call = fetchMock.mock.calls.find(([url]) => String(url).includes('/availability'));
    expect(JSON.parse(call[1].body)).toEqual({ address: '123 Palm Ave, Bradenton, FL 34209' });
  });

  // Codex #4737 r5 P1: the lead can correct a stored address; the typed one
  // then rides the commit and wins on the server.
  it('"Different address?" re-opens the address form, and the corrected address drives availability', async () => {
    const fetchMock = stubFetch({
      get: jsonResponse(okPayload({
        lead: { first_name: 'Pat', phone_masked: '***0101', has_address: true, address_display: '1 First Try Rd, Bradenton' },
      })),
      availability: jsonResponse({ availability: okPayload().availability, needs_address: false }),
    });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: /Different address\?/i }));
    fireEvent.change(await screen.findByLabelText('Address for the visit'), { target: { value: '2 Corrected Ave, Bradenton, FL 34209' } });
    fireEvent.click(screen.getByRole('button', { name: /Show open times/i }));
    await waitFor(() => {
      const call = fetchMock.mock.calls.find(([url]) => String(url).includes('/availability'));
      expect(JSON.parse(call[1].body)).toEqual({ address: '2 Corrected Ave, Bradenton, FL 34209' });
    });
    // Codex #4737 r6 P2: the hero shows the address being booked.
    expect(await screen.findByText('2 Corrected Ave, Bradenton, FL 34209')).toBeInTheDocument();
    expect(screen.queryByText('1 First Try Rd, Bradenton')).not.toBeInTheDocument();
  });

  it('needs_address + out of area: stops on the waitlist card instead of the picker', async () => {
    stubFetch({
      get: jsonResponse(okPayload({
        needs_address: true,
        availability: null,
        lead: { first_name: 'Pat', phone_masked: '***0101', has_address: false, address_display: null },
      })),
      availability: jsonResponse({ error: 'out_of_area', county: 'Hardee', waitlist_ticket: 'signed-ticket' }, 422),
      waitlist: jsonResponse({ ok: true }),
    });
    const fetchMock = globalThis.fetch;
    renderPage();

    fireEvent.change(await screen.findByLabelText('Address for the visit'), { target: { value: '1 Somewhere Rd, Wauchula, FL 33873' } });
    fireEvent.click(screen.getByRole('button', { name: /Show open times/i }));

    expect(await screen.findByText(/we don.t service this area yet/i)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Email address'), { target: { value: 'pat@example.com' } });
    fireEvent.click(screen.getByRole('button', { name: /Notify me/i }));
    expect(await screen.findByText(/you.re on the list/i)).toBeInTheDocument();
    // Codex #4737 r15 P0: the server's signed ticket rides the join — never
    // a client-supplied county.
    const join = fetchMock.mock.calls.find(([url]) => String(url).includes('/waitlist'));
    expect(JSON.parse(join[1].body)).toEqual({ email: 'pat@example.com', waitlist_ticket: 'signed-ticket' });
  });

  it('needs_address + address_unresolved: stays on the form with an inline message, never the waitlist stop', async () => {
    stubFetch({
      get: jsonResponse(okPayload({
        needs_address: true,
        availability: null,
        lead: { first_name: 'Pat', phone_masked: '***0101', has_address: false, address_display: null },
      })),
      availability: jsonResponse({ error: 'address_unresolved' }, 422),
    });
    renderPage();

    fireEvent.change(await screen.findByLabelText('Address for the visit'), { target: { value: 'gibberish text' } });
    fireEvent.click(screen.getByRole('button', { name: /Show open times/i }));

    expect(await screen.findByText(/couldn.t find that address/i)).toBeInTheDocument();
    // Still on the address form — never the out-of-area stop.
    expect(screen.getByLabelText('Address for the visit')).toBeInTheDocument();
    expect(screen.queryByText(/we don.t service this area yet/i)).not.toBeInTheDocument();
  });

  it('needs_address + service_area_unavailable: stays on the form with a retry message — not a verdict either way', async () => {
    stubFetch({
      get: jsonResponse(okPayload({
        needs_address: true,
        availability: null,
        lead: { first_name: 'Pat', phone_masked: '***0101', has_address: false, address_display: null },
      })),
      availability: jsonResponse({ error: 'service_area_unavailable' }, 503),
    });
    renderPage();

    fireEvent.change(await screen.findByLabelText('Address for the visit'), { target: { value: '123 Palm Ave, Bradenton, FL 34209' } });
    fireEvent.click(screen.getByRole('button', { name: /Show open times/i }));

    expect(await screen.findByText(/couldn.t confirm your service area/i)).toBeInTheDocument();
    expect(screen.getByLabelText('Address for the visit')).toBeInTheDocument();
    expect(screen.queryByText(/we don.t service this area yet/i)).not.toBeInTheDocument();
    expect(screen.queryByText('service_area_unavailable')).not.toBeInTheDocument();
  });
});

describe('InspectionPage booking', () => {
  it('happy path: pick a time, confirm, success card links the rescheduler', async () => {
    const fetchMock = stubFetch({
      post: jsonResponse({
        success: true,
        state: 'ok',
        visit: { date: '2026-07-12', window: { start: '13:00', end: '13:30' } },
        startLabel: '1:00 PM',
        endLabel: '1:30 PM',
        rescheduleUrl: '/reschedule/feedface',
      }),
    });
    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: /Choose 1:00 PM on Sunday, July 12/i }));
    fireEvent.click(screen.getByRole('button', { name: /^Book /i }));

    await waitFor(() => {
      expect(screen.getByText(/you.re on the calendar/i)).toBeInTheDocument();
    });
    expect(screen.getByRole('link', { name: /Reschedule it/i })).toHaveAttribute('href', '/reschedule/feedface');

    const commit = fetchMock.mock.calls.find(([url, opts]) => opts?.method === 'POST'
      && !String(url).includes('find-slots') && !String(url).includes('availability') && !String(url).includes('waitlist'));
    const body = JSON.parse(commit[1].body);
    expect(body).toMatchObject({ date: '2026-07-12', time: '13:00' });
  });

  it('optional notes ride the commit payload', async () => {
    const fetchMock = stubFetch({
      post: jsonResponse({
        success: true, state: 'ok',
        visit: { date: '2026-07-12', window: { start: '13:00', end: '13:30' } },
        startLabel: '1:00 PM', endLabel: '1:30 PM', rescheduleUrl: null,
      }),
    });
    renderPage();
    fireEvent.change(await screen.findByLabelText(/Anything we should know/i), { target: { value: 'Ants in the kitchen' } });
    fireEvent.click(screen.getByRole('button', { name: /Choose 1:00 PM on Sunday, July 12/i }));
    fireEvent.click(screen.getByRole('button', { name: /^Book /i }));
    await waitFor(() => expect(screen.getByText(/you.re on the calendar/i)).toBeInTheDocument());
    const commit = fetchMock.mock.calls.find(([url, opts]) => opts?.method === 'POST'
      && !String(url).includes('find-slots') && !String(url).includes('availability') && !String(url).includes('waitlist'));
    expect(JSON.parse(commit[1].body).notes).toBe('Ants in the kitchen');
  });

  it('slot_taken: clears the pick, refreshes availability, and shows a retry notice', async () => {
    stubFetch({
      post: jsonResponse({ error: 'That time is no longer open.', code: 'SLOT_TAKEN', availability: okPayload().availability }, 409),
    });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: /Choose 1:00 PM on Sunday, July 12/i }));
    fireEvent.click(screen.getByRole('button', { name: /^Book /i }));
    expect(await screen.findByText(/just taken/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Book /i })).not.toBeInTheDocument();
  });

  it('out_of_area on commit: stops on the dedicated card, not a generic error', async () => {
    stubFetch({
      post: jsonResponse({ error: 'out_of_area', county: 'Hardee' }, 422),
    });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: /Choose 1:00 PM on Sunday, July 12/i }));
    fireEvent.click(screen.getByRole('button', { name: /^Book /i }));
    expect(await screen.findByText(/we don.t service this area yet/i)).toBeInTheDocument();
  });

  it('address_unresolved on commit: an inline message, never the raw error code or the out-of-area stop', async () => {
    stubFetch({
      post: jsonResponse({ error: 'address_unresolved' }, 422),
    });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: /Choose 1:00 PM on Sunday, July 12/i }));
    fireEvent.click(screen.getByRole('button', { name: /^Book /i }));
    expect(await screen.findByText(/couldn.t verify that address/i)).toBeInTheDocument();
    expect(screen.queryByText('address_unresolved')).not.toBeInTheDocument();
    expect(screen.queryByText(/we don.t service this area yet/i)).not.toBeInTheDocument();
  });

  it('service_area_unavailable on commit: a retry message, never the raw error code or the out-of-area stop', async () => {
    stubFetch({
      post: jsonResponse({ error: 'service_area_unavailable' }, 503),
    });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: /Choose 1:00 PM on Sunday, July 12/i }));
    fireEvent.click(screen.getByRole('button', { name: /^Book /i }));
    expect(await screen.findByText(/couldn.t confirm your service area/i)).toBeInTheDocument();
    expect(screen.queryByText('service_area_unavailable')).not.toBeInTheDocument();
    expect(screen.queryByText(/we don.t service this area yet/i)).not.toBeInTheDocument();
  });

  // P1, 2026-09-24: eligibility can change between page load and commit
  // (idempotent replay, or a race with another booking) — the commit's 200
  // response then carries a terminal `state` other than 'ok'. Previously
  // only ALREADY_BOOKED (via `code`) triggered a reload; converted and gone
  // fell through to a generic "something went wrong" line. Both must now
  // render the SAME terminal card GET itself would show, straight from the
  // commit response — no reload, no generic error.
  it('converted on commit: replaces the picker with the existing-visit card, not a generic error', async () => {
    stubFetch({
      post: jsonResponse({
        state: 'converted',
        lead: { first_name: 'Pat', phone_masked: '***0101', has_address: true, address_display: null },
        visit: { date: '2026-08-01', window: { start: '10:00', end: '11:00' }, serviceType: 'General Pest Control' },
        rescheduleUrl: '/reschedule/abc123',
      }),
    });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: /Choose 1:00 PM on Sunday, July 12/i }));
    fireEvent.click(screen.getByRole('button', { name: /^Book /i }));
    expect((await screen.findAllByText(/already a Waves customer/i)).length).toBeGreaterThan(0);
    expect(screen.getByRole('link', { name: /Move that visit/i })).toHaveAttribute('href', '/reschedule/abc123');
    expect(screen.queryByText(/something went wrong/i)).not.toBeInTheDocument();
  });

  it('gone on commit: replaces the picker with the gone card, not a generic error', async () => {
    stubFetch({
      post: jsonResponse({ state: 'gone', lead: null, visit: null, rescheduleUrl: null }),
    });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: /Choose 1:00 PM on Sunday, July 12/i }));
    fireEvent.click(screen.getByRole('button', { name: /^Book /i }));
    expect(await screen.findByText(/couldn.t find that lead/i)).toBeInTheDocument();
    expect(screen.queryByText(/something went wrong/i)).not.toBeInTheDocument();
  });

  it('the confirm button names the picked day and arrival window (brief copy contract)', async () => {
    stubFetch();
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: /Choose 1:00 PM on Sunday, July 12/i }));
    expect(screen.getByRole('button', { name: /^Book Sun 1:00 PM.3:00 PM$/ })).toBeInTheDocument();
  });

  it('the AI search sends an address the gate already resolved this page-life', async () => {
    const fetchMock = stubFetch({
      get: jsonResponse(okPayload({
        needs_address: true,
        availability: null,
        lead: { first_name: 'Pat', phone_masked: '***0101', has_address: false, address_display: null },
      })),
      availability: jsonResponse({ availability: okPayload().availability, needs_address: false }),
      findSlots: jsonResponse({ availability: okPayload().availability, summary: 'Open Sunday afternoon.' }),
    });
    renderPage();

    fireEvent.change(await screen.findByLabelText('Address for the visit'), { target: { value: '123 Palm Ave, Bradenton, FL 34209' } });
    fireEvent.click(screen.getByRole('button', { name: /Show open times/i }));
    await screen.findByRole('button', { name: /Choose 1:00 PM on Sunday, July 12/i });

    fireEvent.change(screen.getByLabelText('Search for a service date or time'), { target: { value: 'this weekend' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));

    await waitFor(() => {
      const search = fetchMock.mock.calls.find(([url]) => String(url).includes('/find-slots'));
      expect(search).toBeTruthy();
      expect(JSON.parse(search[1].body)).toMatchObject({ query: 'this weekend', address: '123 Palm Ave, Bradenton, FL 34209' });
    });
  });
});

// Round-10 P2 :1682 — a LOCATION_CHANGED_RETRY/CUSTOMER_CHANGED_RETRY race
// answers SLOT_TAKEN with the customer's CURRENT address (address_changed +
// lead). The client must drop its held resolvedAddress and update the hero,
// so a retry never resubmits the stale supplied address.
describe('InspectionPage: an address race resets the held address (round-10 P2 :1682)', () => {
  it('after a 409 with address_changed, the hero shows the current address and the next commit carries no stale address', async () => {
    let commitCalls = 0;
    const fetchMock = vi.fn((url, opts = {}) => {
      const u = String(url);
      if (u.includes('/public/ui-flags')) return Promise.resolve(jsonResponse({ portalGlass: false }));
      if (u.includes('/find-slots')) return Promise.resolve(jsonResponse({ error: 'unexpected find-slots call' }, 500));
      if (u.includes('/waitlist')) return Promise.resolve(jsonResponse({ error: 'unexpected waitlist call' }, 500));
      if (u.includes('/availability') && opts.method === 'POST') {
        // The address gate's own resolve call — the STALE supplied address.
        return Promise.resolve(jsonResponse({ availability: okPayload().availability, needs_address: false }));
      }
      if (opts.method === 'POST') {
        commitCalls += 1;
        if (commitCalls === 1) {
          // First confirm loses a race: the customer's stored address moved
          // under the booking fence. The server answers with the address
          // actually on file NOW, never the stale one the gate resolved.
          return Promise.resolve(jsonResponse({
            error: 'Your address just changed — please pick a time again.',
            code: 'SLOT_TAKEN',
            address_changed: true,
            lead: { first_name: 'Pat', phone_masked: '***0101', has_address: true, address_display: '456 New Moved-To St, Sarasota 34231' },
            availability: okPayload().availability,
          }, 409));
        }
        return Promise.resolve(jsonResponse({
          success: true, state: 'ok',
          visit: { date: '2026-07-12', window: { start: '13:00', end: '13:30' } },
          startLabel: '1:00 PM', endLabel: '1:30 PM', rescheduleUrl: null,
        }));
      }
      // Initial GET — addressless lead, asked for one (the address-first gate).
      return Promise.resolve(jsonResponse(okPayload({
        needs_address: true,
        availability: null,
        lead: { first_name: 'Pat', phone_masked: '***0101', has_address: false, address_display: null },
      })));
    });
    vi.stubGlobal('fetch', fetchMock);
    renderPage();

    fireEvent.change(await screen.findByLabelText('Address for the visit'), { target: { value: '123 Palm Ave, Bradenton, FL 34209' } });
    fireEvent.click(screen.getByRole('button', { name: /Show open times/i }));
    await screen.findByRole('button', { name: /Choose 1:00 PM on Sunday, July 12/i });
    // The gate's own resolve already shows the supplied address in the hero.
    expect(await screen.findByText(/123 Palm Ave/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Choose 1:00 PM on Sunday, July 12/i }));
    fireEvent.click(screen.getByRole('button', { name: /^Book /i }));
    await waitFor(() => expect(screen.getByText(/just taken/i)).toBeInTheDocument());

    // The hero now shows the CURRENT address, never the stale supplied one.
    expect(await screen.findByText(/456 New Moved-To St/i)).toBeInTheDocument();
    expect(screen.queryByText(/123 Palm Ave/i)).not.toBeInTheDocument();

    // Retry — the next commit must NOT resubmit the stale supplied address.
    fireEvent.click(screen.getByRole('button', { name: /Choose 1:00 PM on Sunday, July 12/i }));
    fireEvent.click(screen.getByRole('button', { name: /^Book /i }));
    await waitFor(() => expect(screen.getByText(/you.re on the calendar/i)).toBeInTheDocument());

    const commitReqs = fetchMock.mock.calls.filter(([url, opts]) => opts?.method === 'POST'
      && !String(url).includes('find-slots') && !String(url).includes('availability') && !String(url).includes('waitlist'));
    expect(commitReqs).toHaveLength(2);
    expect(JSON.parse(commitReqs[1][1].body).address).toBeUndefined();
  });
});

// Codex #4737 r11 P2: terminal states from the address gate / slot search
// replace the page with the covered card.
describe('InspectionPage: a terminal state from /availability replaces the gate', () => {
  it('already_booked from the address gate shows the covered card', async () => {
    stubFetch({
      get: jsonResponse(okPayload({
        needs_address: true,
        availability: null,
        lead: { first_name: 'Pat', phone_masked: '***0101', has_address: false, address_display: null },
      })),
      availability: jsonResponse({
        state: 'already_booked',
        lead: { first_name: 'Pat', phone_masked: '***0101', has_address: true, address_display: null },
        visit: { date: '2099-01-05', window: { start: '09:00', end: '09:30' } },
        rescheduleUrl: null,
      }),
    });
    renderPage();
    fireEvent.change(await screen.findByLabelText('Address for the visit'), { target: { value: '123 Palm Ave, Bradenton, FL 34209' } });
    fireEvent.click(screen.getByRole('button', { name: /Show open times/i }));
    expect(await screen.findByText(/already on the calendar/i)).toBeInTheDocument();
  });
});

describe('InspectionPage: a terminal state from the held-address refresh replaces the picker', () => {
  it('"Show all open times" after a search, when the lead is now already booked, shows the covered card', async () => {
    let availabilityPosts = 0;
    const fetchMock = vi.fn((url, opts = {}) => {
      const u = String(url);
      if (u.includes('/public/ui-flags')) return Promise.resolve(jsonResponse({ portalGlass: false }));
      if (u.includes('/find-slots')) return Promise.resolve(jsonResponse({ availability: okPayload().availability, summary: 'Open Sunday afternoon.' }));
      if (u.includes('/availability') && opts.method === 'POST') {
        availabilityPosts += 1;
        return Promise.resolve(jsonResponse(availabilityPosts === 1
          ? { availability: okPayload().availability, needs_address: false }
          : { state: 'already_booked', lead: { first_name: 'Pat', phone_masked: '***0101', has_address: true, address_display: null }, visit: { date: '2099-01-05', window: { start: '09:00', end: '09:30' } }, rescheduleUrl: null }));
      }
      return Promise.resolve(jsonResponse(okPayload({
        needs_address: true,
        availability: null,
        lead: { first_name: 'Pat', phone_masked: '***0101', has_address: false, address_display: null },
      })));
    });
    vi.stubGlobal('fetch', fetchMock);
    renderPage();
    fireEvent.change(await screen.findByLabelText('Address for the visit'), { target: { value: '123 Palm Ave, Bradenton, FL 34209' } });
    fireEvent.click(screen.getByRole('button', { name: /Show open times/i }));
    await screen.findByRole('button', { name: /Choose 1:00 PM on Sunday, July 12/i });
    fireEvent.change(screen.getByLabelText('Search for a service date or time'), { target: { value: 'this weekend' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Show all open times' }));
    expect(await screen.findByText(/already on the calendar/i)).toBeInTheDocument();
  });
});

describe('InspectionPage: a terminal state from the slot search replaces the picker', () => {
  it('converted from find-slots shows the covered card', async () => {
    stubFetch({
      findSlots: jsonResponse({
        state: 'converted',
        lead: { first_name: 'Pat', phone_masked: '***0101', has_address: true, address_display: '123 Palm Ave, Bradenton 34209' },
        visit: null,
        rescheduleUrl: null,
      }),
    });
    renderPage();
    fireEvent.change(await screen.findByLabelText('Search for a service date or time'), { target: { value: 'this weekend' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    expect((await screen.findAllByText(/already a Waves customer/i)).length).toBeGreaterThan(0);
  });
});

// Codex #4737 r23 P2: a new address that resolves in area clears an earlier
// service-area outage flag.
describe('InspectionPage: a resolved new address clears a stale outage message', () => {
  it('an empty calendar after re-resolving never claims the service-area check failed', async () => {
    stubFetch({
      get: jsonResponse(okPayload({ availability: null, service_area_unavailable: true })),
      availability: jsonResponse({ availability: { ...okPayload().availability, days: [] }, needs_address: false }),
    });
    renderPage();
    expect(await screen.findByText(/couldn.t confirm your service area/i)).toBeInTheDocument();
    fireEvent.click(await screen.findByRole('button', { name: /Different address\?/i }));
    fireEvent.change(await screen.findByLabelText('Address for the visit'), { target: { value: '2 New Ave, Bradenton, FL 34209' } });
    fireEvent.click(screen.getByRole('button', { name: /Show open times/i }));
    await waitFor(() => expect(screen.queryByLabelText('Address for the visit')).not.toBeInTheDocument());
    expect(screen.queryByText(/couldn.t confirm your service area/i)).not.toBeInTheDocument();
  });
});

// Codex #4737 r15 P2: an in-flight search for the OLD address is aborted
// when "Different address?" reopens the gate — its late answer never
// replaces the new address's times.
describe('InspectionPage: a stale search never lands after an address change', () => {
  it('the old search\'s late response is dropped', async () => {
    let releaseSearch;
    const staleAvailability = { ...okPayload().availability, days: [{ date: '2026-07-13', fullDate: 'Monday, July 13', nearby: false, slots: [{ start_time: '08:00', end_time: '08:30', start_label: '8:00 AM', end_label: '8:30 AM', technician_id: 'tech-9' }] }] };
    const fetchMock = vi.fn((url, opts = {}) => {
      const u = String(url);
      if (u.includes('/public/ui-flags')) return Promise.resolve(jsonResponse({ portalGlass: false }));
      if (u.includes('/find-slots')) {
        return new Promise((resolve, reject) => {
          releaseSearch = () => resolve(jsonResponse({ availability: staleAvailability, summary: 'stale' }));
          opts.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
        });
      }
      if (u.includes('/availability') && opts.method === 'POST') return Promise.resolve(jsonResponse({ availability: okPayload().availability, needs_address: false }));
      return Promise.resolve(jsonResponse(okPayload()));
    });
    vi.stubGlobal('fetch', fetchMock);
    renderPage();
    fireEvent.change(await screen.findByLabelText('Search for a service date or time'), { target: { value: 'monday' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    await waitFor(() => expect(typeof releaseSearch).toBe('function'));
    fireEvent.click(await screen.findByRole('button', { name: /Different address\?/i }));
    fireEvent.change(await screen.findByLabelText('Address for the visit'), { target: { value: '2 New Ave, Bradenton, FL 34209' } });
    fireEvent.click(screen.getByRole('button', { name: /Show open times/i }));
    await screen.findByRole('button', { name: /Choose 1:00 PM on Sunday, July 12/i });
    releaseSearch();
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByRole('button', { name: /Choose 8:00 AM on Monday, July 13/i })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Choose 1:00 PM on Sunday, July 12/i })).toBeInTheDocument();
  });

  // Pre-push P1 on 72a9851828: Book is off while a search runs. A search the
  // change of address cancels no longer runs, so Book works for the new
  // address even before the old search answers.
  it('a search the change of address cancels never keeps Book off for the new address', async () => {
    let releaseSearch;
    const fetchMock = vi.fn((url, opts = {}) => {
      const u = String(url);
      if (u.includes('/public/ui-flags')) return Promise.resolve(jsonResponse({ portalGlass: false }));
      if (u.includes('/find-slots')) {
        return new Promise((resolve) => {
          releaseSearch = () => resolve(jsonResponse({ availability: okPayload().availability, summary: 'late' }));
        });
      }
      if (u.includes('/availability') && opts.method === 'POST') return Promise.resolve(jsonResponse({ availability: okPayload().availability, needs_address: false }));
      return Promise.resolve(jsonResponse(okPayload()));
    });
    vi.stubGlobal('fetch', fetchMock);
    renderPage();
    fireEvent.change(await screen.findByLabelText('Search for a service date or time'), { target: { value: 'monday' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    await waitFor(() => expect(typeof releaseSearch).toBe('function'));
    fireEvent.click(await screen.findByRole('button', { name: /Different address\?/i }));
    fireEvent.change(await screen.findByLabelText('Address for the visit'), { target: { value: '2 New Ave, Bradenton, FL 34209' } });
    fireEvent.click(screen.getByRole('button', { name: /Show open times/i }));
    fireEvent.click(await screen.findByRole('button', { name: /Choose 1:00 PM on Sunday, July 12/i }));
    expect(screen.getByRole('button', { name: /^Book /i })).toBeEnabled();
    await act(async () => {
      releaseSearch();
    });
  });
});

// Codex #4737 r10 pre-push P1: an address race with NO availability in the
// response refreshes through the plain GET (the customer's current
// address), never a POST of the stale held address.
describe('InspectionPage: an address race without availability refreshes at the current address', () => {
  it('address_changed + availability null → GET refresh, no POST of the stale address', async () => {
    let commitCalls = 0;
    let getCalls = 0;
    const fetchMock = vi.fn((url, opts = {}) => {
      const u = String(url);
      if (u.includes('/public/ui-flags')) return Promise.resolve(jsonResponse({ portalGlass: false }));
      if (u.includes('/availability') && opts.method === 'POST') {
        return Promise.resolve(jsonResponse({ availability: okPayload().availability, needs_address: false }));
      }
      if (opts.method === 'POST') {
        commitCalls += 1;
        return Promise.resolve(jsonResponse({
          error: 'Your address just changed — please pick a time again.',
          code: 'SLOT_TAKEN',
          address_changed: true,
          lead: { first_name: 'Pat', phone_masked: '***0101', has_address: true, address_display: '456 New Moved-To St, Sarasota 34231' },
          availability: null,
        }, 409));
      }
      getCalls += 1;
      if (getCalls === 1) {
        return Promise.resolve(jsonResponse(okPayload({
          needs_address: true,
          availability: null,
          lead: { first_name: 'Pat', phone_masked: '***0101', has_address: false, address_display: null },
        })));
      }
      return Promise.resolve(jsonResponse(okPayload({
        lead: { first_name: 'Pat', phone_masked: '***0101', has_address: true, address_display: '456 New Moved-To St, Sarasota 34231' },
      })));
    });
    vi.stubGlobal('fetch', fetchMock);
    renderPage();

    fireEvent.change(await screen.findByLabelText('Address for the visit'), { target: { value: '123 Palm Ave, Bradenton, FL 34209' } });
    fireEvent.click(screen.getByRole('button', { name: /Show open times/i }));
    fireEvent.click(await screen.findByRole('button', { name: /Choose 1:00 PM on Sunday, July 12/i }));
    fireEvent.click(screen.getByRole('button', { name: /^Book /i }));
    await waitFor(() => expect(commitCalls).toBe(1));
    await waitFor(() => expect(getCalls).toBe(2));
    const availabilityPosts = fetchMock.mock.calls.filter(([url, opts]) => String(url).includes('/availability') && opts?.method === 'POST');
    expect(availabilityPosts).toHaveLength(1); // only the gate's own resolve, never a refresh with the stale address
  });

  // Pre-push P1s on 979f0dbec9, dda1a52814 and 75054400e5: a booking moved
  // to the matched profile's address on file answers address_changed with no
  // times and no address. The page drops the typed address, so its next
  // confirm books the address on file. When the reload fails, or answers no
  // list, nothing on the page can show times for that address under the
  // typed one: the times clear, the search closes, and the page asks for a
  // reload. The hero shows no address, and "Different address?" stays (pre-push
  // P1 on a8a0462d10). A newly typed address brings its own list, and the
  // search opens.
  it.each([
    ['fails', () => jsonResponse({ error: 'unavailable' }, 503)],
    ['answers 200 with no list', () => jsonResponse(okPayload({ availability: null }))],
  ])('address_changed with no address + a reload that %s → the times clear and the search closes; a newly typed address opens it', async (_label, reloadAnswer) => {
    const commitBodies = [];
    let availabilityPosts = 0;
    let getCalls = 0;
    const fetchMock = vi.fn((url, opts = {}) => {
      const u = String(url);
      if (u.includes('/public/ui-flags')) return Promise.resolve(jsonResponse({ portalGlass: false }));
      if (u.includes('/availability') && opts.method === 'POST') {
        availabilityPosts += 1;
        const availability = availabilityPosts === 1 ? okPayload().availability : mondayAvailability('09:00', '9:00 AM');
        return Promise.resolve(jsonResponse({ availability, needs_address: false }));
      }
      if (opts.method === 'POST') {
        commitBodies.push(JSON.parse(opts.body));
        if (commitBodies.length === 1) {
          return Promise.resolve(jsonResponse({ error: 'That time is no longer open.', code: 'SLOT_TAKEN', address_changed: true, availability: null }, 409));
        }
        return Promise.resolve(jsonResponse({
          success: true,
          state: 'ok',
          visit: { date: '2026-07-13', window: { start: '09:00', end: '09:30' } },
          startLabel: '9:00 AM',
          endLabel: '9:30 AM',
          rescheduleUrl: '/reschedule/feedface',
        }));
      }
      getCalls += 1;
      if (getCalls === 1) {
        return Promise.resolve(jsonResponse(okPayload({
          needs_address: true,
          availability: null,
          lead: { first_name: 'Pat', phone_masked: '***0101', has_address: false, address_display: null },
        })));
      }
      return Promise.resolve(reloadAnswer());
    });
    vi.stubGlobal('fetch', fetchMock);
    renderPage();

    fireEvent.change(await screen.findByLabelText('Address for the visit'), { target: { value: '123 Palm Ave, Bradenton, FL 34209' } });
    fireEvent.click(screen.getByRole('button', { name: /Show open times/i }));
    fireEvent.click(await screen.findByRole('button', { name: /Choose 1:00 PM on Sunday, July 12/i }));
    fireEvent.click(screen.getByRole('button', { name: /^Book /i }));

    expect(await screen.findByText(/couldn't load the latest open times\. Please reload this page/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Choose 1:00 PM on Sunday, July 12/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Book /i })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Search for a service date or time')).not.toBeInTheDocument();
    expect(getCalls).toBe(2);
    expect(availabilityPosts).toBe(1); // the reload never posts the dropped address
    // The answer withdrew the typed address and the reload brought none: the
    // hero shows no address, and its change action stays (pre-push P1 on a8a0462d10).
    expect(screen.queryByText('123 Palm Ave, Bradenton, FL 34209')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Different address?' }));
    fireEvent.change(await screen.findByLabelText('Address for the visit'), { target: { value: '9 Gulf Dr, Sarasota, FL 34231' } });
    fireEvent.click(screen.getByRole('button', { name: /Show open times/i }));
    const newTime = await screen.findByRole('button', { name: /Choose 9:00 AM on Monday, July 13/i });
    // The reload warning was the old address's (pre-push P1 on a488a185ee).
    expect(screen.queryByText(/couldn't load the latest open times/i)).not.toBeInTheDocument();
    fireEvent.click(newTime);
    expect(screen.getByLabelText('Search for a service date or time')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /^Book /i }));
    await waitFor(() => expect(commitBodies).toHaveLength(2));
    expect(commitBodies[1]).toMatchObject({ address: '9 Gulf Dr, Sarasota, FL 34231' });
  });

  // Pre-push P1 on 8f40c19990: with no address typed, phase one can link a
  // profile at another address, and that refusal carries no times either. A
  // failed reload clears the old times, never shows them as the latest.
  it('a refusal with no times and no address typed + a failed reload → the old times are cleared', async () => {
    let commitCalls = 0;
    let getCalls = 0;
    const fetchMock = vi.fn((url, opts = {}) => {
      const u = String(url);
      if (u.includes('/public/ui-flags')) return Promise.resolve(jsonResponse({ portalGlass: false }));
      if (opts.method === 'POST') {
        commitCalls += 1;
        return Promise.resolve(jsonResponse({ error: 'That time is no longer open.', code: 'SLOT_TAKEN', availability: null }, 409));
      }
      getCalls += 1;
      return Promise.resolve(getCalls === 1 ? jsonResponse(okPayload()) : jsonResponse({ error: 'unavailable' }, 503));
    });
    vi.stubGlobal('fetch', fetchMock);
    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: /Choose 1:00 PM on Sunday, July 12/i }));
    fireEvent.click(screen.getByRole('button', { name: /^Book /i }));
    await waitFor(() => expect(commitCalls).toBe(1));

    expect(await screen.findByText(/couldn't load the latest open times\. Please reload this page/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Choose 1:00 PM on Sunday, July 12/i })).not.toBeInTheDocument();
    expect(screen.queryByText(/here are the latest open times/i)).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Search for a service date or time')).not.toBeInTheDocument();
    expect(getCalls).toBe(2);
  });

  // Pre-push P1 on 03ceaf92ec: a search started while the refusal's reload
  // runs could land after a failed reload and put times back under an address
  // the page may no longer book. The search closes before the reload starts,
  // and opens again only when the reload brings the page's list.
  it('the search is closed while the refusal\'s reload runs, and opens when that reload brings a list', async () => {
    let getCalls = 0;
    let finishReload;
    const fetchMock = vi.fn((url, opts = {}) => {
      const u = String(url);
      if (u.includes('/public/ui-flags')) return Promise.resolve(jsonResponse({ portalGlass: false }));
      if (opts.method === 'POST') return Promise.resolve(jsonResponse({ error: 'That time is no longer open.', code: 'SLOT_TAKEN', availability: null }, 409));
      getCalls += 1;
      if (getCalls === 2) return new Promise((resolve) => { finishReload = resolve; });
      return Promise.resolve(jsonResponse(okPayload()));
    });
    vi.stubGlobal('fetch', fetchMock);
    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: /Choose 1:00 PM on Sunday, July 12/i }));
    expect(screen.getByLabelText('Search for a service date or time')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /^Book /i }));
    await waitFor(() => expect(finishReload).toBeTypeOf('function'));
    expect(screen.queryByLabelText('Search for a service date or time')).not.toBeInTheDocument();

    finishReload(jsonResponse(okPayload({ availability: mondayAvailability('09:00', '9:00 AM') })));
    expect(await screen.findByRole('button', { name: /Choose 9:00 AM on Monday, July 13/i })).toBeInTheDocument();
    expect(screen.getByLabelText('Search for a service date or time')).toBeInTheDocument();
    expect(screen.getByText(/here are the latest open times/i)).toBeInTheDocument();
  });

  // Pre-push P1 on 5ea559c939: another link opened in the same page starts a
  // fresh page. Link A's typed address (the server books a supplied address
  // first) never rides along with link B's search or booking, and B's search
  // is open though A's had closed.
  it('another link opened in the same page starts fresh: no typed address from the first link, and an open search', async () => {
    let availabilityPosts = 0;
    const findSlotsBodies = [];
    const otherCommitBodies = [];
    const fetchMock = vi.fn((url, opts = {}) => {
      const u = String(url);
      if (u.includes('/public/ui-flags')) return Promise.resolve(jsonResponse({ portalGlass: false }));
      if (u.includes('/feedface')) {
        if (u.includes('/find-slots')) {
          findSlotsBodies.push(JSON.parse(opts.body));
          return Promise.resolve(jsonResponse({ availability: okPayload().availability, summary: 'Open Sunday afternoon.' }));
        }
        if (opts.method === 'POST') {
          otherCommitBodies.push(JSON.parse(opts.body));
          return Promise.resolve(jsonResponse({
            success: true,
            state: 'ok',
            visit: { date: '2026-07-12', window: { start: '13:00', end: '13:30' } },
            startLabel: '1:00 PM',
            endLabel: '1:30 PM',
            rescheduleUrl: '/reschedule/feedface',
          }));
        }
        return Promise.resolve(jsonResponse(okPayload()));
      }
      if (u.includes('/availability') && opts.method === 'POST') {
        availabilityPosts += 1;
        return Promise.resolve(availabilityPosts === 1
          ? jsonResponse({ availability: okPayload().availability, needs_address: false })
          : jsonResponse({ error: 'unavailable' }, 503));
      }
      if (opts.method === 'POST') return Promise.resolve(jsonResponse({ error: 'That time is no longer open.', code: 'SLOT_TAKEN', availability: null }, 409));
      return Promise.resolve(jsonResponse(okPayload({
        needs_address: true,
        availability: null,
        lead: { first_name: 'Pat', phone_masked: '***0101', has_address: false, address_display: null },
      })));
    });
    vi.stubGlobal('fetch', fetchMock);
    function OtherLink() {
      const navigate = useNavigate();
      return <button type="button" onClick={() => navigate('/inspection/feedface')}>Open another link</button>;
    }
    render(
      <MemoryRouter initialEntries={['/inspection/deadbeef']}>
        <OtherLink />
        <Routes>
          <Route path="/inspection/:token" element={<ScheduleFlowPage flow="inspection" />} />
        </Routes>
      </MemoryRouter>
    );

    fireEvent.change(await screen.findByLabelText('Address for the visit'), { target: { value: '123 Palm Ave, Bradenton, FL 34209' } });
    fireEvent.click(screen.getByRole('button', { name: /Show open times/i }));
    fireEvent.click(await screen.findByRole('button', { name: /Choose 1:00 PM on Sunday, July 12/i }));
    fireEvent.click(screen.getByRole('button', { name: /^Book /i }));
    expect(await screen.findByText(/couldn't load the latest open times\. Please reload this page/i)).toBeInTheDocument();
    expect(screen.queryByLabelText('Search for a service date or time')).not.toBeInTheDocument();
    expect(availabilityPosts).toBe(2);

    fireEvent.click(screen.getByRole('button', { name: 'Open another link' }));
    fireEvent.change(await screen.findByLabelText('Search for a service date or time'), { target: { value: 'this weekend' } });
    expect(screen.queryByText(/couldn't load the latest open times/i)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    await waitFor(() => expect(findSlotsBodies).toHaveLength(1));
    expect(findSlotsBodies[0]).not.toHaveProperty('address');
    fireEvent.click(await screen.findByRole('button', { name: /Choose 1:00 PM on Sunday, July 12/i }));
    fireEvent.click(screen.getByRole('button', { name: /^Book /i }));
    await waitFor(() => expect(otherCommitBodies).toHaveLength(1));
    expect(otherCommitBodies[0]).not.toHaveProperty('address');
  });

  // Pre-push P1 on a8a0462d10: another link remounts the page, and the closed
  // page keeps its last controller, aborted. Its booking's late refusal then
  // starts nothing for the old link: no reload, no search.
  it('a refusal that lands after another link opened starts no reload for the old link', async () => {
    let resolveCommit = null;
    let oldLinkGets = 0;
    const fetchMock = vi.fn((url, opts = {}) => {
      const u = String(url);
      if (u.includes('/public/ui-flags')) return Promise.resolve(jsonResponse({ portalGlass: false }));
      if (u.includes('/feedface')) return Promise.resolve(jsonResponse(okPayload()));
      if (opts.method === 'POST') return new Promise((resolve) => { resolveCommit = resolve; });
      oldLinkGets += 1;
      return Promise.resolve(jsonResponse(okPayload()));
    });
    vi.stubGlobal('fetch', fetchMock);
    function OtherLink() {
      const navigate = useNavigate();
      return <button type="button" onClick={() => navigate('/inspection/feedface')}>Open another link</button>;
    }
    render(
      <MemoryRouter initialEntries={['/inspection/deadbeef']}>
        <OtherLink />
        <Routes>
          <Route path="/inspection/:token" element={<ScheduleFlowPage flow="inspection" />} />
        </Routes>
      </MemoryRouter>
    );

    fireEvent.click(await screen.findByRole('button', { name: /Choose 1:00 PM on Sunday, July 12/i }));
    fireEvent.click(screen.getByRole('button', { name: /^Book /i }));
    await waitFor(() => expect(resolveCommit).not.toBeNull());
    fireEvent.click(screen.getByRole('button', { name: 'Open another link' }));
    expect(await screen.findByRole('button', { name: /Choose 1:00 PM on Sunday, July 12/i })).toBeInTheDocument();
    expect(oldLinkGets).toBe(1);
    await act(async () => {
      resolveCommit(jsonResponse({ error: 'That time is no longer open.', code: 'SLOT_TAKEN', availability: null }, 409));
      await new Promise((r) => { setTimeout(r, 50); });
    });
    expect(oldLinkGets).toBe(1);
    expect(screen.queryByText(/That time was just taken/i)).not.toBeInTheDocument();
  });

  // Pre-push P1 on f49f71aa78: a refusal with no times leaves the old calendar
  // on screen while its reload runs. A time picked there is not one of the
  // fresh times, so the reload's list never keeps it, even when it offers the
  // same start.
  it("a time picked from the old calendar while the refusal's reload runs is not kept", async () => {
    const twoSlots = {
      ...okPayload().availability,
      days: [{
        date: '2026-07-12',
        fullDate: 'Sunday, July 12',
        nearby: false,
        slots: [
          { start_time: '13:00', end_time: '13:30', start_label: '1:00 PM', end_label: '1:30 PM', technician_id: 'tech-1' },
          { start_time: '14:00', end_time: '14:30', start_label: '2:00 PM', end_label: '2:30 PM', technician_id: 'tech-1' },
        ],
      }],
    };
    let getCalls = 0;
    let resolveReload = null;
    const fetchMock = vi.fn((url, opts = {}) => {
      const u = String(url);
      if (u.includes('/public/ui-flags')) return Promise.resolve(jsonResponse({ portalGlass: false }));
      if (opts.method === 'POST') return Promise.resolve(jsonResponse({ error: 'That time is no longer open.', code: 'SLOT_TAKEN', availability: null }, 409));
      getCalls += 1;
      if (getCalls === 1) return Promise.resolve(jsonResponse(okPayload({ availability: twoSlots })));
      return new Promise((resolve) => { resolveReload = resolve; });
    });
    vi.stubGlobal('fetch', fetchMock);
    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: /Choose 1:00 PM on Sunday, July 12/i }));
    fireEvent.click(screen.getByRole('button', { name: /^Book /i }));
    await waitFor(() => expect(resolveReload).not.toBeNull());
    fireEvent.click(screen.getByRole('button', { name: /Choose 2:00 PM on Sunday, July 12/i }));
    expect(screen.getByRole('button', { name: /Choose 2:00 PM on Sunday, July 12/i })).toHaveAttribute('aria-pressed', 'true');
    await act(async () => {
      resolveReload(jsonResponse(okPayload({ availability: twoSlots })));
    });
    expect(await screen.findByText(/here are the latest open times/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Choose 2:00 PM on Sunday, July 12/i })).toHaveAttribute('aria-pressed', 'false');
    expect(screen.queryByRole('button', { name: /^Book /i })).toBeNull();
  });

  // Pre-push P1 on f49f71aa78: a booking that fails after a change of address
  // (a network error) is the old page's, as its refusal is: the new address's
  // page shows no error.
  it("a booking that fails after a change of address shows no error on the new address's page", async () => {
    let rejectCommit = null;
    const fetchMock = vi.fn((url, opts = {}) => {
      const u = String(url);
      if (u.includes('/public/ui-flags')) return Promise.resolve(jsonResponse({ portalGlass: false }));
      if (u.includes('/availability') && opts.method === 'POST') {
        return Promise.resolve(jsonResponse({ availability: mondayAvailability('09:00', '9:00 AM'), needs_address: false }));
      }
      if (opts.method === 'POST') return new Promise((_resolve, reject) => { rejectCommit = reject; });
      return Promise.resolve(jsonResponse(okPayload()));
    });
    vi.stubGlobal('fetch', fetchMock);
    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: /Choose 1:00 PM on Sunday, July 12/i }));
    fireEvent.click(screen.getByRole('button', { name: /^Book /i }));
    await waitFor(() => expect(rejectCommit).not.toBeNull());
    fireEvent.click(screen.getByRole('button', { name: 'Different address?' }));
    fireEvent.change(await screen.findByLabelText('Address for the visit'), { target: { value: '9 Gulf Dr, Sarasota, FL 34231' } });
    fireEvent.click(screen.getByRole('button', { name: /Show open times/i }));
    expect(await screen.findByRole('button', { name: /Choose 9:00 AM on Monday, July 13/i })).toBeInTheDocument();
    await act(async () => {
      rejectCommit(new TypeError('Failed to fetch'));
      await new Promise((r) => { setTimeout(r, 50); });
    });
    expect(screen.queryByText(/Something went wrong/i)).not.toBeInTheDocument();
  });

  // Pre-push P1 on 0bef4d7e3c: a terminal state is the link's, not an
  // address's. A booking that answers `gone` after the customer moved on to
  // another address still replaces the page.
  it('a terminal answer that lands after a change of address still replaces the page', async () => {
    let resolveCommit = null;
    const fetchMock = vi.fn((url, opts = {}) => {
      const u = String(url);
      if (u.includes('/public/ui-flags')) return Promise.resolve(jsonResponse({ portalGlass: false }));
      if (u.includes('/availability') && opts.method === 'POST') {
        return Promise.resolve(jsonResponse({ availability: mondayAvailability('09:00', '9:00 AM'), needs_address: false }));
      }
      if (opts.method === 'POST') return new Promise((resolve) => { resolveCommit = resolve; });
      return Promise.resolve(jsonResponse(okPayload()));
    });
    vi.stubGlobal('fetch', fetchMock);
    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: /Choose 1:00 PM on Sunday, July 12/i }));
    fireEvent.click(screen.getByRole('button', { name: /^Book /i }));
    await waitFor(() => expect(resolveCommit).not.toBeNull());
    fireEvent.click(screen.getByRole('button', { name: 'Different address?' }));
    fireEvent.change(await screen.findByLabelText('Address for the visit'), { target: { value: '9 Gulf Dr, Sarasota, FL 34231' } });
    fireEvent.click(screen.getByRole('button', { name: /Show open times/i }));
    expect(await screen.findByRole('button', { name: /Choose 9:00 AM on Monday, July 13/i })).toBeInTheDocument();
    await act(async () => {
      resolveCommit(jsonResponse({ state: 'gone', lead: { first_name: 'Pat', phone_masked: '***0101', has_address: true, address_display: null } }));
    });
    expect(await screen.findByText("We couldn't find that lead")).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Choose 9:00 AM on Monday, July 13/i })).not.toBeInTheDocument();
  });

  // Pre-push P1 on 0bef4d7e3c: a refusal's reload that answers no times on
  // purpose shows that answer's card, never "here are the latest open times".
  it.each([
    ['service_area_unavailable', /couldn.t confirm your service area just now/i],
    ['booking_unavailable', /don't have open times to offer online right now/i],
  ])('a refusal whose reload answers %s → that card, and no "latest open times"', async (flag, copy) => {
    let getCalls = 0;
    const fetchMock = vi.fn((url, opts = {}) => {
      const u = String(url);
      if (u.includes('/public/ui-flags')) return Promise.resolve(jsonResponse({ portalGlass: false }));
      if (opts.method === 'POST') return Promise.resolve(jsonResponse({ error: 'That time is no longer open.', code: 'SLOT_TAKEN', availability: null }, 409));
      getCalls += 1;
      return Promise.resolve(jsonResponse(getCalls === 1 ? okPayload() : okPayload({ availability: null, [flag]: true })));
    });
    vi.stubGlobal('fetch', fetchMock);
    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: /Choose 1:00 PM on Sunday, July 12/i }));
    fireEvent.click(screen.getByRole('button', { name: /^Book /i }));
    expect(await screen.findByText(copy)).toBeInTheDocument();
    await new Promise((r) => { setTimeout(r, 20); });
    expect(screen.queryByText(/latest open times/i)).not.toBeInTheDocument();
    expect(getCalls).toBe(2);
  });

  // Pre-push P1s on b91bb3768f, 6d7d98d317 and 833e0337bd: "Show all open
  // times" and a search each start a new request generation, so both are off
  // while a booking runs. Either would drop the booking's refusal, and one
  // that then failed would leave the refused time picked with no message.
  // The refusal shows its own times.
  it('"Show all open times" and the search are off while a booking runs, so the booking\'s refusal still shows', async () => {
    let resolveCommit = null;
    let getCalls = 0;
    let searches = 0;
    const fetchMock = vi.fn((url, opts = {}) => {
      const u = String(url);
      if (u.includes('/public/ui-flags')) return Promise.resolve(jsonResponse({ portalGlass: false }));
      if (u.includes('/find-slots')) {
        searches += 1;
        return Promise.resolve(jsonResponse({ availability: okPayload().availability, summary: 'Open Sunday afternoon.' }));
      }
      if (opts.method === 'POST') return new Promise((resolve) => { resolveCommit = resolve; });
      getCalls += 1;
      return Promise.resolve(jsonResponse(getCalls === 1 ? okPayload() : okPayload({ availability: mondayAvailability('09:00', '9:00 AM') })));
    });
    vi.stubGlobal('fetch', fetchMock);
    renderPage();

    await screen.findByRole('button', { name: /Choose 1:00 PM on Sunday, July 12/i });
    fireEvent.change(screen.getByLabelText('Search for a service date or time'), { target: { value: 'this weekend' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    expect(await screen.findByRole('button', { name: 'Show all open times' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: /Choose 1:00 PM on Sunday, July 12/i }));
    fireEvent.click(screen.getByRole('button', { name: /^Book /i }));
    await waitFor(() => expect(resolveCommit).not.toBeNull());
    const showAll = screen.getByRole('button', { name: 'Show all open times' });
    expect(showAll).toBeDisabled();
    fireEvent.click(showAll);
    const prompt = screen.getByRole('button', { name: 'Tomorrow morning' });
    expect(prompt).toBeDisabled();
    fireEvent.click(prompt);
    const input = screen.getByLabelText('Search for a service date or time');
    fireEvent.change(input, { target: { value: 'monday morning' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    const freshTimes = okPayload().availability;
    freshTimes.days[0].slots = [{ start_time: '15:00', end_time: '15:30', start_label: '3:00 PM', end_label: '3:30 PM', technician_id: 'tech-1' }];
    await act(async () => {
      resolveCommit(jsonResponse({ error: 'That time is no longer open.', code: 'SLOT_TAKEN', availability: freshTimes }, 409));
    });
    expect(await screen.findByText(/That time was just taken/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Choose 3:00 PM on Sunday, July 12/i })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Choose 9:00 AM on Monday, July 13/i })).not.toBeInTheDocument();
    expect(getCalls).toBe(1);
    expect(searches).toBe(1);
  });

  // Pre-push P1 on 2bb65f3c3a: the search is off while "Show all open times"
  // runs. The reset brings the address on file now and a search only times,
  // so a search must not cancel it: the reset's address always lands.
  // Pre-push P1 on b4fc39b372: a second tap on "Show all open times" would
  // cancel it too, so that button is off while its reset runs.
  it('the search and "Show all open times" are off while its reset runs, so the reset\'s address always lands', async () => {
    let searches = 0;
    let finishReset = null;
    let getCalls = 0;
    const fetchMock = vi.fn((url) => {
      const u = String(url);
      if (u.includes('/public/ui-flags')) return Promise.resolve(jsonResponse({ portalGlass: false }));
      if (u.includes('/find-slots')) {
        searches += 1;
        return Promise.resolve(jsonResponse({ availability: okPayload().availability, summary: 'Open Sunday afternoon.' }));
      }
      getCalls += 1;
      if (getCalls === 1) return Promise.resolve(jsonResponse(okPayload()));
      return new Promise((resolve) => { finishReset = resolve; });
    });
    vi.stubGlobal('fetch', fetchMock);
    renderPage();

    await screen.findByRole('button', { name: /Choose 1:00 PM on Sunday, July 12/i });
    fireEvent.change(screen.getByLabelText('Search for a service date or time'), { target: { value: 'this weekend' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Show all open times' }));
    await waitFor(() => expect(finishReset).not.toBeNull());
    const showAll = screen.getByRole('button', { name: 'Show all open times' });
    expect(showAll).toBeDisabled();
    fireEvent.click(showAll);
    expect(getCalls).toBe(2);
    const input = screen.getByLabelText('Search for a service date or time');
    fireEvent.change(input, { target: { value: 'monday morning' } });
    expect(screen.getByRole('button', { name: 'Search' })).toBeDisabled();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(searches).toBe(1);
    await act(async () => {
      finishReset(jsonResponse(okPayload({
        availability: mondayAvailability('09:00', '9:00 AM'),
        lead: { first_name: 'Pat', phone_masked: '***0101', has_address: true, address_display: '9 Gulf Dr, Sarasota 34231' },
      })));
    });
    expect(await screen.findByText('9 Gulf Dr, Sarasota 34231')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Choose 9:00 AM on Monday, July 13/i })).toBeInTheDocument();
    expect(searches).toBe(1);
    fireEvent.change(screen.getByLabelText('Search for a service date or time'), { target: { value: 'monday morning' } });
    expect(screen.getByRole('button', { name: 'Search' })).toBeEnabled();
  });

  // Pre-push P1 on 72a9851828: a booking and a list request never overlap.
  // While a search runs, Book is off, so no booking answer lands under it.
  // The search's answer turns Book on again.
  it('a search keeps Book off while it runs, and its answer turns Book on again', async () => {
    let finishSearch = null;
    let commits = 0;
    const fetchMock = vi.fn((url, opts = {}) => {
      const u = String(url);
      if (u.includes('/public/ui-flags')) return Promise.resolve(jsonResponse({ portalGlass: false }));
      if (u.includes('/find-slots')) return new Promise((resolve) => { finishSearch = resolve; });
      if (opts.method === 'POST') {
        commits += 1;
        return Promise.reject(new TypeError('Failed to fetch'));
      }
      return Promise.resolve(jsonResponse(okPayload()));
    });
    vi.stubGlobal('fetch', fetchMock);
    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: /Choose 1:00 PM on Sunday, July 12/i }));
    fireEvent.change(screen.getByLabelText('Search for a service date or time'), { target: { value: 'sunday afternoon' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    await waitFor(() => expect(finishSearch).not.toBeNull());
    expect(screen.getByRole('button', { name: /^Book /i })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: /^Book /i }));
    expect(commits).toBe(0);
    await act(async () => {
      finishSearch(jsonResponse({ availability: okPayload().availability, summary: 'Open Sunday afternoon.' }));
    });
    expect(await screen.findByText('Open Sunday afternoon.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Book /i })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: /^Book /i }));
    expect(await screen.findByText(/Something went wrong/i)).toBeInTheDocument();
    expect(commits).toBe(1);
  });

  // The same rule: a search that fails ends too, so Book turns on again.
  it('a failed search turns Book on again', async () => {
    const fetchMock = vi.fn((url) => {
      const u = String(url);
      if (u.includes('/public/ui-flags')) return Promise.resolve(jsonResponse({ portalGlass: false }));
      if (u.includes('/find-slots')) return Promise.resolve(jsonResponse({ error: 'search failed' }, 500));
      return Promise.resolve(jsonResponse(okPayload()));
    });
    vi.stubGlobal('fetch', fetchMock);
    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: /Choose 1:00 PM on Sunday, July 12/i }));
    fireEvent.change(screen.getByLabelText('Search for a service date or time'), { target: { value: 'sunday afternoon' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    expect(await screen.findByText(/couldn't search right now/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Book /i })).toBeEnabled();
  });

  // Pre-push P1 on b91bb3768f: a search still running when "Show all open
  // times" starts belongs to the old view. Its late times never land, and it
  // ends quietly, whether it answers late or its fetch rejects on the abort
  // as a browser's does (pre-push P1 on a488a185ee).
  it.each([
    ['answers late', false],
    ['rejects on the abort', true],
  ])('a search still running when "Show all open times" starts (%s) never lands its times, and ends quietly', async (_label, rejectOnAbort) => {
    let searches = 0;
    let finishSearch = null;
    let getCalls = 0;
    const fetchMock = vi.fn((url, opts = {}) => {
      const u = String(url);
      if (u.includes('/public/ui-flags')) return Promise.resolve(jsonResponse({ portalGlass: false }));
      if (u.includes('/find-slots')) {
        searches += 1;
        if (searches === 1) return Promise.resolve(jsonResponse({ availability: okPayload().availability, summary: 'Open Sunday afternoon.' }));
        return new Promise((resolve, reject) => {
          finishSearch = resolve;
          if (rejectOnAbort) opts.signal?.addEventListener('abort', () => reject(new DOMException('The operation was aborted.', 'AbortError')));
        });
      }
      getCalls += 1;
      return Promise.resolve(jsonResponse(getCalls === 1 ? okPayload() : okPayload({ availability: mondayAvailability('09:00', '9:00 AM') })));
    });
    vi.stubGlobal('fetch', fetchMock);
    renderPage();

    await screen.findByRole('button', { name: /Choose 1:00 PM on Sunday, July 12/i });
    fireEvent.change(screen.getByLabelText('Search for a service date or time'), { target: { value: 'this weekend' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    await screen.findByRole('button', { name: 'Show all open times' });
    fireEvent.change(screen.getByLabelText('Search for a service date or time'), { target: { value: 'sunday at 3' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    await waitFor(() => expect(finishSearch).not.toBeNull());
    fireEvent.click(screen.getByRole('button', { name: 'Show all open times' }));
    expect(await screen.findByRole('button', { name: /Choose 9:00 AM on Monday, July 13/i })).toBeInTheDocument();
    const lateTimes = okPayload().availability;
    lateTimes.days[0].slots = [{ start_time: '15:00', end_time: '15:30', start_label: '3:00 PM', end_label: '3:30 PM', technician_id: 'tech-1' }];
    await act(async () => {
      finishSearch(jsonResponse({ availability: lateTimes, summary: 'Open Sunday at 3.' }));
    });
    await new Promise((r) => { setTimeout(r, 20); });
    expect(screen.queryByRole('button', { name: /Choose 3:00 PM on Sunday, July 12/i })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Choose 9:00 AM on Monday, July 13/i })).toBeInTheDocument();
    expect(screen.queryByText(/couldn't search right now/i)).not.toBeInTheDocument();
  });

  // Pre-push P1 on b91bb3768f: the held address's reload can answer
  // out_of_area. The page stops on the same card the address form and the
  // commit show, with its waitlist ticket, never the generic reload warning.
  it('a refusal whose held-address reload answers out_of_area → the out-of-area card', async () => {
    let availabilityPosts = 0;
    const fetchMock = vi.fn((url, opts = {}) => {
      const u = String(url);
      if (u.includes('/public/ui-flags')) return Promise.resolve(jsonResponse({ portalGlass: false }));
      if (u.includes('/availability') && opts.method === 'POST') {
        availabilityPosts += 1;
        return Promise.resolve(availabilityPosts === 1
          ? jsonResponse({ availability: okPayload().availability, needs_address: false })
          : jsonResponse({ error: 'out_of_area', county: 'Hardee', waitlist_ticket: 'signed-ticket' }, 422));
      }
      if (opts.method === 'POST') return Promise.resolve(jsonResponse({ error: 'That time is no longer open.', code: 'SLOT_TAKEN', availability: null }, 409));
      return Promise.resolve(jsonResponse(okPayload({
        needs_address: true,
        availability: null,
        lead: { first_name: 'Pat', phone_masked: '***0101', has_address: false, address_display: null },
      })));
    });
    vi.stubGlobal('fetch', fetchMock);
    renderPage();

    fireEvent.change(await screen.findByLabelText('Address for the visit'), { target: { value: '123 Palm Ave, Bradenton, FL 34209' } });
    fireEvent.click(screen.getByRole('button', { name: /Show open times/i }));
    fireEvent.click(await screen.findByRole('button', { name: /Choose 1:00 PM on Sunday, July 12/i }));
    fireEvent.click(screen.getByRole('button', { name: /^Book /i }));
    expect(await screen.findByText(/we don.t service this area yet/i)).toBeInTheDocument();
    expect(screen.queryByText(/couldn't load the latest open times/i)).not.toBeInTheDocument();
    expect(availabilityPosts).toBe(2);
  });

  // Pre-push P1 on 72a9851828: "Show all open times" can bring another
  // address, so every Book is off while it runs, the emailed card's too. The
  // same list at the same address then keeps the pick and the emailed time.
  it('"Show all open times" keeps every Book off while it runs, the emailed card\'s too', async () => {
    let getCalls = 0;
    let finishReset = null;
    const fetchMock = vi.fn((url) => {
      const u = String(url);
      if (u.includes('/public/ui-flags')) return Promise.resolve(jsonResponse({ portalGlass: false }));
      if (u.includes('/find-slots')) return Promise.resolve(jsonResponse({ availability: okPayload().availability, summary: 'Open Sunday afternoon.' }));
      getCalls += 1;
      if (getCalls === 1) return Promise.resolve(jsonResponse(okPayload()));
      return new Promise((resolve) => { finishReset = resolve; });
    });
    vi.stubGlobal('fetch', fetchMock);
    renderPage('/inspection/deadbeef?slot=2026-07-12|13:00');

    await screen.findByText('Your time');
    fireEvent.change(screen.getByLabelText('Search for a service date or time'), { target: { value: 'sunday afternoon' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Show all open times' }));
    await waitFor(() => expect(finishReset).not.toBeNull());
    expect(within(emailCard()).getByRole('button', { name: /^Book /i })).toBeDisabled();
    const whileRunning = screen.getAllByRole('button', { name: /^Book /i });
    expect(whileRunning).toHaveLength(2);
    whileRunning.forEach((button) => expect(button).toBeDisabled());
    await act(async () => {
      finishReset(jsonResponse(okPayload()));
    });
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Show all open times' })).not.toBeInTheDocument());
    const after = screen.getAllByRole('button', { name: /^Book /i });
    expect(after).toHaveLength(2);
    after.forEach((button) => expect(button).toBeEnabled());
  });

  // Pre-push P1 on 72a9851828: a list for another address keeps no pick,
  // even at the same start, and no emailed time: both were for the address
  // shown before.
  it('"Show all open times" bringing another address drops the pick and the emailed time, even at the same start', async () => {
    let getCalls = 0;
    const fetchMock = vi.fn((url) => {
      const u = String(url);
      if (u.includes('/public/ui-flags')) return Promise.resolve(jsonResponse({ portalGlass: false }));
      if (u.includes('/find-slots')) return Promise.resolve(jsonResponse({ availability: okPayload().availability, summary: 'Open Sunday afternoon.' }));
      getCalls += 1;
      return Promise.resolve(jsonResponse(getCalls === 1 ? okPayload() : okPayload({
        lead: { first_name: 'Pat', phone_masked: '***0101', has_address: true, address_display: '9 Gulf Dr, Sarasota 34231' },
      })));
    });
    vi.stubGlobal('fetch', fetchMock);
    renderPage('/inspection/deadbeef?slot=2026-07-12|13:00');

    await screen.findByText('Your time');
    expect(screen.getAllByRole('button', { name: /^Book /i })).toHaveLength(2);
    fireEvent.change(screen.getByLabelText('Search for a service date or time'), { target: { value: 'sunday afternoon' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Show all open times' }));

    expect(await screen.findByText('9 Gulf Dr, Sarasota 34231')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Choose 1:00 PM on Sunday, July 12/i })).toBeInTheDocument();
    expect(screen.queryByText('Your time')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Book /i })).toBeNull();
    expect(getCalls).toBe(2);
  });

  // The same rule: only the request that turned Book off turns it on. A
  // search that "Show all open times" superseded ends without turning Book
  // on while the reset still runs.
  it('a search superseded by "Show all open times" never turns Book on before the reset lands', async () => {
    let searches = 0;
    let finishSearch = null;
    let finishReset = null;
    let getCalls = 0;
    const fetchMock = vi.fn((url) => {
      const u = String(url);
      if (u.includes('/public/ui-flags')) return Promise.resolve(jsonResponse({ portalGlass: false }));
      if (u.includes('/find-slots')) {
        searches += 1;
        if (searches === 1) return Promise.resolve(jsonResponse({ availability: okPayload().availability, summary: 'Open Sunday afternoon.' }));
        return new Promise((resolve) => { finishSearch = resolve; });
      }
      getCalls += 1;
      if (getCalls === 1) return Promise.resolve(jsonResponse(okPayload()));
      return new Promise((resolve) => { finishReset = resolve; });
    });
    vi.stubGlobal('fetch', fetchMock);
    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: /Choose 1:00 PM on Sunday, July 12/i }));
    fireEvent.change(screen.getByLabelText('Search for a service date or time'), { target: { value: 'this weekend' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    await screen.findByRole('button', { name: 'Show all open times' });
    fireEvent.change(screen.getByLabelText('Search for a service date or time'), { target: { value: 'sunday at 1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    await waitFor(() => expect(finishSearch).not.toBeNull());
    fireEvent.click(screen.getByRole('button', { name: 'Show all open times' }));
    await waitFor(() => expect(finishReset).not.toBeNull());
    await act(async () => {
      finishSearch(jsonResponse({ availability: okPayload().availability, summary: 'Open Sunday at 1.' }));
    });
    await new Promise((r) => { setTimeout(r, 20); });
    expect(screen.getByRole('button', { name: /^Book /i })).toBeDisabled();
    await act(async () => {
      finishReset(jsonResponse(okPayload()));
    });
    await waitFor(() => expect(screen.getByRole('button', { name: /^Book /i })).toBeEnabled());
  });

  // Pre-push P1 on 4e9d76bcb1: a reload can answer 200 with no list (its slot
  // build failed). That is no refresh: the old times are cleared, with the
  // reload message, on the GET and on the held address's POST alike.
  it('a reload that answers 200 with no list (GET) → the old times are cleared, with the reload message', async () => {
    let getCalls = 0;
    const fetchMock = vi.fn((url, opts = {}) => {
      const u = String(url);
      if (u.includes('/public/ui-flags')) return Promise.resolve(jsonResponse({ portalGlass: false }));
      if (opts.method === 'POST') return Promise.resolve(jsonResponse({ error: 'That time is no longer open.', code: 'SLOT_TAKEN', availability: null }, 409));
      getCalls += 1;
      return Promise.resolve(jsonResponse(getCalls === 1 ? okPayload() : okPayload({ availability: null })));
    });
    vi.stubGlobal('fetch', fetchMock);
    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: /Choose 1:00 PM on Sunday, July 12/i }));
    fireEvent.click(screen.getByRole('button', { name: /^Book /i }));

    expect(await screen.findByText(/couldn't load the latest open times\. Please reload this page/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Choose 1:00 PM on Sunday, July 12/i })).not.toBeInTheDocument();
    expect(getCalls).toBe(2);
  });

  // A reload that answers a terminal state, or the address form, is a
  // refresh: no list is due there, and that answer replaces the page.
  it('a refusal whose reload answers a terminal state (GET) → that card replaces the page, with no reload message', async () => {
    let getCalls = 0;
    const fetchMock = vi.fn((url, opts = {}) => {
      const u = String(url);
      if (u.includes('/public/ui-flags')) return Promise.resolve(jsonResponse({ portalGlass: false }));
      if (opts.method === 'POST') return Promise.resolve(jsonResponse({ error: 'That time is no longer open.', code: 'SLOT_TAKEN', availability: null }, 409));
      getCalls += 1;
      return Promise.resolve(jsonResponse(getCalls === 1 ? okPayload() : {
        state: 'already_booked',
        lead: { first_name: 'Pat', phone_masked: '***0101', has_address: true, address_display: null },
        visit: { date: '2026-07-15', window: { start: '09:00', end: '09:30' }, serviceType: 'Waves Assessment' },
        rescheduleUrl: '/reschedule/feedface',
      }));
    });
    vi.stubGlobal('fetch', fetchMock);
    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: /Choose 1:00 PM on Sunday, July 12/i }));
    fireEvent.click(screen.getByRole('button', { name: /^Book /i }));

    expect(await screen.findByText(/already on the calendar/i)).toBeInTheDocument();
    expect(screen.queryByText(/couldn't load the latest open times/i)).not.toBeInTheDocument();
    expect(getCalls).toBe(2);
  });

  it('a refusal whose reload answers the address form (GET) → the form shows, with no reload message', async () => {
    let getCalls = 0;
    const fetchMock = vi.fn((url, opts = {}) => {
      const u = String(url);
      if (u.includes('/public/ui-flags')) return Promise.resolve(jsonResponse({ portalGlass: false }));
      if (opts.method === 'POST') return Promise.resolve(jsonResponse({ error: 'That time is no longer open.', code: 'SLOT_TAKEN', availability: null }, 409));
      getCalls += 1;
      return Promise.resolve(jsonResponse(getCalls === 1 ? okPayload() : okPayload({
        needs_address: true,
        availability: null,
        lead: { first_name: 'Pat', phone_masked: '***0101', has_address: false, address_display: null },
      })));
    });
    vi.stubGlobal('fetch', fetchMock);
    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: /Choose 1:00 PM on Sunday, July 12/i }));
    fireEvent.click(screen.getByRole('button', { name: /^Book /i }));

    expect(await screen.findByLabelText('Address for the visit')).toBeInTheDocument();
    expect(screen.queryByText(/couldn't load the latest open times/i)).not.toBeInTheDocument();
    expect(getCalls).toBe(2);
  });

  // Pre-push P1 on 6db4e39ca7: the GET answers no list on purpose with
  // service_area_unavailable or booking_unavailable. That answer is a refresh:
  // it replaces the calendar, and the searched times leave with it.
  it.each([
    ['service_area_unavailable', /couldn.t confirm your service area just now/i],
    ['booking_unavailable', /don't have open times to offer online right now/i],
  ])('"Show all open times" answering %s → that answer replaces the searched times', async (flag, copy) => {
    let getCalls = 0;
    const fetchMock = vi.fn((url) => {
      const u = String(url);
      if (u.includes('/public/ui-flags')) return Promise.resolve(jsonResponse({ portalGlass: false }));
      if (u.includes('/find-slots')) return Promise.resolve(jsonResponse({ availability: okPayload().availability, summary: 'Open Sunday afternoon.' }));
      getCalls += 1;
      return Promise.resolve(jsonResponse(getCalls === 1 ? okPayload() : okPayload({ availability: null, [flag]: true })));
    });
    vi.stubGlobal('fetch', fetchMock);
    renderPage();

    await screen.findByRole('button', { name: /Choose 1:00 PM on Sunday, July 12/i });
    fireEvent.change(screen.getByLabelText('Search for a service date or time'), { target: { value: 'this weekend' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Show all open times' }));

    expect(await screen.findByText(copy)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Choose 1:00 PM on Sunday, July 12/i })).not.toBeInTheDocument();
    expect(getCalls).toBe(2);
  });

  // Pre-push P1 on 64c12c96f4: "Show all open times" shows the server's answer
  // even with no list (its build failed). The stored address changed since the
  // search, so the old address's times and pick leave with the old address.
  it('"Show all open times" answering a changed address with no list → that answer replaces the searched times and the pick', async () => {
    let getCalls = 0;
    const fetchMock = vi.fn((url) => {
      const u = String(url);
      if (u.includes('/public/ui-flags')) return Promise.resolve(jsonResponse({ portalGlass: false }));
      if (u.includes('/find-slots')) return Promise.resolve(jsonResponse({ availability: okPayload().availability, summary: 'Open Sunday afternoon.' }));
      getCalls += 1;
      return Promise.resolve(jsonResponse(getCalls === 1 ? okPayload() : okPayload({
        availability: null,
        lead: { first_name: 'Pat', phone_masked: '***0101', has_address: true, address_display: '9 Gulf Dr, Sarasota 34231' },
      })));
    });
    vi.stubGlobal('fetch', fetchMock);
    renderPage();

    await screen.findByRole('button', { name: /Choose 1:00 PM on Sunday, July 12/i });
    fireEvent.change(screen.getByLabelText('Search for a service date or time'), { target: { value: 'this weekend' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    const showAll = await screen.findByRole('button', { name: 'Show all open times' });
    fireEvent.click(screen.getByRole('button', { name: /Choose 1:00 PM on Sunday, July 12/i }));
    expect(screen.getByRole('button', { name: /^Book /i })).toBeInTheDocument();
    fireEvent.click(showAll);

    expect(await screen.findByText('9 Gulf Dr, Sarasota 34231')).toBeInTheDocument();
    expect(screen.getByText(/don't have open times to offer online right now/i)).toBeInTheDocument();
    expect(screen.queryByText('123 Palm Ave, Bradenton 34209')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Choose 1:00 PM on Sunday, July 12/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Book /i })).toBeNull();
    expect(getCalls).toBe(2);
  });

  it('a reload that answers 200 with no list (the held address\'s POST) → the old times are cleared, with the reload message', async () => {
    let availabilityPosts = 0;
    const fetchMock = vi.fn((url, opts = {}) => {
      const u = String(url);
      if (u.includes('/public/ui-flags')) return Promise.resolve(jsonResponse({ portalGlass: false }));
      if (u.includes('/availability') && opts.method === 'POST') {
        availabilityPosts += 1;
        return Promise.resolve(jsonResponse({ availability: availabilityPosts === 1 ? okPayload().availability : null, needs_address: false }));
      }
      if (opts.method === 'POST') return Promise.resolve(jsonResponse({ error: 'That time is no longer open.', code: 'SLOT_TAKEN', availability: null }, 409));
      return Promise.resolve(jsonResponse(okPayload({
        needs_address: true,
        availability: null,
        lead: { first_name: 'Pat', phone_masked: '***0101', has_address: false, address_display: null },
      })));
    });
    vi.stubGlobal('fetch', fetchMock);
    renderPage();

    fireEvent.change(await screen.findByLabelText('Address for the visit'), { target: { value: '123 Palm Ave, Bradenton, FL 34209' } });
    fireEvent.click(screen.getByRole('button', { name: /Show open times/i }));
    fireEvent.click(await screen.findByRole('button', { name: /Choose 1:00 PM on Sunday, July 12/i }));
    fireEvent.click(screen.getByRole('button', { name: /^Book /i }));

    expect(await screen.findByText(/couldn't load the latest open times\. Please reload this page/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Choose 1:00 PM on Sunday, July 12/i })).not.toBeInTheDocument();
    expect(availabilityPosts).toBe(2);
  });

  // Pre-push P1 on 4e9d76bcb1: the refusal's reload runs under the page's
  // request controller, so a change of address while it runs supersedes it.
  // Its late answer never replaces the new address's times.
  it('a change of address while the refusal\'s reload runs → that reload\'s late times never show', async () => {
    let availabilityPosts = 0;
    let finishReload;
    const fetchMock = vi.fn((url, opts = {}) => {
      const u = String(url);
      if (u.includes('/public/ui-flags')) return Promise.resolve(jsonResponse({ portalGlass: false }));
      if (u.includes('/availability') && opts.method === 'POST') {
        availabilityPosts += 1;
        if (availabilityPosts === 2) return new Promise((resolve) => { finishReload = resolve; });
        const availability = availabilityPosts === 1 ? okPayload().availability : mondayAvailability('09:00', '9:00 AM');
        return Promise.resolve(jsonResponse({ availability, needs_address: false }));
      }
      if (opts.method === 'POST') return Promise.resolve(jsonResponse({ error: 'That time is no longer open.', code: 'SLOT_TAKEN', availability: null }, 409));
      return Promise.resolve(jsonResponse(okPayload({
        needs_address: true,
        availability: null,
        lead: { first_name: 'Pat', phone_masked: '***0101', has_address: false, address_display: null },
      })));
    });
    vi.stubGlobal('fetch', fetchMock);
    renderPage();

    fireEvent.change(await screen.findByLabelText('Address for the visit'), { target: { value: '123 Palm Ave, Bradenton, FL 34209' } });
    fireEvent.click(screen.getByRole('button', { name: /Show open times/i }));
    fireEvent.click(await screen.findByRole('button', { name: /Choose 1:00 PM on Sunday, July 12/i }));
    fireEvent.click(screen.getByRole('button', { name: /^Book /i }));
    await waitFor(() => expect(finishReload).toBeTypeOf('function'));

    fireEvent.click(screen.getByRole('button', { name: 'Different address?' }));
    fireEvent.change(await screen.findByLabelText('Address for the visit'), { target: { value: '9 Gulf Dr, Sarasota, FL 34231' } });
    fireEvent.click(screen.getByRole('button', { name: /Show open times/i }));
    expect(await screen.findByRole('button', { name: /Choose 9:00 AM on Monday, July 13/i })).toBeInTheDocument();

    const stale = okPayload().availability;
    stale.days[0].slots = [{ start_time: '15:00', end_time: '15:30', start_label: '3:00 PM', end_label: '3:30 PM', technician_id: 'tech-1' }];
    finishReload(jsonResponse({ availability: stale, needs_address: false }));
    await new Promise((resolve) => { setTimeout(resolve, 20); });

    expect(screen.queryByRole('button', { name: /Choose 3:00 PM on Sunday, July 12/i })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Choose 9:00 AM on Monday, July 13/i })).toBeInTheDocument();
    expect(screen.queryByText(/That time was just taken/i)).not.toBeInTheDocument();
    expect(availabilityPosts).toBe(3);
  });

  // A browser rejects an aborted fetch at once: that failure belongs to the
  // old address, so it clears nothing and leaves no message on the new one.
  it('a change of address aborts the refusal\'s reload → no reload message, and the new address\'s times show', async () => {
    let availabilityPosts = 0;
    let reloadAborted = false;
    const fetchMock = vi.fn((url, opts = {}) => {
      const u = String(url);
      if (u.includes('/public/ui-flags')) return Promise.resolve(jsonResponse({ portalGlass: false }));
      if (u.includes('/availability') && opts.method === 'POST') {
        availabilityPosts += 1;
        if (availabilityPosts === 2) {
          return new Promise((resolve, reject) => {
            opts.signal.addEventListener('abort', () => {
              reloadAborted = true;
              reject(new DOMException('The operation was aborted.', 'AbortError'));
            });
          });
        }
        const availability = availabilityPosts === 1 ? okPayload().availability : mondayAvailability('09:00', '9:00 AM');
        return Promise.resolve(jsonResponse({ availability, needs_address: false }));
      }
      if (opts.method === 'POST') return Promise.resolve(jsonResponse({ error: 'That time is no longer open.', code: 'SLOT_TAKEN', availability: null }, 409));
      return Promise.resolve(jsonResponse(okPayload({
        needs_address: true,
        availability: null,
        lead: { first_name: 'Pat', phone_masked: '***0101', has_address: false, address_display: null },
      })));
    });
    vi.stubGlobal('fetch', fetchMock);
    renderPage();

    fireEvent.change(await screen.findByLabelText('Address for the visit'), { target: { value: '123 Palm Ave, Bradenton, FL 34209' } });
    fireEvent.click(screen.getByRole('button', { name: /Show open times/i }));
    fireEvent.click(await screen.findByRole('button', { name: /Choose 1:00 PM on Sunday, July 12/i }));
    fireEvent.click(screen.getByRole('button', { name: /^Book /i }));
    await waitFor(() => expect(availabilityPosts).toBe(2));

    fireEvent.click(screen.getByRole('button', { name: 'Different address?' }));
    await waitFor(() => expect(reloadAborted).toBe(true));
    fireEvent.change(await screen.findByLabelText('Address for the visit'), { target: { value: '9 Gulf Dr, Sarasota, FL 34231' } });
    fireEvent.click(screen.getByRole('button', { name: /Show open times/i }));

    expect(await screen.findByRole('button', { name: /Choose 9:00 AM on Monday, July 13/i })).toBeInTheDocument();
    expect(screen.queryByText(/That time was just taken/i)).not.toBeInTheDocument();
    expect(availabilityPosts).toBe(3);
  });

  // Pre-push P1 on 6db4e39ca7: the booking for the old address can still be
  // running when the customer changes the address. Its refusal belongs to the
  // old page: no times, no dropped address and no message land on the new one.
  it('a refusal that lands after a change of address → the new address keeps its times, and the next booking sends it', async () => {
    let availabilityPosts = 0;
    let finishCommit;
    const commitBodies = [];
    const fetchMock = vi.fn((url, opts = {}) => {
      const u = String(url);
      if (u.includes('/public/ui-flags')) return Promise.resolve(jsonResponse({ portalGlass: false }));
      if (u.includes('/availability') && opts.method === 'POST') {
        availabilityPosts += 1;
        const availability = availabilityPosts === 1 ? okPayload().availability : mondayAvailability('09:00', '9:00 AM');
        return Promise.resolve(jsonResponse({ availability, needs_address: false }));
      }
      if (opts.method === 'POST') {
        commitBodies.push(JSON.parse(opts.body));
        if (commitBodies.length === 1) return new Promise((resolve) => { finishCommit = resolve; });
        return Promise.resolve(jsonResponse({
          success: true,
          state: 'ok',
          visit: { date: '2026-07-13', window: { start: '09:00', end: '09:30' } },
          startLabel: '9:00 AM',
          endLabel: '9:30 AM',
          rescheduleUrl: '/reschedule/feedface',
        }));
      }
      return Promise.resolve(jsonResponse(okPayload({
        needs_address: true,
        availability: null,
        lead: { first_name: 'Pat', phone_masked: '***0101', has_address: false, address_display: null },
      })));
    });
    vi.stubGlobal('fetch', fetchMock);
    renderPage();

    fireEvent.change(await screen.findByLabelText('Address for the visit'), { target: { value: '123 Palm Ave, Bradenton, FL 34209' } });
    fireEvent.click(screen.getByRole('button', { name: /Show open times/i }));
    fireEvent.click(await screen.findByRole('button', { name: /Choose 1:00 PM on Sunday, July 12/i }));
    fireEvent.click(screen.getByRole('button', { name: /^Book /i }));
    await waitFor(() => expect(finishCommit).toBeTypeOf('function'));

    fireEvent.click(screen.getByRole('button', { name: 'Different address?' }));
    fireEvent.change(await screen.findByLabelText('Address for the visit'), { target: { value: '9 Gulf Dr, Sarasota, FL 34231' } });
    fireEvent.click(screen.getByRole('button', { name: /Show open times/i }));
    fireEvent.click(await screen.findByRole('button', { name: /Choose 9:00 AM on Monday, July 13/i }));

    const stale = okPayload().availability;
    stale.days[0].slots = [{ start_time: '15:00', end_time: '15:30', start_label: '3:00 PM', end_label: '3:30 PM', technician_id: 'tech-1' }];
    finishCommit(jsonResponse({
      error: 'That time is no longer open.',
      code: 'SLOT_TAKEN',
      availability: stale,
      address_changed: true,
      lead: { first_name: 'Pat', phone_masked: '***0101', has_address: true, address_display: '123 Palm Ave, Bradenton 34209' },
    }, 409));
    await new Promise((resolve) => { setTimeout(resolve, 20); });

    expect(screen.queryByRole('button', { name: /Choose 3:00 PM on Sunday, July 12/i })).not.toBeInTheDocument();
    expect(screen.queryByText(/That time was just taken/i)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /^Book /i }));
    await waitFor(() => expect(commitBodies).toHaveLength(2));
    expect(commitBodies[1]).toMatchObject({ address: '9 Gulf Dr, Sarasota, FL 34231' });
  });
});

// Codex pre-push P1, round 8, 2026-09-24 — an addressless lead's held
// resolvedAddress must survive EVERY availability refresh path, not just
// the address gate's own initial resolve. Before this fix, "Show all open
// times" and the SLOT_TAKEN-without-availability fallback both called a
// bare GET with no address, which re-answered needs_address:true and
// yanked the picker back to a blank address form mid-session.
describe('InspectionPage availability refresh keeps a held address (P1, round 8)', () => {
  it('"Show all open times" after an AI search POSTs the held address — keeps the picker, never re-shows needs_address', async () => {
    const fetchMock = stubFetch({
      get: jsonResponse(okPayload({
        needs_address: true,
        availability: null,
        lead: { first_name: 'Pat', phone_masked: '***0101', has_address: false, address_display: null },
      })),
      availability: jsonResponse({ availability: okPayload().availability, needs_address: false }),
      findSlots: jsonResponse({ availability: okPayload().availability, summary: 'Open Sunday afternoon.' }),
    });
    renderPage();

    fireEvent.change(await screen.findByLabelText('Address for the visit'), { target: { value: '123 Palm Ave, Bradenton, FL 34209' } });
    fireEvent.click(screen.getByRole('button', { name: /Show open times/i }));
    await screen.findByRole('button', { name: /Choose 1:00 PM on Sunday, July 12/i });

    fireEvent.change(screen.getByLabelText('Search for a service date or time'), { target: { value: 'this weekend' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/find-slots'))).toBe(true));

    fetchMock.mockClear();
    fireEvent.click(await screen.findByRole('button', { name: 'Show all open times' }));

    await waitFor(() => {
      const call = fetchMock.mock.calls.find(([url, opts]) => String(url).includes('/availability') && opts?.method === 'POST');
      expect(call).toBeTruthy();
      expect(JSON.parse(call[1].body)).toEqual({ address: '123 Palm Ave, Bradenton, FL 34209' });
    });
    // Never a bare GET on the reset — that would have dropped the address
    // and re-answered needs_address:true.
    expect(fetchMock.mock.calls.some(([url, opts]) => String(url).endsWith('/inspection/deadbeef') && !opts?.method)).toBe(false);

    // The picker survives — never re-shows the address form.
    expect(screen.queryByText(/where should we come by/i)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Choose 1:00 PM on Sunday, July 12/i })).toBeInTheDocument();
  });

  it('a SLOT_TAKEN response with no fresh availability falls back to the SAME address-aware refresh, never a bare GET', async () => {
    const fetchMock = stubFetch({
      get: jsonResponse(okPayload({
        needs_address: true,
        availability: null,
        lead: { first_name: 'Pat', phone_masked: '***0101', has_address: false, address_display: null },
      })),
      availability: jsonResponse({ availability: okPayload().availability, needs_address: false }),
      // No `availability` field — the server's own refresh attempt came
      // back empty, forcing the client-side fallback.
      post: jsonResponse({ error: 'That time is no longer open.', code: 'SLOT_TAKEN' }, 409),
    });
    renderPage();

    fireEvent.change(await screen.findByLabelText('Address for the visit'), { target: { value: '123 Palm Ave, Bradenton, FL 34209' } });
    fireEvent.click(screen.getByRole('button', { name: /Show open times/i }));
    fireEvent.click(await screen.findByRole('button', { name: /Choose 1:00 PM on Sunday, July 12/i }));

    fetchMock.mockClear();
    fireEvent.click(screen.getByRole('button', { name: /^Book /i }));

    expect(await screen.findByText(/just taken/i)).toBeInTheDocument();

    await waitFor(() => {
      const call = fetchMock.mock.calls.find(([url, opts]) => String(url).includes('/availability') && opts?.method === 'POST');
      expect(call).toBeTruthy();
      expect(JSON.parse(call[1].body)).toEqual({ address: '123 Palm Ave, Bradenton, FL 34209' });
    });
    expect(fetchMock.mock.calls.some(([url, opts]) => String(url).endsWith('/inspection/deadbeef') && !opts?.method)).toBe(false);

    // Still on the picker (slot cleared, but no address form).
    expect(screen.queryByText(/where should we come by/i)).not.toBeInTheDocument();
  });
});

// The emailed pick renders in EmailPickCard, right under the greeting, with
// its own Book button — the inline one sits pages down below the search and
// the day grid (a lead on 2026-09-30 never scrolled to it).
function emailCard() {
  return document.querySelector('[data-inspection-email-pick]');
}

function commitCall(fetchMock) {
  return fetchMock.mock.calls.find(([url, opts]) => opts?.method === 'POST'
    && !String(url).includes('find-slots') && !String(url).includes('availability') && !String(url).includes('waitlist'));
}

const TWO_DAYS = {
  ...okPayload().availability,
  days: [
    { date: '2026-07-12', fullDate: 'Sunday, July 12', nearby: false, slots: [
      { start_time: '13:00', end_time: '13:30', start_label: '1:00 PM', end_label: '1:30 PM', technician_id: 'tech-1' },
    ] },
    { date: '2026-07-13', fullDate: 'Monday, July 13', nearby: false, slots: [
      { start_time: '10:00', end_time: '10:30', start_label: '10:00 AM', end_label: '10:30 AM', technician_id: 'tech-1' },
    ] },
  ],
};

describe('InspectionPage ?slot= preselect', () => {
  it('preselects the requested slot without a click and shows it at the top with its own Book button', async () => {
    stubFetch({ get: jsonResponse(okPayload()) });
    renderPage('/inspection/deadbeef?slot=2026-07-12|13:00');
    expect(await screen.findByText('Your time')).toBeInTheDocument();
    const card = within(emailCard());
    expect(card.getByText('Sunday, July 12')).toBeInTheDocument();
    expect(card.getByRole('button', { name: /^Book Sun 1:00 PM.3:00 PM$/ })).toBeInTheDocument();
    // The inline pick below agrees.
    expect(screen.getByRole('button', { name: /Choose 1:00 PM on Sunday, July 12/i })).toHaveAttribute('aria-pressed', 'true');
  });

  it('a requested slot that already filled falls back to the nearest open one, with a notice', async () => {
    stubFetch({ get: jsonResponse(okPayload()) }); // only 13:00 exists
    renderPage('/inspection/deadbeef?slot=2026-07-12|09:00');
    await screen.findByText('Your time');
    expect(within(emailCard()).getByRole('button', { name: /^Book /i })).toBeInTheDocument();
    // Once, in the top card — not repeated under the inline pick.
    expect(screen.getAllByText(/moved you to the next open time/i)).toHaveLength(1);
  });

  // Codex #4737 r17 P2: the next opening AFTER the requested time, never an
  // earlier one; nothing later → the earliest, with honest wording.
  it('picks the first opening after the requested time, not an earlier one', async () => {
    const availability = {
      ...okPayload().availability,
      days: [
        { date: '2026-07-12', fullDate: 'Sunday, July 12', nearby: false, slots: [
          { start_time: '09:00', end_time: '09:30', start_label: '9:00 AM', end_label: '9:30 AM', technician_id: 'tech-1' },
          { start_time: '15:00', end_time: '15:30', start_label: '3:00 PM', end_label: '3:30 PM', technician_id: 'tech-1' },
        ] },
      ],
    };
    stubFetch({ get: jsonResponse(okPayload({ availability })) });
    renderPage('/inspection/deadbeef?slot=2026-07-12|13:00');
    await screen.findByText('Your time');
    expect(within(emailCard()).getByRole('button', { name: /^Book .*3:00/i })).toBeInTheDocument();
    expect(screen.getByText(/moved you to the next open time/i)).toBeInTheDocument();
  });

  it('with nothing after the requested time, falls back to the earliest with wording that says so', async () => {
    stubFetch({ get: jsonResponse(okPayload()) }); // only 13:00 on 07-12
    renderPage('/inspection/deadbeef?slot=2026-07-12|17:00');
    await screen.findByText('Your time');
    expect(within(emailCard()).getByRole('button', { name: /^Book /i })).toBeInTheDocument();
    expect(screen.getByText(/nothing later/i)).toBeInTheDocument();
  });

  it('no ?slot=: no top card', async () => {
    stubFetch();
    renderPage();
    await screen.findByRole('button', { name: /Choose 1:00 PM on Sunday, July 12/i });
    expect(emailCard()).toBeNull();
  });
});

describe('InspectionPage emailed-time card', () => {
  const booked = () => jsonResponse({
    success: true,
    state: 'ok',
    visit: { date: '2026-07-12', window: { start: '13:00', end: '13:30' } },
    startLabel: '1:00 PM',
    endLabel: '1:30 PM',
    rescheduleUrl: '/reschedule/feedface',
  });

  it('its Book button commits the emailed time in one tap', async () => {
    const fetchMock = stubFetch({ post: booked() });
    renderPage('/inspection/deadbeef?slot=2026-07-12|13:00');
    await screen.findByText('Your time');
    fireEvent.click(within(emailCard()).getByRole('button', { name: /^Book /i }));
    await waitFor(() => expect(screen.getByText(/you.re on the calendar/i)).toBeInTheDocument());
    expect(JSON.parse(commitCall(fetchMock)[1].body)).toMatchObject({ date: '2026-07-12', time: '13:00' });
  });

  it('still books the emailed time after the customer browsed another day', async () => {
    const fetchMock = stubFetch({ get: jsonResponse(okPayload({ availability: TWO_DAYS })), post: booked() });
    renderPage('/inspection/deadbeef?slot=2026-07-12|13:00');
    await screen.findByText('Your time');
    fireEvent.click(screen.getByRole('option', { name: /Monday, July 13/i }));
    await screen.findByRole('button', { name: /Choose 10:00 AM on Monday, July 13/i });
    fireEvent.click(within(emailCard()).getByRole('button', { name: /^Book Sun/i }));
    await waitFor(() => expect(commitCall(fetchMock)).toBeTruthy());
    expect(JSON.parse(commitCall(fetchMock)[1].body)).toMatchObject({ date: '2026-07-12', time: '13:00' });
  });

  it('picking a different time removes the card; Book then books the new time', async () => {
    const fetchMock = stubFetch({ get: jsonResponse(okPayload({ availability: TWO_DAYS })), post: booked() });
    renderPage('/inspection/deadbeef?slot=2026-07-12|13:00');
    await screen.findByText('Your time');
    fireEvent.click(screen.getByRole('option', { name: /Monday, July 13/i }));
    fireEvent.click(await screen.findByRole('button', { name: /Choose 10:00 AM on Monday, July 13/i }));
    expect(emailCard()).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /^Book Mon/i }));
    await waitFor(() => expect(commitCall(fetchMock)).toBeTruthy());
    expect(JSON.parse(commitCall(fetchMock)[1].body)).toMatchObject({ date: '2026-07-13', time: '10:00' });
  });

  it('a commit error from the card shows in the card, not only at the bottom of the page', async () => {
    stubFetch({ post: jsonResponse({ success: false, code: 'SLOT_TAKEN', availability: { ...okPayload().availability, days: [] } }, 409) });
    renderPage('/inspection/deadbeef?slot=2026-07-12|13:00');
    await screen.findByText('Your time');
    fireEvent.click(within(emailCard()).getByRole('button', { name: /^Book /i }));
    await waitFor(() => expect(within(emailCard()).getByRole('alert')).toHaveTextContent(/just taken/i));
    expect(within(emailCard()).queryByRole('button', { name: /^Book /i })).toBeNull();
    expect(within(emailCard()).getByRole('button', { name: /Pick another time/i })).toBeInTheDocument();
  });
});

describe('InspectionPage emailed-time card: Codex #5450 r1', () => {
  it('SLOT_TAKEN with no availability and a failed refresh still drops the card\'s Book button', async () => {
    let gets = 0;
    const fetchMock = vi.fn((url, opts = {}) => {
      const u = String(url);
      if (u.includes('/public/ui-flags')) return Promise.resolve(jsonResponse({ portalGlass: false }));
      if (opts.method === 'POST') return Promise.resolve(jsonResponse({ success: false, code: 'SLOT_TAKEN', availability: null }, 409));
      gets += 1;
      return Promise.resolve(gets === 1 ? jsonResponse(okPayload()) : jsonResponse({ error: 'down' }, 500));
    });
    vi.stubGlobal('fetch', fetchMock);
    renderPage('/inspection/deadbeef?slot=2026-07-12|13:00');
    await screen.findByText('Your time');
    fireEvent.click(within(emailCard()).getByRole('button', { name: /^Book /i }));
    await waitFor(() => expect(within(emailCard()).getByRole('alert')).toHaveTextContent(/just taken/i));
    expect(within(emailCard()).queryByRole('button', { name: /^Book /i })).toBeNull();
  });

  it('a search that drops the fallback time also drops its "we moved you" note', async () => {
    const monday = { ...TWO_DAYS, days: [TWO_DAYS.days[1]] };
    stubFetch({ get: jsonResponse(okPayload()), findSlots: jsonResponse({ availability: monday, summary: 'Open Monday morning.' }) });
    renderPage('/inspection/deadbeef?slot=2026-07-12|09:00'); // moved to 13:00
    await screen.findByText(/moved you to the next open time/i);
    fireEvent.change(screen.getByLabelText('Search for a service date or time'), { target: { value: 'monday' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    fireEvent.click(await screen.findByRole('button', { name: /Choose 10:00 AM on Monday, July 13/i }));
    expect(screen.getByRole('button', { name: /^Book Mon/i })).toBeInTheDocument();
    expect(screen.queryByText(/moved you to the next open time/i)).toBeNull();
  });
});

describe('InspectionPage: a search keeps a pick it still offers', () => {
  it('searching for the time already picked keeps it picked, with Book still showing', async () => {
    stubFetch({ findSlots: jsonResponse({ availability: okPayload().availability, summary: 'Open Sunday afternoon.' }) });
    renderPage('/inspection/deadbeef?slot=2026-07-12|13:00');
    await screen.findByText('Your time');
    fireEvent.change(screen.getByLabelText('Search for a service date or time'), { target: { value: 'sunday 1pm' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    await screen.findByText(/Open Sunday afternoon/i);
    expect(screen.getByRole('button', { name: /Choose 1:00 PM on Sunday, July 12/i })).toHaveAttribute('aria-pressed', 'true');
    expect(within(emailCard()).getByRole('button', { name: /^Book /i })).toBeInTheDocument();
  });

  it('a search whose results drop the picked time clears the pick and the card', async () => {
    const monday = { ...TWO_DAYS, days: [TWO_DAYS.days[1]] };
    stubFetch({ findSlots: jsonResponse({ availability: monday, summary: 'Open Monday morning.' }) });
    renderPage('/inspection/deadbeef?slot=2026-07-12|13:00');
    await screen.findByText('Your time');
    fireEvent.change(screen.getByLabelText('Search for a service date or time'), { target: { value: 'monday' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    await screen.findByText(/Open Monday morning/i);
    expect(screen.getByRole('button', { name: /Choose 10:00 AM on Monday, July 13/i })).toHaveAttribute('aria-pressed', 'false');
    await waitFor(() => expect(emailCard()).toBeNull()); // the pick clears just after the results show
    expect(screen.queryByRole('button', { name: /^Book /i })).toBeNull();
  });
});

describe('InspectionPage EmptyTimesCard retry preserves held address', () => {
  it('re-posts the held address after POST /availability returns 503 service_area_unavailable', async () => {
    let availabilityPosts = 0;
    let getCalls = 0;
    const fetchMock = vi.fn((url) => {
      const u = String(url);
      if (u.includes('/public/ui-flags')) return Promise.resolve(jsonResponse({ portalGlass: false }));
      if (u.includes('/find-slots')) {
        return Promise.resolve(jsonResponse({ availability: okPayload().availability, summary: 'Open Sunday afternoon.' }));
      }
      if (u.endsWith('/availability')) {
        availabilityPosts += 1;
        if (availabilityPosts === 2) {
          return Promise.resolve(jsonResponse({ error: 'service_area_unavailable' }, 503));
        }
        return Promise.resolve(jsonResponse({
          availability: okPayload().availability,
          needs_address: false,
        }));
      }
      getCalls += 1;
      return Promise.resolve(jsonResponse(okPayload({
        needs_address: true,
        availability: null,
        lead: { first_name: 'Pat', phone_masked: '***0101', has_address: false, address_display: null },
      })));
    });
    vi.stubGlobal('fetch', fetchMock);
    renderPage();

    fireEvent.change(await screen.findByLabelText('Address for the visit'), { target: { value: '123 Palm Ave, Bradenton, FL 34209' } });
    fireEvent.click(screen.getByRole('button', { name: /Show open times/i }));
    await screen.findByRole('button', { name: /Choose 1:00 PM on Sunday, July 12/i });

    fireEvent.change(screen.getByLabelText('Search for a service date or time'), { target: { value: 'this weekend' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Show all open times' }));
    expect(await screen.findByText(/couldn't confirm your service area just now/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Try again/i }));

    expect(await screen.findByRole('button', { name: /Choose 1:00 PM on Sunday, July 12/i })).toBeInTheDocument();
    expect(screen.getByLabelText('Search for a service date or time')).toBeInTheDocument();
    expect(availabilityPosts).toBe(3);
    expect(getCalls).toBe(1);
  });

  it('re-posts the held address after POST /availability returns 200 with null availability', async () => {
    let availabilityPosts = 0;
    let getCalls = 0;
    const fetchMock = vi.fn((url) => {
      const u = String(url);
      if (u.includes('/public/ui-flags')) return Promise.resolve(jsonResponse({ portalGlass: false }));
      if (u.includes('/find-slots')) {
        return Promise.resolve(jsonResponse({ availability: okPayload().availability, summary: 'Open Sunday afternoon.' }));
      }
      if (u.endsWith('/availability')) {
        availabilityPosts += 1;
        if (availabilityPosts === 2) {
          return Promise.resolve(jsonResponse({
            availability: null,
            needs_address: false,
          }));
        }
        return Promise.resolve(jsonResponse({
          availability: okPayload().availability,
          needs_address: false,
        }));
      }
      getCalls += 1;
      return Promise.resolve(jsonResponse(okPayload({
        needs_address: true,
        availability: null,
        lead: { first_name: 'Pat', phone_masked: '***0101', has_address: false, address_display: null },
      })));
    });
    vi.stubGlobal('fetch', fetchMock);
    renderPage();

    fireEvent.change(await screen.findByLabelText('Address for the visit'), { target: { value: '123 Palm Ave, Bradenton, FL 34209' } });
    fireEvent.click(screen.getByRole('button', { name: /Show open times/i }));
    await screen.findByRole('button', { name: /Choose 1:00 PM on Sunday, July 12/i });

    fireEvent.change(screen.getByLabelText('Search for a service date or time'), { target: { value: 'this weekend' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Show all open times' }));
    expect(await screen.findByText(/couldn't load open times just now/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Try again/i }));

    expect(await screen.findByRole('button', { name: /Choose 1:00 PM on Sunday, July 12/i })).toBeInTheDocument();
    expect(screen.getByLabelText('Search for a service date or time')).toBeInTheDocument();
    expect(availabilityPosts).toBe(3);
    expect(getCalls).toBe(1);
  });
});
