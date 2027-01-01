// @vitest-environment jsdom
import fs from 'fs';
import path from 'path';
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import ScheduleFlowPage from './ScheduleFlowPage';

// PublicStateCard and BrandCard come through for real: they are leaf
// presentational components, and these suites assert on the terminal-state
// markup they produce. Everything heavier stays stubbed.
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

function reschedulablePayload(overrides = {}) {
  return {
    state: 'reschedulable',
    reason: null,
    customerFirstName: 'Pat',
    service: { type: 'Pest Control' },
    isRecurring: false,
    current: {
      date: '2026-07-10',
      windowStart: '09:00',
      windowEnd: '10:00',
    },
    availability: {
      days: [
        {
          date: '2026-07-12',
          fullDate: 'Sunday, July 12',
          nearby: false,
          slots: [
            {
              start_time: '13:00',
              end_time: '14:00',
              start_label: '1:00 PM',
              end_label: '2:00 PM',
              technician_id: 'tech-1',
            },
          ],
        },
      ],
    },
    ...overrides,
  };
}

function renderPage(path = '/reschedule/deadbeef') {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/reschedule/:token" element={<ScheduleFlowPage flow="reschedule" />} />
      </Routes>
    </MemoryRouter>
  );
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

// URL-aware fetch stub: the page also fetches /public/ui-flags on mount
// (portal glass release rider), so response queues keyed by call order would
// be consumed by the wrong request.
function stubFetch({ get, post, findSlots } = {}) {
  const fetchMock = vi.fn((url, opts = {}) => {
    const u = String(url);
    if (u.includes('/public/ui-flags')) {
      return Promise.resolve(jsonResponse({ portalGlass: false }));
    }
    if (u.includes('/find-slots')) {
      return Promise.resolve(findSlots || jsonResponse({ error: 'unexpected find-slots call' }, 500));
    }
    if (opts.method === 'POST') {
      return Promise.resolve(post || jsonResponse({ error: 'unexpected POST' }, 500));
    }
    return Promise.resolve(get || jsonResponse(reschedulablePayload()));
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

describe('ReschedulePage load failures', () => {
  it('keeps a valid link distinct from a temporary outage and lets the customer retry', async () => {
    const fetchMock = stubFetch({ get: jsonResponse({ error: 'unavailable' }, 503) });

    renderPage();

    expect(await screen.findByText('We can’t load your appointment')).toBeInTheDocument();
    expect(screen.queryByText('We can’t find that appointment')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));

    await waitFor(() => {
      const loads = fetchMock.mock.calls.filter(([url]) => String(url).includes('/public/reschedule/'));
      expect(loads).toHaveLength(2);
    });
  });
});

describe('ReschedulePage failed Confirm', () => {
  const FAILED = "Something went wrong on our end, so we can't confirm that time. Please call or text us at (941) 297-5749 and we'll set it up.";
  async function pickAndConfirm() {
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: /1:00 PM/ }));
    fireEvent.click(await screen.findByRole('button', { name: /confirm/i }));
  }

  it.each([
    ['a 500', jsonResponse({ error: 'Internal server error' }, 500)],
    ['a 503', jsonResponse({ error: 'Scheduling is unavailable right now. Please try again in a moment.', code: 'LIMIT_UNAVAILABLE' }, 503)],
    ['an answer with no words', jsonResponse({}, 409)],
    ['a 502 that is not JSON', { ok: false, status: 502, json: async () => { throw new SyntaxError('<html>'); } }],
  ])('shows plain words and the phone number for %s, never the server text', async (_label, post) => {
    stubFetch({ post });
    await pickAndConfirm();
    expect(await screen.findByText(FAILED)).toBeInTheDocument();
    expect(screen.queryByText(/Internal server error|try again in a moment/)).not.toBeInTheDocument();
  });

  it('keeps the server words of a refusal', async () => {
    stubFetch({ post: jsonResponse({ error: 'This seasonal program runs February through October', code: 'OFF_SEASON' }, 409) });
    await pickAndConfirm();
    expect(await screen.findByText('This seasonal program runs February through October')).toBeInTheDocument();
  });

  it('gives the phone number when the connection drops', async () => {
    const dropped = Promise.reject(new TypeError('Failed to fetch'));
    dropped.catch(() => {});
    stubFetch({ post: dropped });
    await pickAndConfirm();
    expect(await screen.findByText(/call or text us at \(941\) 297-5749/)).toBeInTheDocument();
  });
});

describe('ReschedulePage arrival windows', () => {
  it('shows the current visit as a 2-hour arrival window, not the job block', async () => {
    stubFetch();

    renderPage();

    // window_start 09:00 with job-block window_end 10:00 → the promise is
    // 9:00–11:00 AM, never 9:00–10:00 AM.
    expect(await screen.findByText('9:00 AM–11:00 AM')).toBeInTheDocument();
    expect(screen.queryByText('9:00 AM–10:00 AM')).not.toBeInTheDocument();
  });

  it('shows the success message as start + 2 hours even though the server echoes the job-block endLabel', async () => {
    stubFetch({
      post: jsonResponse({
        success: true,
        originalDate: '2026-07-10',
        newDate: '2026-07-12',
        window: { start: '13:00', end: '14:00' },
        startLabel: '1:00 PM',
        endLabel: '2:00 PM',
      }),
    });

    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: /Choose 1:00 PM on/ }));
    fireEvent.click(screen.getByRole('button', { name: /Confirm/ }));

    await waitFor(() => {
      expect(screen.getByText('You\'re all set')).toBeInTheDocument();
    });
    expect(screen.getByText('1:00 PM–3:00 PM')).toBeInTheDocument();
    expect(screen.queryByText('1:00 PM–2:00 PM')).not.toBeInTheDocument();
  });
});

describe('ReschedulePage Waves AI search', () => {
  it('replaces the day list with search results and offers a reset back to all times', async () => {
    stubFetch({
      findSlots: jsonResponse({
        summary: 'Two openings Tuesday afternoon.',
        understood: true,
        window: { date_from: '2026-07-14', date_to: '2026-07-14' },
        time_of_day: 'afternoon',
        availability: {
          slots: [],
          nearby: true,
          days: [
            {
              date: '2026-07-14',
              fullDate: 'Tuesday, July 14',
              nearby: true,
              slots: [
                {
                  start_time: '14:00',
                  end_time: '15:00',
                  start_label: '2:00 PM',
                  end_label: '3:00 PM',
                  technician_id: 'tech-1',
                },
              ],
            },
          ],
          rangeFrom: '2026-07-11',
          rangeTo: '2026-07-24',
        },
      }),
    });

    renderPage();

    const input = await screen.findByLabelText('Search for a service date or time');
    fireEvent.change(input, { target: { value: 'tuesday afternoon' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));

    // Search results replace the full window's day list…
    expect(await screen.findByText('Tuesday, July 14')).toBeInTheDocument();
    expect(screen.queryByText('Sunday, July 12')).not.toBeInTheDocument();
    expect(screen.getByText('Two openings Tuesday afternoon.')).toBeInTheDocument();

    // …and the reset restores the full window AND clears the stale AI recap.
    fireEvent.click(screen.getByRole('button', { name: 'Show all open times' }));
    expect(await screen.findByText('Sunday, July 12')).toBeInTheDocument();
    expect(screen.queryByText('Tuesday, July 14')).not.toBeInTheDocument();
    expect(screen.queryByText('Two openings Tuesday afternoon.')).not.toBeInTheDocument();
  });

  it('tap a time, confirm inline, land on success — no bottom CTA', async () => {
    stubFetch({
      post: jsonResponse({
        success: true,
        originalDate: '2026-07-10',
        newDate: '2026-07-12',
        window: { start: '13:00', end: '14:00' },
        startLabel: '1:00 PM',
        endLabel: '2:00 PM',
      }),
    });

    renderPage();

    // Day grid renders the day as a selectable option; its times panel shows
    // the slot chip. Confirm lives in the picked row — there is no bottom CTA.
    expect(await screen.findByRole('option', { name: /Sunday, July 12/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Confirm/ })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Choose 1:00 PM on Sunday, July 12/ }));
    fireEvent.click(screen.getByRole('button', { name: /Confirm/ }));

    await waitFor(() => {
      expect(screen.getByText('You\'re all set')).toBeInTheDocument();
    });
    expect(screen.getByText('1:00 PM–3:00 PM')).toBeInTheDocument();
  });

  it('a SERIES_PROJECTION 409 steers to another time or day — never the "just taken" retry loop', async () => {
    // The commit refused the chosen WINDOW (a shifted future occurrence of
    // the plan would double-book at that time) — retrying the same slot can
    // only refuse again, so the generic "just taken" copy would loop the
    // customer; another time or day may clear it.
    stubFetch({
      post: jsonResponse({
        error: 'That time doesn\'t work with this plan\'s upcoming visits — try another time or day',
        code: 'SLOT_TAKEN',
        subcode: 'SERIES_PROJECTION',
      }, 409),
    });

    renderPage();

    expect(await screen.findByRole('option', { name: /Sunday, July 12/ })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Choose 1:00 PM on Sunday, July 12/ }));
    fireEvent.click(screen.getByRole('button', { name: /Confirm/ }));

    await waitFor(() => {
      expect(screen.getByText(/doesn't work with your plan's upcoming visits/)).toBeInTheDocument();
    });
    expect(screen.queryByText(/just taken/)).not.toBeInTheDocument();
  });

  it('best-times strip surfaces the ranked pick and pre-selects it', async () => {
    const payload = reschedulablePayload();
    payload.availability.slots = [
      {
        date: '2026-07-12',
        fullDate: 'Sunday, July 12',
        start_time: '13:00',
        end_time: '14:00',
        start_label: '1:00 PM',
        end_label: '2:00 PM',
        technician_id: 'tech-1',
      },
      // Ranked entry with NO matching row in days[].slots — must be filtered
      // out, or its pick would select a slot whose Confirm never renders.
      {
        date: '2026-07-12',
        fullDate: 'Sunday, July 12',
        start_time: '16:00',
        end_time: '17:00',
        start_label: '4:00 PM',
        end_label: '5:00 PM',
        technician_id: 'tech-1',
      },
    ];
    vi.stubGlobal('fetch', vi.fn((url, opts = {}) => {
      const u = String(url);
      if (u.includes('/public/ui-flags')) return Promise.resolve(jsonResponse({ portalGlass: false }));
      if (opts.method === 'POST') return Promise.resolve(jsonResponse({ error: 'unexpected POST' }, 500));
      return Promise.resolve(jsonResponse(payload));
    }));

    renderPage();

    expect(await screen.findByText('Best times for you')).toBeInTheDocument();
    // The panel-less 4:00 PM ranked entry is filtered out of the strip.
    expect(screen.queryByText(/4:00 PM/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Pick/ }));
    // Picking a ranked slot lands with the slot chosen and Confirm ready.
    expect(await screen.findByRole('button', { name: /Confirm/ })).toBeInTheDocument();
  });

  it('Ask card search filters the grid and the reset restores it', async () => {
    stubFetch({
      findSlots: jsonResponse({
        summary: 'Two openings Tuesday afternoon.',
        availability: {
          slots: [],
          nearby: true,
          days: [{
            date: '2026-07-14',
            fullDate: 'Tuesday, July 14',
            nearby: true,
            slots: [{ start_time: '14:00', end_time: '15:00', start_label: '2:00 PM', end_label: '3:00 PM', technician_id: 'tech-1' }],
          }],
          rangeFrom: '2026-07-11',
          rangeTo: '2026-07-24',
        },
      }),
    });

    renderPage();

    const input = await screen.findByLabelText('Search for a service date or time');
    fireEvent.change(input, { target: { value: 'tuesday afternoon' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));

    // Order on the page: what the search found, the days, then the search box.
    const found = await screen.findByText('Two openings Tuesday afternoon.');
    const grid = screen.getByRole('listbox', { name: 'Days with open times' });
    expect(found.compareDocumentPosition(grid) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(grid.compareDocumentPosition(input) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(await screen.findByRole('option', { name: /Tuesday, July 14.*opening/ })).toBeInTheDocument();
    // The filtered grid still draws the range, but non-matching days are
    // disabled "no open times" cells.
    expect(screen.getByRole('option', { name: 'Sunday, July 12, no open times' })).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: 'Show all open times' }));
    expect(await screen.findByRole('option', { name: /Sunday, July 12.*opening/ })).toBeInTheDocument();
    expect(screen.queryByText('Two openings Tuesday afternoon.')).not.toBeInTheDocument();
  });

  it('missed visit renders the "missed each other" rebook framing with slots', async () => {
    const payload = reschedulablePayload({
      missed: true,
      current: { date: '2026-07-06', windowStart: '11:00', windowEnd: '12:00' },
    });
    vi.stubGlobal('fetch', vi.fn((url, opts = {}) => {
      const u = String(url);
      if (u.includes('/public/ui-flags')) return Promise.resolve(jsonResponse({ portalGlass: false }));
      if (opts.method === 'POST') return Promise.resolve(jsonResponse({ error: 'unexpected POST' }, 500));
      return Promise.resolve(jsonResponse(payload));
    }));

    renderPage();

    expect(await screen.findByText(/we missed each other/)).toBeInTheDocument();
    expect(screen.queryByText(/is currently\s+scheduled for/)).not.toBeInTheDocument();
    // Rebooking is live — the day still offers its slot.
    expect(screen.getByRole('button', { name: /Choose 1:00 PM on Sunday, July 12/ })).toBeInTheDocument();
  });

  it.each([null, 3])('recurring move discloses future placement (%s days) before and after confirming', async (futurePlacementDays) => {
    const payload = reschedulablePayload({
      isRecurring: true,
      futurePlacementDays,
      reanchorPullForwardDays: 14,
      current: { date: '2026-08-13', windowStart: '12:00', windowEnd: '13:00' },
    });
    vi.stubGlobal('fetch', vi.fn((url, opts = {}) => {
      const u = String(url);
      if (u.includes('/public/ui-flags')) return Promise.resolve(jsonResponse({ portalGlass: false }));
      if (opts.method === 'POST') {
        return Promise.resolve(jsonResponse({
          success: true,
          originalDate: '2026-08-13',
          newDate: '2026-07-12',
          window: { start: '13:00', end: '14:00' },
          startLabel: '1:00 PM',
          endLabel: '2:00 PM',
          seriesShifted: true,
          futurePlacementDays,
          occurrencesRescheduled: 3,
        }));
      }
      return Promise.resolve(jsonResponse(payload));
    }));

    renderPage();

    // No warning before a slot is picked…
    expect(await screen.findByRole('button', { name: /Choose 1:00 PM on Sunday, July 12/ })).toBeInTheDocument();
    expect(screen.queryByText(/shifts your whole plan/)).not.toBeInTheDocument();

    // …picking a slot 32 days earlier than the visit shows the heads-up.
    fireEvent.click(screen.getByRole('button', { name: /Choose 1:00 PM on Sunday, July 12/ }));
    expect(screen.getByText(futurePlacementDays === 3
      ? /We’ll arrange later visits within 3 days/ : /shifts your whole plan/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Confirm/ }));
    await waitFor(() => {
      expect(screen.getByText('You\'re all set')).toBeInTheDocument();
    });
    expect(screen.getByText(futurePlacementDays === 3
      ? /Existing appointment commitments stay unchanged until our team reviews them with you/ : /shifted your upcoming visits to follow the new date/)).toBeInTheDocument();
    const post = fetch.mock.calls.find(([, opts]) => opts?.method === 'POST');
    expect(JSON.parse(post[1].body).disclosed_future_placement_days).toBe(futurePlacementDays);
  });

  it('a small move on a recurring visit shows no series warning', async () => {
    const payload = reschedulablePayload({
      isRecurring: true,
      reanchorPullForwardDays: 14,
      // Visit is Jul 15; the offered Jul 12 slot is only a 3-day pull-forward.
      current: { date: '2026-07-15', windowStart: '12:00', windowEnd: '13:00' },
    });
    vi.stubGlobal('fetch', vi.fn((url, opts = {}) => {
      const u = String(url);
      if (u.includes('/public/ui-flags')) return Promise.resolve(jsonResponse({ portalGlass: false }));
      if (opts.method === 'POST') return Promise.resolve(jsonResponse({ error: 'unexpected POST' }, 500));
      return Promise.resolve(jsonResponse(payload));
    }));

    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: /Choose 1:00 PM on Sunday, July 12/ }));
    expect(screen.getByRole('button', { name: /Confirm/ })).toBeInTheDocument();
    expect(screen.queryByText(/shifts your whole plan/)).not.toBeInTheDocument();
  });

  it('keeps the filtered list AND the reset link when the full-window refetch fails', async () => {
    let getCalls = 0;
    const findSlotsBody = {
      summary: 'One match.',
      availability: {
        slots: [],
        nearby: true,
        days: [{
          date: '2026-07-14',
          fullDate: 'Tuesday, July 14',
          nearby: true,
          slots: [{ start_time: '14:00', end_time: '15:00', start_label: '2:00 PM', end_label: '3:00 PM', technician_id: 'tech-1' }],
        }],
        rangeFrom: '2026-07-11',
        rangeTo: '2026-07-24',
      },
    };
    vi.stubGlobal('fetch', vi.fn((url, opts = {}) => {
      const u = String(url);
      if (u.includes('/public/ui-flags')) return Promise.resolve(jsonResponse({ portalGlass: false }));
      if (u.includes('/find-slots')) return Promise.resolve(jsonResponse(findSlotsBody));
      if (!opts.method || opts.method === 'GET') {
        getCalls += 1;
        return Promise.resolve(getCalls === 1 ? jsonResponse(reschedulablePayload()) : jsonResponse({ error: 'boom' }, 500));
      }
      return Promise.resolve(jsonResponse({ error: 'unexpected POST' }, 500));
    }));

    renderPage();

    const input = await screen.findByLabelText('Search for a service date or time');
    fireEvent.change(input, { target: { value: 'tuesday afternoon' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    expect(await screen.findByText('Tuesday, July 14')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Show all open times' }));

    // Refetch 500s: the filtered list is still on screen, so the reset link
    // must survive for another try — never a dead end.
    expect(await screen.findByRole('button', { name: 'Show all open times' })).toBeInTheDocument();
    expect(screen.getByText('Tuesday, July 14')).toBeInTheDocument();
    expect(screen.queryByText('Sunday, July 12')).not.toBeInTheDocument();
  });
});

describe('ReschedulePage weather-move banner', () => {
  const weatherMove = {
    reasonCode: 'weather_rain',
    from: { date: '2026-07-09', windowStart: '12:00' },
    to: { date: '2026-07-10', windowStart: '09:00' },
    fromChance: 80,
    toChance: 15,
  };

  it('renders the was/now story and why-the-move with zero rain percentage chips when payload carries weatherMove', async () => {
    stubFetch({ get: jsonResponse(reschedulablePayload({ weatherMove })) });

    renderPage();

    expect(await screen.findByText(/Hi Pat — rain moved your Pest Control to a new window/)).toBeInTheDocument();
    // The classification stays as the eyebrow (no chip).
    expect(screen.getByText('Moved for weather')).toBeInTheDocument();
    // Matched Was/Now rows with ZERO rain percentage chips (owner 2026-12-15).
    expect(screen.getByText('Was')).toBeInTheDocument();
    expect(screen.getByText('Now')).toBeInTheDocument();
    expect(screen.queryByText(/% rain/)).not.toBeInTheDocument();
    expect(screen.queryByText(/80%/)).not.toBeInTheDocument();
    expect(screen.queryByText(/15%/)).not.toBeInTheDocument();
    // Arrival windows quote the 2-hour promise from each start.
    expect(screen.getByText('Arrival 12:00 PM–2:00 PM')).toBeInTheDocument();
    expect(screen.getByText('Arrival 9:00 AM–11:00 AM')).toBeInTheDocument();
    // Rain gets the bonding explainer, collapsed by default.
    expect(screen.getByText('Why the move?')).toBeInTheDocument();
    expect(screen.getByText(/microencapsulated/)).toBeInTheDocument();
    // The hero reframes: new time already confirmed, page is optional.
    expect(screen.getByText('Want a different time instead?')).toBeInTheDocument();
  });

  it('renders nothing weather-related when the payload has no weatherMove', async () => {
    stubFetch();

    renderPage();

    await screen.findByText('Pick a new time');
    expect(screen.queryByText('Was')).not.toBeInTheDocument();
    expect(screen.queryByText('Moved for weather')).not.toBeInTheDocument();
    expect(screen.queryByText('Why the move?')).not.toBeInTheDocument();
  });

  it('wind and SWFL weather moves skip the rain-bonding explainer and show zero rain percentages', async () => {
    for (const [reasonCode, lead] of [
      ['weather_wind', /high winds moved your Pest Control to a new window/],
      ['weather_lightning', /thunderstorms and lightning moved your Pest Control to a new window/],
      ['weather_flood', /flood risk moved your Pest Control to a new window/],
      ['weather_tropical', /the tropical storm moved your Pest Control to a new window/],
      ['weather_hurricane', /the hurricane moved your Pest Control to a new window/],
      ['weather_heat', /extreme heat moved your Pest Control to a new window/],
    ]) {
      stubFetch({
        get: jsonResponse(reschedulablePayload({
          weatherMove: { ...weatherMove, reasonCode, fromChance: null, toChance: null },
        })),
      });

      renderPage();

      expect(await screen.findByText(lead)).toBeInTheDocument();
      expect(screen.queryByText('Why the move?')).not.toBeInTheDocument();
      expect(screen.queryByText(/% rain/)).not.toBeInTheDocument();
      cleanup();
    }
  });

  it('never claims a dry window, preserves catalog service casing, and keeps customer-facing parentheticals', async () => {
    stubFetch({
      get: jsonResponse(reschedulablePayload({
        service: { type: 'Quarterly Pest Control Service (Monthly)' },
        weatherMove: { ...weatherMove, toChance: 10 },
      })),
    });

    renderPage();

    expect(await screen.findByText(/rain moved your Quarterly Pest Control Service to a new window/)).toBeInTheDocument();
    expect(screen.queryByText(/dry window/)).not.toBeInTheDocument();
    expect(screen.queryByText(/% rain/)).not.toBeInTheDocument();
    cleanup();

    stubFetch({
      get: jsonResponse(reschedulablePayload({
        service: { type: 'WDO Inspection (Termite Letter)' },
        weatherMove: { ...weatherMove, fromChance: null, toChance: null },
      })),
    });
    renderPage();
    expect(await screen.findByText(/rain moved your WDO Inspection \(Termite Letter\) to a new window/)).toBeInTheDocument();
  });

  it('exempt services skip the liquid-bonding explainer even on rain moves (codex P2)', async () => {
    stubFetch({
      get: jsonResponse(reschedulablePayload({
        service: { type: 'Termite Bait Check' },
        weatherMove,
      })),
    });

    renderPage();

    expect(await screen.findByText('Now')).toBeInTheDocument();
    expect(screen.queryByText('Why the move?')).not.toBeInTheDocument();
  });

  it('the capsule claim fails CLOSED — only liquid pest sprays see it (codex r4/r5)', async () => {
    // Denylist gaps: lawn fertilizers, rodent exclusion, bed-bug heat work.
    for (const type of ['Lawn Care', 'Rodent Exclusion & Trapping', 'Bed Bug Treatment', 'Mosquito Service', 'Initial Pest Cleanout', 'WaveGuard Initial Setup', 'Rodent Pest Control', 'Waves Pest Control Appointment']) {
      stubFetch({
        get: jsonResponse(reschedulablePayload({ service: { type }, weatherMove })),
      });

      renderPage();

      expect(await screen.findByText('Now')).toBeInTheDocument();
      expect(screen.queryByText('Why the move?')).not.toBeInTheDocument();
      expect(screen.queryByText(/microencapsulated/)).not.toBeInTheDocument();
      cleanup();
    }
  });

  it('running_late moves get the schedule pill and heading — no weather claims, no chips, no explainer', async () => {
    stubFetch({
      get: jsonResponse(reschedulablePayload({
        weatherMove: { ...weatherMove, reasonCode: 'running_late', fromChance: null, toChance: null },
      })),
    });

    renderPage();

    // Date-neutral: the banner can be read days after the move, so no "today".
    expect(await screen.findByText(/Hi Pat — our schedule ran behind, so we moved your Pest Control to a new window/)).toBeInTheDocument();
    expect(screen.getByText('Schedule update')).toBeInTheDocument();
    expect(screen.queryByText('Moved for weather')).not.toBeInTheDocument();
    expect(screen.queryByText(/dry window|better window/)).not.toBeInTheDocument();
    // The was/now story still tells the move.
    expect(screen.getByText('Was')).toBeInTheDocument();
    expect(screen.getByText('Now')).toBeInTheDocument();
    // No weather anywhere: no dry/better claim, no chips, no explainer.
    expect(screen.queryByText(/dry window|better window/)).not.toBeInTheDocument();
    expect(screen.queryByText(/% rain/)).not.toBeInTheDocument();
    expect(screen.queryByText('Why the move?')).not.toBeInTheDocument();
    // Hero still reframes to the optional-adjustment ask.
    expect(screen.getByText('Want a different time instead?')).toBeInTheDocument();
  });

  it('each non-weather reason gets its own operational heading under the schedule pill', async () => {
    const cases = [
      ['equipment_issue', /an equipment issue came up, so we moved your Pest Control to a new window/],
      ['tech_emergency', /your technician is unavailable, so we moved your Pest Control to a new window/],
      ['customer_noshow', /we missed you, so we moved your Pest Control to a new window/],
      ['gate_locked', /we couldn't access your gate, so we moved your Pest Control to a new window/],
    ];
    for (const [reasonCode, heading] of cases) {
      stubFetch({
        get: jsonResponse(reschedulablePayload({
          weatherMove: { ...weatherMove, reasonCode, fromChance: null, toChance: null },
        })),
      });

      renderPage();

      expect(await screen.findByText(heading)).toBeInTheDocument();
      expect(screen.queryByText(/dry window|better window/)).not.toBeInTheDocument();
      expect(screen.queryByText('Why the move?')).not.toBeInTheDocument();
      cleanup();
    }
  });
});

// Lawn rounds size rule (owner 2026-10-31): the server discloses payload.roundsOneOff; a date within
// maxDays of fromDate and inside [roundStart, roundEnd] moves only this visit, a bigger one re-anchors.
describe('ReschedulePage lawn rounds size rule', () => {
  const TERMS = { maxDays: 7, fromDate: '2026-10-15', roundStart: '2026-10-01', roundEnd: '2026-11-09' };
  const day = (date, fullDate) => ({
    date, fullDate, nearby: false,
    slots: [{ start_time: '13:00', end_time: '14:00', start_label: '1:00 PM', end_label: '2:00 PM', technician_id: 'tech-1' }],
  });
  // The picker opens on one day; each test offers the one date it is about.
  const payload = (date, fullDate, over = {}) => reschedulablePayload({
    isRecurring: true, collectiveAnchor: true, roundsOneOff: TERMS, current: { date: '2026-10-15', windowStart: '09:00', windowEnd: '10:00' },
    availability: { days: [day(date, fullDate)] },
    ...over,
  });
  const ONE_OFF_DAY = ['2026-10-22', 'Thursday, October 22'];   // +7
  const BIG_DAY = ['2026-10-23', 'Friday, October 23'];         // +8
  const NEXT_ROUND_DAY = ['2026-11-10', 'Tuesday, November 10']; // round 9
  const choose = () => fireEvent.click(screen.getByRole('button', { name: /Choose 1:00 PM on/ }));
  const ONE_OFF = /Your other visits stay the same\./;
  const REANCHOR = /re-anchors your later visits around the new date/;

  it('a date within 7 days inside the round says only this visit moves', async () => {
    stubFetch({ get: jsonResponse(payload(...ONE_OFF_DAY)) });
    renderPage();
    expect(await screen.findByText(REANCHOR)).toBeInTheDocument(); // nothing picked yet: the steady note
    choose();
    expect(screen.getByText(ONE_OFF)).toBeInTheDocument();
    expect(screen.queryByText(REANCHOR)).not.toBeInTheDocument();
  });

  it.each([['8 days out', BIG_DAY], ['a short move into the next round', NEXT_ROUND_DAY]])('%s keeps the re-anchor note', async (_label, [date, fullDate]) => {
    stubFetch({ get: jsonResponse(payload(date, fullDate, date === '2026-11-10' ? { current: { date: '2026-11-07', windowStart: '09:00', windowEnd: '10:00' }, roundsOneOff: { ...TERMS, fromDate: '2026-11-07' } } : {})) });
    renderPage();
    await screen.findByText(REANCHOR);
    choose();
    expect(screen.getByText(REANCHOR)).toBeInTheDocument();
    expect(screen.queryByText(ONE_OFF)).not.toBeInTheDocument();
  });

  it('the commit POST carries the size rule the page showed, and the success line follows seriesShifted', async () => {
    const fetchMock = stubFetch({
      get: jsonResponse(payload(...ONE_OFF_DAY)),
      post: jsonResponse({
        success: true, originalDate: '2026-10-15', newDate: '2026-10-22', seriesShifted: false,
        window: { start: '13:00', end: '14:00' }, startLabel: '1:00 PM', endLabel: '2:00 PM',
      }),
    });
    renderPage();
    await screen.findByText(REANCHOR);
    choose();
    fireEvent.click(screen.getByRole('button', { name: /Confirm/ }));
    await waitFor(() => expect(screen.getByText("You're all set")).toBeInTheDocument());
    const posted = JSON.parse(fetchMock.mock.calls.find(([, opts]) => opts?.method === 'POST')[1].body);
    expect(posted.disclosed_rounds_one_off).toEqual(TERMS);
    expect(posted.disclosed_collective).toBe(true);
    expect(screen.queryByText(/We also shifted your upcoming visits/)).not.toBeInTheDocument();
  });

  it('a series move of a rounds visit shows the shifted-visits success line', async () => {
    stubFetch({
      get: jsonResponse(payload(...BIG_DAY)),
      post: jsonResponse({
        success: true, originalDate: '2026-10-15', newDate: '2026-10-23', seriesShifted: true,
        window: { start: '13:00', end: '14:00' }, startLabel: '1:00 PM', endLabel: '2:00 PM',
      }),
    });
    renderPage();
    await screen.findByText(REANCHOR);
    choose();
    fireEvent.click(screen.getByRole('button', { name: /Confirm/ }));
    await waitFor(() => expect(screen.getByText(/We also shifted your upcoming visits/)).toBeInTheDocument());
  });

  it('a visit with no rounds rule keeps today\'s copy for the same date and posts a null disclosure', async () => {
    const fetchMock = stubFetch({
      get: jsonResponse(payload(...ONE_OFF_DAY, { roundsOneOff: null })),
      post: jsonResponse({ success: true, originalDate: '2026-10-15', newDate: '2026-10-22', window: { start: '13:00', end: '14:00' }, startLabel: '1:00 PM', endLabel: '2:00 PM' }),
    });
    renderPage();
    await screen.findByText(REANCHOR);
    choose();
    expect(screen.getByText(REANCHOR)).toBeInTheDocument();
    expect(screen.queryByText(ONE_OFF)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Confirm/ }));
    await waitFor(() => expect(screen.getByText("You're all set")).toBeInTheDocument());
    const posted = JSON.parse(fetchMock.mock.calls.find(([, opts]) => opts?.method === 'POST')[1].body);
    expect(posted.disclosed_rounds_one_off).toBeNull();
  });
});

describe('ReschedulePage collective anchoring', () => {
  it('shows the schedule-follows-your-treatment note and drops the pull-forward warning when collectiveAnchor is on', async () => {
    stubFetch({
      get: jsonResponse(reschedulablePayload({
        isRecurring: true, collectiveAnchor: true, reanchorPullForwardDays: 14,
      })),
    });

    renderPage();

    expect(await screen.findByText(/your schedule always follows your last treatment/)).toBeInTheDocument();
    expect(screen.queryByText(/Your other visits stay the same/)).not.toBeInTheDocument();
    // Selecting any slot must NOT surface the legacy re-anchor warning —
    // the steady note already explains the collective behavior.
    fireEvent.click(await screen.findByRole('button', { name: /Choose 1:00 PM on/ }));
    expect(screen.queryByText(/moving this far up shifts your whole plan/)).not.toBeInTheDocument();
  });

  it('a same-date selection keeps the single-visit wording — no false shift promise (codex P1)', async () => {
    stubFetch({
      get: jsonResponse(reschedulablePayload({
        isRecurring: true, collectiveAnchor: true, reanchorPullForwardDays: 14,
        availability: {
          days: [{
            date: '2026-07-10', // SAME date as current — a time-only move
            fullDate: 'Friday, July 10',
            nearby: false,
            slots: [{ start_time: '13:00', end_time: '14:00', start_label: '1:00 PM', end_label: '2:00 PM', technician_id: 'tech-1' }],
          }],
        },
      })),
    });

    renderPage();

    expect(await screen.findByText(/your schedule always follows your last treatment/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Choose 1:00 PM on/ }));
    expect(screen.getByText(/Your other visits stay the same/)).toBeInTheDocument();
    expect(screen.queryByText(/your schedule always follows your last treatment/)).not.toBeInTheDocument();
  });

  it('names the next plan visit\'s new date under Confirm when the server sends it (GATE_RESCHEDULE_NEXT_VISIT_DATE)', async () => {
    const payload = reschedulablePayload({ isRecurring: true, collectiveAnchor: true });
    const pickedDate = payload.availability.days[0].date;
    stubFetch({
      get: jsonResponse({
        ...payload,
        nextVisit: { currentDate: '2026-10-10', byDate: { [pickedDate]: '2026-10-17' } },
      }),
    });

    renderPage();

    expect(screen.queryByTestId('next-visit-note')).not.toBeInTheDocument();
    fireEvent.click(await screen.findByRole('button', { name: /Choose 1:00 PM on/ }));
    const note = await screen.findByTestId('next-visit-note');
    expect(note).toHaveTextContent('Your next visit moves too. It is on Sat, Oct 10 now and will be due on Sat, Oct 17.');
  });

  it('says "around" when later visits are arranged within 3 days of their due dates', async () => {
    const payload = reschedulablePayload({ isRecurring: true, collectiveAnchor: true, futurePlacementDays: 3 });
    const pickedDate = payload.availability.days[0].date;
    stubFetch({
      get: jsonResponse({
        ...payload,
        nextVisit: { currentDate: '2026-10-10', byDate: { [pickedDate]: '2026-10-17' } },
      }),
    });

    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: /Choose 1:00 PM on/ }));
    expect(await screen.findByTestId('next-visit-note')).toHaveTextContent('will be due around Sat, Oct 17.');
  });

  it('shows no next-visit line when the server names no date for the pick', async () => {
    stubFetch({
      get: jsonResponse({
        ...reschedulablePayload({ isRecurring: true, collectiveAnchor: true }),
        nextVisit: { currentDate: '2026-10-10', byDate: { '2031-01-01': '2031-04-01' } },
      }),
    });

    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: /Choose 1:00 PM on/ }));
    expect(screen.queryByTestId('next-visit-note')).not.toBeInTheDocument();
  });

  it('the commit POST carries the next-visit date the note named, and null when it named none', async () => {
    const payload = reschedulablePayload({ isRecurring: true, collectiveAnchor: true });
    const pickedDate = payload.availability.days[0].date;
    const ok = () => jsonResponse({
      success: true, originalDate: '2026-07-10', newDate: pickedDate,
      window: { start: '13:00', end: '14:00' }, startLabel: '1:00 PM', endLabel: '2:00 PM',
    });
    let fetchMock = stubFetch({
      get: jsonResponse({ ...payload, nextVisit: { currentDate: '2026-10-10', byDate: { [pickedDate]: '2026-10-17' } } }),
      post: ok(),
    });
    const { unmount } = renderPage();
    fireEvent.click(await screen.findByRole('button', { name: /Choose 1:00 PM on/ }));
    fireEvent.click(screen.getByRole('button', { name: /Confirm/ }));
    await waitFor(() => expect(screen.getByText("You're all set")).toBeInTheDocument());
    let post = fetchMock.mock.calls.find(([, opts]) => opts?.method === 'POST');
    expect(JSON.parse(post[1].body).disclosed_next_visit_date).toBe('2026-10-17');
    expect(JSON.parse(post[1].body).disclosed_next_visit_current_date).toBe('2026-10-10');
    unmount();

    fetchMock = stubFetch({ get: jsonResponse(payload), post: ok() });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: /Choose 1:00 PM on/ }));
    fireEvent.click(screen.getByRole('button', { name: /Confirm/ }));
    await waitFor(() => expect(screen.getByText("You're all set")).toBeInTheDocument());
    post = fetchMock.mock.calls.find(([, opts]) => opts?.method === 'POST');
    expect(JSON.parse(post[1].body).disclosed_next_visit_date).toBeNull();
    expect(JSON.parse(post[1].body).disclosed_next_visit_current_date).toBeNull();
  });

  it('a slot-taken refresh that names no next-visit date clears the line', async () => {
    const payload = reschedulablePayload({ isRecurring: true, collectiveAnchor: true });
    const pickedDate = payload.availability.days[0].date;
    stubFetch({
      get: jsonResponse({ ...payload, nextVisit: { currentDate: '2026-10-10', byDate: { [pickedDate]: '2026-10-17' } } }),
      post: jsonResponse({
        error: 'That time is no longer open. Here are the latest available times.',
        code: 'SLOT_TAKEN',
        availability: payload.availability,
      }, 409),
    });

    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: /Choose 1:00 PM on/ }));
    expect(await screen.findByTestId('next-visit-note')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Confirm/ }));
    await waitFor(() => expect(screen.queryByTestId('next-visit-note')).not.toBeInTheDocument());
    fireEvent.click(await screen.findByRole('button', { name: /Choose 1:00 PM on/ }));
    await waitFor(() => expect(screen.getByRole('button', { name: /Confirm/ })).toBeInTheDocument());
    expect(screen.queryByTestId('next-visit-note')).not.toBeInTheDocument();
  });

  it('move limits: says later dates go through the office, and names no date (GATE_RESCHEDULE_MOVE_LIMITS)', async () => {
    stubFetch({ get: jsonResponse(reschedulablePayload({ moveLimit: { laterByOffice: true, noTimeSoon: false } })) });
    renderPage();
    const note = await screen.findByTestId('move-limit-note');
    expect(note).toHaveTextContent('Need a later date than the ones shown? Text or call us and we\'ll find a time.');
    expect(note).not.toHaveTextContent('next 7 days');
    expect(await screen.findByRole('button', { name: /Choose 1:00 PM on/ })).toBeInTheDocument();
  });

  it('move limits: says when nothing is open in the next 7 days; no note when the server sends neither', async () => {
    stubFetch({ get: jsonResponse(reschedulablePayload({ moveLimit: { laterByOffice: false, noTimeSoon: true } })) });
    const { unmount } = renderPage();
    expect(await screen.findByTestId('move-limit-note')).toHaveTextContent('Nothing is open in the next 7 days.');
    unmount();

    stubFetch({ get: jsonResponse(reschedulablePayload({ moveLimit: { laterByOffice: false, noTimeSoon: false } })) });
    renderPage();
    await screen.findByRole('button', { name: /Choose 1:00 PM on/ });
    expect(screen.queryByTestId('move-limit-note')).not.toBeInTheDocument();
  });

  it('move limits: a slot-taken refresh that carries no limit clears the line', async () => {
    const payload = reschedulablePayload({ moveLimit: { laterByOffice: true, noTimeSoon: false } });
    stubFetch({
      get: jsonResponse(payload),
      post: jsonResponse({
        error: 'That time is no longer open. Here are the latest available times.',
        code: 'SLOT_TAKEN',
        availability: payload.availability,
      }, 409),
    });
    renderPage();
    expect(await screen.findByTestId('move-limit-note')).toBeInTheDocument();
    fireEvent.click(await screen.findByRole('button', { name: /Choose 1:00 PM on/ }));
    fireEvent.click(screen.getByRole('button', { name: /Confirm/ }));
    await waitFor(() => expect(screen.queryByTestId('move-limit-note')).not.toBeInTheDocument());
  });

  it('move limits: a search that sends no noTimeSoon keeps the value the first load set', async () => {
    const payload = reschedulablePayload({ moveLimit: { laterByOffice: false, noTimeSoon: true } });
    vi.stubGlobal('fetch', vi.fn((url, opts = {}) => {
      const u = String(url);
      if (u.includes('/public/ui-flags')) return Promise.resolve(jsonResponse({ portalGlass: false }));
      if (u.includes('/find-slots')) {
        return Promise.resolve(jsonResponse({ availability: payload.availability, summary: 'next friday', moveLimit: { laterByOffice: false } }));
      }
      if (!opts.method || opts.method === 'GET') return Promise.resolve(jsonResponse(payload));
      return Promise.resolve(jsonResponse({ error: 'unexpected POST' }, 500));
    }));
    renderPage();
    expect(await screen.findByTestId('move-limit-note')).toHaveTextContent('Nothing is open in the next 7 days.');
    fireEvent.change(await screen.findByLabelText('Search for a service date or time'), { target: { value: 'next friday' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    await waitFor(() => expect(fetch.mock.calls.some(([u]) => String(u).includes('/find-slots'))).toBe(true));
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.getByTestId('move-limit-note')).toHaveTextContent('Nothing is open in the next 7 days.');
  });

  it('move limits: a search that meets MOVE_LIMIT reloads the page into the text-us card', async () => {
    let getCalls = 0;
    vi.stubGlobal('fetch', vi.fn((url, opts = {}) => {
      const u = String(url);
      if (u.includes('/public/ui-flags')) return Promise.resolve(jsonResponse({ portalGlass: false }));
      if (u.includes('/find-slots')) return Promise.resolve(jsonResponse({ error: 'Text or call us.', reason: 'move_limit', code: 'MOVE_LIMIT' }, 409));
      if (!opts.method || opts.method === 'GET') {
        getCalls += 1;
        return Promise.resolve(jsonResponse(getCalls === 1
          ? reschedulablePayload()
          : { ...reschedulablePayload(), state: 'not_reschedulable', reason: 'move_limit', availability: null }));
      }
      return Promise.resolve(jsonResponse({ error: 'unexpected POST' }, 500));
    }));
    renderPage();
    const input = await screen.findByLabelText('Search for a service date or time');
    fireEvent.change(input, { target: { value: 'next friday' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    expect(await screen.findByTestId('move-limit-card')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Choose 1:00 PM on/ })).not.toBeInTheDocument();
  });

  it('move limits: a search that meets SCOPE_CHANGED reloads the page and shows no error', async () => {
    let getCalls = 0;
    vi.stubGlobal('fetch', vi.fn((url, opts = {}) => {
      const u = String(url);
      if (u.includes('/public/ui-flags')) return Promise.resolve(jsonResponse({ portalGlass: false }));
      if (u.includes('/find-slots')) return Promise.resolve(jsonResponse({ error: 'plan just updated', code: 'SCOPE_CHANGED' }, 409));
      if (!opts.method || opts.method === 'GET') {
        getCalls += 1;
        return Promise.resolve(jsonResponse(reschedulablePayload()));
      }
      return Promise.resolve(jsonResponse({ error: 'unexpected POST' }, 500));
    }));
    renderPage();
    const input = await screen.findByLabelText('Search for a service date or time');
    fireEvent.change(input, { target: { value: 'next friday' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    await waitFor(() => expect(getCalls).toBe(2));
    expect(screen.queryByText('plan just updated')).not.toBeInTheDocument();
  });

  it('move notice: a search that meets the reason-only self_serve_notice refusal reloads the page and drops the old times', async () => {
    let getCalls = 0;
    vi.stubGlobal('fetch', vi.fn((url, opts = {}) => {
      const u = String(url);
      if (u.includes('/public/ui-flags')) return Promise.resolve(jsonResponse({ portalGlass: false }));
      if (u.includes('/find-slots')) {
        return Promise.resolve(jsonResponse({ error: 'This appointment can no longer be rescheduled online.', reason: 'self_serve_notice' }, 409));
      }
      if (!opts.method || opts.method === 'GET') {
        getCalls += 1;
        return Promise.resolve(jsonResponse(getCalls === 1
          ? reschedulablePayload()
          : { ...reschedulablePayload(), state: 'not_reschedulable', reason: 'self_serve_notice', availability: null }));
      }
      return Promise.resolve(jsonResponse({ error: 'unexpected POST' }, 500));
    }));
    renderPage();
    expect(await screen.findByRole('button', { name: /Choose 1:00 PM on/ })).toBeInTheDocument();
    fireEvent.change(await screen.findByLabelText('Search for a service date or time'), { target: { value: 'next friday' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    await waitFor(() => expect(getCalls).toBe(2));
    await waitFor(() => expect(screen.queryByRole('button', { name: /Choose 1:00 PM on/ })).not.toBeInTheDocument());
    expect(screen.queryByText('This appointment can no longer be rescheduled online.')).not.toBeInTheDocument();
  });

  it('move limits: a first visit past its online moves shows the text-us card, not an error', async () => {
    stubFetch({ get: jsonResponse({ ...reschedulablePayload(), state: 'not_reschedulable', reason: 'move_limit', availability: null }) });
    renderPage();
    expect(await screen.findByText(/let's find a time that works/)).toBeInTheDocument();
    expect(screen.getByTestId('move-limit-card')).toHaveTextContent('our team will set the next time with you');
    expect(screen.getByRole('link', { name: 'Text Waves' })).toBeInTheDocument();
    expect(screen.queryByText(/we can't move this one online/)).not.toBeInTheDocument();
  });

  it('the commit POST discloses the collective scope the page rendered under (codex P1)', async () => {
    const fetchMock = stubFetch({
      get: jsonResponse(reschedulablePayload({ isRecurring: true, collectiveAnchor: true })),
      post: jsonResponse({
        success: true, originalDate: '2026-07-10', newDate: '2026-07-12',
        window: { start: '13:00', end: '14:00' }, startLabel: '1:00 PM', endLabel: '2:00 PM',
      }),
    });

    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: /Choose 1:00 PM on/ }));
    fireEvent.click(screen.getByRole('button', { name: /Confirm/ }));

    await waitFor(() => expect(screen.getByText("You're all set")).toBeInTheDocument());
    const postCall = fetchMock.mock.calls.find(([, opts]) => opts?.method === 'POST');
    const posted = JSON.parse(postCall[1].body);
    expect(posted.disclosed_collective).toBe(true);
    expect(posted.disclosed_current_date).toBe('2026-07-10');
  });

  it('keeps the legacy conditional note when collectiveAnchor is absent', async () => {
    stubFetch({ get: jsonResponse(reschedulablePayload({ isRecurring: true })) });

    renderPage();

    expect(await screen.findByText(/Your other visits stay the same/)).toBeInTheDocument();
  });
});

// Quick Move "let the customer pick a day" (owner 2026-11-01). payload.customerPick: the visit was
// handed to the customer and has no time yet; payload.autoPlacedFromPick: nobody picked and
// Auto-Dispatch booked it. New copy names the service exactly as stored, never lower-cased.
describe('ReschedulePage customer pick (Quick Move hand-off)', () => {
  const SERVICE = 'Quarterly Pest Control Service';
  const MOVE_AGAIN = 'Use this same link if you need to move it again.';
  // Six route-fit dates. availability.slots arrives in DATE order (booking.js curateSlots sorts it);
  // the engine rank says Friday 10 AM is the best fit, not the first date.
  const DAY_DEFS = [
    ['2026-11-05', 'Thursday, November 5', '09:00', 3],
    ['2026-11-06', 'Friday, November 6', '10:00', 1],
    ['2026-11-09', 'Monday, November 9', '09:00', 2],
    ['2026-11-10', 'Tuesday, November 10', '11:00', 4],
    ['2026-11-11', 'Wednesday, November 11', '13:00', 5],
    ['2026-11-12', 'Thursday, November 12', '09:00', 6],
  ];
  const label12 = (hhmm) => {
    const [h, m] = hhmm.split(':').map(Number);
    return `${h % 12 || 12}:${String(m).padStart(2, '0')} ${h >= 12 ? 'PM' : 'AM'}`;
  };
  const plusHour = (hhmm) => `${String(Number(hhmm.slice(0, 2)) + 1).padStart(2, '0')}${hhmm.slice(2)}`;
  function pickAvailability(defs = DAY_DEFS) {
    return {
      days: defs.map(([date, fullDate, start, rank]) => ({
        date,
        fullDate,
        nearby: false,
        slots: [{
          start_time: start, end_time: plusHour(start), start_label: label12(start), end_label: label12(plusHour(start)),
          technician_id: 'tech-1', rank, nearby: false,
        }],
      })),
      slots: defs.map(([date, , start, rank]) => ({ date, start_time: start, end_time: plusHour(start), technician_id: 'tech-1', rank })),
      rangeFrom: '2026-11-02',
      rangeTo: '2026-11-15',
    };
  }
  function pickPayload(customerPick = {}, overrides = {}) {
    return reschedulablePayload({
      service: { type: SERVICE },
      isRecurring: true,
      collectiveAnchor: false,
      reanchorPullForwardDays: null,
      current: { date: '2026-11-09', windowStart: null, windowEnd: null },
      availability: pickAvailability(),
      customerPick: {
        pickBy: '2026-11-05T01:00:00.000Z',
        pickByLabel: 'Wed, Nov 4 at 8 PM',
        deadlinePassed: false,
        originalDate: '2026-11-03',
        originalWindowStart: '09:00',
        reasonCode: 'weather_rain',
        ...customerPick,
      },
      ...overrides,
    });
  }
  const chipNames = () => screen.getAllByRole('button', { name: /^Book / }).map((b) => b.getAttribute('aria-label'));

  it('A: before the deadline, a weather hand-off asks for a pick in the hero and hides the full picker', async () => {
    stubFetch({ get: jsonResponse(pickPayload()) });

    renderPage();

    expect(await screen.findByText(`Hi Pat — rain moved your ${SERVICE}. Pick a new time.`)).toBeInTheDocument();
    expect(screen.getByText('Moved for weather')).toBeInTheDocument();
    expect(screen.getByTestId('pick-intro')).toHaveTextContent(
      `Your ${SERVICE} visit was set for Tuesday, November 3. Tap a time below to book it — it’s confirmed right away.`,
    );
    const note = screen.getByTestId('pick-by-note');
    expect(note).toHaveTextContent('Pick by Wed, Nov 4 at 8 PM. If we don’t hear from you, we’ll book the best open time on our route and text you 3 days before.');
    expect(note.querySelector('svg')).not.toBeNull();
    // The normal hero, the Ask card, the best-times strip and the day grid wait behind "See all open times".
    expect(screen.queryByText('Pick a new time')).not.toBeInTheDocument();
    expect(screen.queryByText('Look for another time')).not.toBeInTheDocument();
    expect(screen.queryByText('Best times for you')).not.toBeInTheDocument();
    expect(screen.queryByText('Pick a day')).not.toBeInTheDocument();
    expect(screen.getByText(/Don't see a time that works\?/)).toBeInTheDocument();
  });

  it('A: a non-weather reason gets the schedule eyebrow and heading', async () => {
    stubFetch({ get: jsonResponse(pickPayload({ reasonCode: 'running_late' })) });

    renderPage();

    expect(await screen.findByText(`Hi Pat — our schedule ran behind, so we need to move your ${SERVICE}. Pick a new time.`)).toBeInTheDocument();
    expect(screen.getByText('Schedule update')).toBeInTheDocument();
    expect(screen.queryByText('Moved for weather')).not.toBeInTheDocument();
  });

  it('A: a gate-locked hand-off carries the portal gate-access note the text has no room for', async () => {
    stubFetch({ get: jsonResponse(pickPayload({ reasonCode: 'gate_locked' })) });

    renderPage();

    const note = await screen.findByTestId('gate-access-note');
    expect(note).toHaveTextContent('Add gate access for next time in your portal, so we can get in.');
    expect(screen.getByRole('link', { name: 'your portal' })).toHaveAttribute('href', '/?tab=property');
  });

  it('A: no gate-access note for any other reason', async () => {
    stubFetch({ get: jsonResponse(pickPayload()) });

    renderPage();

    await screen.findByTestId('pick-by-note');
    expect(screen.queryByTestId('gate-access-note')).not.toBeInTheDocument();
  });

  it('A: no reason, no original date and no first name: a neutral heading and no "was set for" clause', async () => {
    stubFetch({ get: jsonResponse(pickPayload({ reasonCode: null, originalDate: null }, { customerFirstName: null })) });

    renderPage();

    expect(await screen.findByText(`Hi there — we need to move your ${SERVICE}. Pick a new time.`)).toBeInTheDocument();
    expect(screen.getByText('Schedule update')).toBeInTheDocument();
    expect(screen.getByTestId('pick-intro')).toHaveTextContent(/^Tap a time below to book it — it’s confirmed right away\.$/);
  });

  it('B: after the deadline the hero says the times are still open, in the orange note', async () => {
    stubFetch({ get: jsonResponse(pickPayload({ deadlinePassed: true })) });

    renderPage();

    expect(await screen.findByText('Hi Pat — you can still pick a time.')).toBeInTheDocument();
    expect(screen.getByText('Moved for weather')).toBeInTheDocument();
    expect(screen.getByTestId('pick-intro')).toHaveTextContent(
      `Your ${SERVICE} visit was set for Tuesday, November 3. Nothing is booked yet, so any time below is still yours to take.`,
    );
    const note = screen.getByTestId('pick-by-note');
    expect(note).toHaveTextContent('The pick-by time passed at 8 PM. Overnight we’ll book the best open time for you and text you 3 days before.');
    expect(note).toHaveStyle({ color: '#9A3412' });
    // The times are still on offer.
    expect(screen.getByText('Times that fit our route')).toBeInTheDocument();
  });

  it('B: the passed-deadline note names the pick-by hour in ET', async () => {
    stubFetch({ get: jsonResponse(pickPayload({ deadlinePassed: true, pickBy: '2026-11-05T02:30:00.000Z' })) });

    renderPage();

    expect(await screen.findByTestId('pick-by-note')).toHaveTextContent('The pick-by time passed at 9:30 PM.');
  });

  it('C: lists up to six route-fit times in date order, each with its arrival window', async () => {
    stubFetch({ get: jsonResponse(pickPayload()) });

    renderPage();

    expect(await screen.findByText('Times that fit our route')).toBeInTheDocument();
    expect(screen.getByText('Tap one to book it.')).toBeInTheDocument();
    expect(chipNames()).toEqual([
      'Book Thursday, November 5, arrival 9:00 AM–11:00 AM',
      'Book Friday, November 6, arrival 10:00 AM–12:00 PM',
      'Book Monday, November 9, arrival 9:00 AM–11:00 AM',
      'Book Tuesday, November 10, arrival 11:00 AM–1:00 PM',
      'Book Wednesday, November 11, arrival 1:00 PM–3:00 PM',
      'Book Thursday, November 12, arrival 9:00 AM–11:00 AM',
    ]);
    const first = screen.getByRole('button', { name: 'Book Thursday, November 5, arrival 9:00 AM–11:00 AM' });
    expect(first).toHaveAttribute('data-glass', 'chip');
    expect(within(first).getByText('Thursday, November 5')).toHaveClass('wpk-best-when');
    expect(within(first).getByText('Arrival 9:00 AM–11:00 AM')).toHaveClass('wpk-best-why');
    expect(within(first).getByText('Book →')).toHaveClass('wpk-best-go');
  });

  it('C + D: one tap books a time through the normal commit, and the success card adds the move-again line', async () => {
    const fetchMock = stubFetch({
      get: jsonResponse(pickPayload()),
      post: jsonResponse({
        success: true, originalDate: '2026-11-09', newDate: '2026-11-10',
        window: { start: '11:00', end: '12:00' }, startLabel: '11:00 AM', endLabel: '12:00 PM',
      }),
    });

    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: 'Book Tuesday, November 10, arrival 11:00 AM–1:00 PM' }));

    await waitFor(() => expect(screen.getByText("You're all set")).toBeInTheDocument());
    expect(screen.getByText(/visit is now scheduled for/)).toHaveTextContent(`Your ${SERVICE} visit is now scheduled for Tuesday, November 10, arrival window 11:00 AM–1:00 PM.`);
    expect(screen.getByText(MOVE_AGAIN)).toBeInTheDocument();
    const posted = JSON.parse(fetchMock.mock.calls.find(([, opts]) => opts?.method === 'POST')[1].body);
    expect(posted).toMatchObject({
      date: '2026-11-10', start_time: '11:00', end_time: '12:00', technician_id: 'tech-1',
      disclosed_collective: false, disclosed_current_date: '2026-11-09',
    });
  });

  it('C + D: "you pick for me" books the best-ranked time (not the first date) and says we picked it', async () => {
    const fetchMock = stubFetch({
      get: jsonResponse(pickPayload()),
      post: jsonResponse({
        success: true, originalDate: '2026-11-09', newDate: '2026-11-06',
        window: { start: '10:00', end: '11:00' }, startLabel: '10:00 AM', endLabel: '11:00 AM',
      }),
    });

    renderPage();

    const wePick = await screen.findByRole('button', { name: 'Any of these work — you pick for me' });
    expect(wePick).toHaveAttribute('data-glass', 'chip');
    fireEvent.click(wePick);

    await waitFor(() => expect(screen.getByText('You’re all set')).toBeInTheDocument());
    expect(screen.getByText(/We picked/)).toHaveTextContent(
      'We picked Friday, November 6, arrival window 10:00 AM–12:00 PM. It’s the best fit on our route near you. We’ll text you a confirmation shortly.',
    );
    expect(screen.getByText(MOVE_AGAIN)).toBeInTheDocument();
    const posted = JSON.parse(fetchMock.mock.calls.find(([, opts]) => opts?.method === 'POST')[1].body);
    expect(posted).toMatchObject({ date: '2026-11-06', start_time: '10:00' });
  });

  it('C: every time and the "you pick for me" button are disabled while a booking is in flight', async () => {
    let resolvePost;
    vi.stubGlobal('fetch', vi.fn((url, opts = {}) => {
      const u = String(url);
      if (u.includes('/public/ui-flags')) return Promise.resolve(jsonResponse({ portalGlass: false }));
      if (opts.method === 'POST') return new Promise((resolve) => { resolvePost = resolve; });
      return Promise.resolve(jsonResponse(pickPayload()));
    }));

    renderPage();

    const tapped = await screen.findByRole('button', { name: 'Book Monday, November 9, arrival 9:00 AM–11:00 AM' });
    fireEvent.click(tapped);

    await waitFor(() => expect(tapped).toBeDisabled());
    expect(within(tapped).getByText('Booking…')).toBeInTheDocument();
    screen.getAllByRole('button', { name: /^Book / }).forEach((chip) => expect(chip).toBeDisabled());
    expect(screen.getByRole('button', { name: 'Any of these work — you pick for me' })).toBeDisabled();

    resolvePost(jsonResponse({
      success: true, originalDate: '2026-11-09', newDate: '2026-11-09',
      window: { start: '09:00', end: '10:00' }, startLabel: '9:00 AM', endLabel: '10:00 AM',
    }));
    await waitFor(() => expect(screen.getByText("You're all set")).toBeInTheDocument());
  });

  // A booking and a search never overlap: while a search runs, the times card
  // books nothing, and the search's answer turns it on again.
  it('C: every time and the "you pick for me" button are disabled while a search runs', async () => {
    let finishSearch;
    vi.stubGlobal('fetch', vi.fn((url) => {
      const u = String(url);
      if (u.includes('/public/ui-flags')) return Promise.resolve(jsonResponse({ portalGlass: false }));
      if (u.includes('/find-slots')) return new Promise((resolve) => { finishSearch = resolve; });
      return Promise.resolve(jsonResponse(pickPayload()));
    }));

    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: 'See all open times' }));
    fireEvent.change(await screen.findByLabelText('Search for a service date or time'), { target: { value: 'next week' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    await waitFor(() => expect(finishSearch).toBeTypeOf('function'));
    const card = screen.getByTestId('customer-pick-times');
    within(card).getAllByRole('button', { name: /^Book / }).forEach((chip) => expect(chip).toBeDisabled());
    expect(screen.getByRole('button', { name: 'Any of these work — you pick for me' })).toBeDisabled();

    finishSearch(jsonResponse({ availability: pickAvailability(), summary: 'Open next week.' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Any of these work — you pick for me' })).toBeEnabled());
    within(screen.getByTestId('customer-pick-times')).getAllByRole('button', { name: /^Book / }).forEach((chip) => expect(chip).toBeEnabled());
  });

  it('C: a time taken meanwhile shows the error in the card and refreshes its times', async () => {
    stubFetch({
      get: jsonResponse(pickPayload()),
      post: jsonResponse({
        error: 'That time is no longer open. Here are the latest available times.',
        code: 'SLOT_TAKEN',
        availability: pickAvailability([DAY_DEFS[5]]),
      }, 409),
    });

    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: 'Book Thursday, November 5, arrival 9:00 AM–11:00 AM' }));

    const card = await screen.findByTestId('customer-pick-times');
    await waitFor(() => expect(within(card).getByRole('alert')).toHaveTextContent('That time was just taken — here are the latest open times.'));
    expect(chipNames()).toEqual(['Book Thursday, November 12, arrival 9:00 AM–11:00 AM']);
    // The hero still asks for the pick.
    expect(screen.getByText(`Hi Pat — rain moved your ${SERVICE}. Pick a new time.`)).toBeInTheDocument();
  });

  it('C + D: "See all open times" reveals the Ask card and the full picker (no repeated best-times strip); a pick there gets the same success', async () => {
    stubFetch({
      get: jsonResponse(pickPayload()),
      post: jsonResponse({
        success: true, originalDate: '2026-11-09', newDate: '2026-11-05',
        window: { start: '09:00', end: '10:00' }, startLabel: '9:00 AM', endLabel: '10:00 AM',
      }),
    });

    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: 'See all open times' }));

    expect(await screen.findByText('Look for another time')).toBeInTheDocument();
    expect(screen.getByText('Pick a day')).toBeInTheDocument();
    expect(screen.queryByText('Best times for you')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'See all open times' })).not.toBeInTheDocument();
    expect(screen.getByText('Times that fit our route')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Choose 9:00 AM on Thursday, November 5/ }));
    fireEvent.click(screen.getByRole('button', { name: /Confirm/ }));

    await waitFor(() => expect(screen.getByText("You're all set")).toBeInTheDocument());
    expect(screen.getByText(MOVE_AGAIN)).toBeInTheDocument();
  });

  it('C: no times to list shows the existing empty-times card instead of the times card', async () => {
    stubFetch({ get: jsonResponse(pickPayload({}, { availability: { days: [], slots: [], rangeFrom: '2026-11-02', rangeTo: '2026-11-15' } })) });

    renderPage();

    expect(await screen.findByText(/We don't have open times to offer online right now/)).toBeInTheDocument();
    expect(screen.queryByText('Times that fit our route')).not.toBeInTheDocument();
    expect(screen.getByText(`Hi Pat — rain moved your ${SERVICE}. Pick a new time.`)).toBeInTheDocument();
  });

  it('E: an Auto-Dispatch booking after the deadline says we scheduled it, shows Was/Now, then the normal page', async () => {
    stubFetch({
      get: jsonResponse(reschedulablePayload({
        service: { type: SERVICE },
        current: { date: '2026-11-09', windowStart: '10:00', windowEnd: '11:00' },
        autoPlacedFromPick: {
          from: { date: '2026-11-03', windowStart: '09:00' },
          to: { date: '2026-11-09', windowStart: '10:00' },
        },
      })),
    });

    renderPage();

    expect(await screen.findByText(`Hi Pat — we didn’t hear back, so we scheduled your ${SERVICE} for you.`)).toBeInTheDocument();
    expect(screen.getByText('Scheduled for you')).toBeInTheDocument();
    const move = screen.getByTestId('auto-placed-move');
    expect(within(move).getByText('Was')).toBeInTheDocument();
    expect(within(move).getByText('Tuesday, November 3')).toBeInTheDocument();
    expect(within(move).getByText('Arrival 9:00 AM–11:00 AM')).toBeInTheDocument();
    expect(within(move).getByText('Now')).toBeInTheDocument();
    expect(within(move).getByText('Monday, November 9')).toBeInTheDocument();
    expect(within(move).getByText('Arrival 10:00 AM–12:00 PM')).toBeInTheDocument();
    expect(screen.queryByText(/% rain/)).not.toBeInTheDocument();
    // Then the existing "different time" block and the normal page.
    expect(screen.getByText('Want a different time instead?')).toBeInTheDocument();
    expect(screen.getByText(/Your new time is confirmed — nothing else to do/)).toBeInTheDocument();
    expect(screen.queryByText('Pick a new time')).not.toBeInTheDocument();
    expect(screen.getByText('Look for another time')).toBeInTheDocument();
    expect(screen.getByRole('option', { name: /Sunday, July 12/ })).toBeInTheDocument();
    expect(screen.queryByText('Times that fit our route')).not.toBeInTheDocument();
  });

  it('E: with no hand-off row the card shows only the Now row', async () => {
    stubFetch({
      get: jsonResponse(reschedulablePayload({
        service: { type: SERVICE },
        autoPlacedFromPick: { from: null, to: { date: '2026-11-09', windowStart: '10:00' } },
      })),
    });

    renderPage();

    const move = await screen.findByTestId('auto-placed-move');
    expect(within(move).queryByText('Was')).not.toBeInTheDocument();
    expect(within(move).getByText('Now')).toBeInTheDocument();
  });

  it('F: a payload without either field renders the page as before', async () => {
    stubFetch();

    renderPage();

    expect(await screen.findByText(/Pick a new time/)).toBeInTheDocument();
    expect(screen.queryByText('Times that fit our route')).not.toBeInTheDocument();
    expect(screen.queryByText('Scheduled for you')).not.toBeInTheDocument();
    expect(screen.queryByTestId('pick-by-note')).not.toBeInTheDocument();
    expect(screen.getByText('Look for another time')).toBeInTheDocument();
  });
});

describe('the Waves AI card on the glass page', () => {
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

  it('keeps the 16px gap below it that every card on the page has', async () => {
    vi.stubGlobal('fetch', vi.fn((url, opts = {}) => {
      const u = String(url);
      if (u.includes('/public/ui-flags')) return Promise.resolve(jsonResponse({ portalGlass: true }));
      if (!opts.method || opts.method === 'GET') return Promise.resolve(jsonResponse(reschedulablePayload()));
      return Promise.resolve(jsonResponse({ error: 'unexpected POST' }, 500));
    }));
    renderPage();
    const card = await screen.findByRole('region', { name: 'Look for another time' });
    expect(card).toHaveAttribute('data-schedule-ask');
    // The glass sheet sets every ask card's margin to 16px 0 0; this rule gives the bottom back.
    const css = fs.readFileSync(path.resolve(process.cwd(), 'src/glass/glass-theme.css'), 'utf8');
    expect(css).toMatch(/html\[data-glass-theme\] \.waves-ask-card\[data-schedule-ask\] \{ margin-bottom: 16px !important; \}/);
  });
});

describe('"None of these work" (owner 2026-12-21)', () => {
  const respond = (get, post) => vi.stubGlobal('fetch', vi.fn(async (url, opts = {}) => {
    if (String(url).includes('ui-flags')) return jsonResponse({ portalGlass: false });
    return opts.method === 'POST' ? post : get;
  }));
  afterEach(() => vi.unstubAllGlobals());

  it('sends the words to the office and says the visit has not changed', async () => {
    respond(jsonResponse(reschedulablePayload({ canAsk: true })), jsonResponse({ success: true }));
    renderPage();
    const send = await screen.findByRole('button', { name: 'Send to our team' });
    expect(send).toBeDisabled();
    fireEvent.change(screen.getByLabelText('None of these work?'), { target: { value: ' Can we skip January? ' } });
    fireEvent.click(send);
    expect(await screen.findByText(/Your visit has not changed/)).toBeInTheDocument();
    const [url, opts] = fetch.mock.calls.find(([, o]) => o?.method === 'POST');
    expect(String(url)).toMatch(/\/public\/reschedule\/[^/]+\/request$/);
    expect(JSON.parse(opts.body)).toEqual({ message: 'Can we skip January?' });
  });

  it('keeps the words and shows our phone when it could not be sent', async () => {
    respond(jsonResponse({ state: 'not_reschedulable', reason: 'past', canAsk: true }), jsonResponse({ error: 'x' }, 503));
    renderPage();
    fireEvent.change(await screen.findByLabelText('None of these work?'), { target: { value: 'Next week please' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send to our team' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/couldn't send that just now.*\(\d{3}\)/);
    expect(screen.getByLabelText('None of these work?')).toHaveValue('Next week please');
  });

  it('is not offered for a finished visit', async () => {
    respond(jsonResponse({ state: 'not_reschedulable', reason: 'completed', canAsk: false }));
    renderPage();
    expect(await screen.findByText(/already complete/)).toBeInTheDocument();
    expect(screen.queryByLabelText('None of these work?')).toBeNull();
  });
});

describe('ReschedulePage linked jobs', () => {
  const linkedJobs = { stamp: 'seal', together: true, jobs: [{ service: 'Pest Control', start: '09:00', opened: true }, { service: 'Lawn Care', start: '10:00', opened: false }] };
  const sent = (fetchMock) => fetchMock.mock.calls.filter(([, opts]) => opts?.method === 'POST').map(([, opts]) => JSON.parse(opts.body));
  async function pickTime(options = {}) {
    const fetchMock = stubFetch({ get: jsonResponse(reschedulablePayload({ linkedJobs, ...options.payload })), post: options.post });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: /1:00 PM/ }));
    return fetchMock;
  }

  it('names the other job and asks with two equal buttons, sending nothing before an answer', async () => {
    const fetchMock = await pickTime();
    expect(screen.getByTestId('linked-note')).toHaveTextContent("We're also doing your Lawn Care that day.");
    const choices = within(screen.getByRole('group', { name: 'Which jobs move' }));
    expect(choices.getByText('Lawn Care').closest('li')).toHaveTextContent('Lawn Care, 2:00–4:00 PM');
    const [both, only] = choices.getAllByRole('button');
    expect([both.textContent, only.textContent]).toEqual(['Move both', 'Only Pest Control']);
    expect(both.className).toBe(only.className);
    expect(both.getAttribute('style')).toBe(only.getAttribute('style'));
    expect(screen.queryByRole('button', { name: /confirm/i })).not.toBeInTheDocument();
    expect(sent(fetchMock)).toEqual([]);
  });

  it('"Move both" sends the answer and the list it was shown, and the success card gives both times', async () => {
    const moved = linkedJobs.jobs.map((job, i) => ({ ...job, start: ['13:00', '14:00'][i] }));
    const fetchMock = await pickTime({ post: jsonResponse({ success: true, newDate: '2026-07-12', window: { start: '13:00', end: '14:00' }, linkedJobs: moved, texted: true }) });
    fireEvent.click(screen.getByRole('button', { name: 'Move both' }));
    expect(await screen.findByText(/Both jobs are now scheduled for/)).toBeInTheDocument();
    expect(screen.getByText('Lawn Care').closest('li')).toHaveTextContent('2:00–4:00 PM');
    expect(screen.getByText(/text you a confirmation/)).toBeInTheDocument();
    expect(sent(fetchMock)).toEqual([expect.objectContaining({ linked_choice: 'both', linked_stamp: 'seal', start_time: '13:00' })]);
  });

  it("passes the day reminder's key on to the server, on the load and on the move", async () => {
    const fetchMock = stubFetch({ get: jsonResponse(reschedulablePayload({ linkedJobs })), post: jsonResponse({ success: true, newDate: '2026-07-12', window: { start: '13:00', end: '14:00' } }) });
    renderPage('/reschedule/deadbeef?day=abc123');
    fireEvent.click(await screen.findByRole('button', { name: /1:00 PM/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Only Pest Control' }));
    await screen.findByText(/now scheduled/);
    const urls = fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => /reschedule\/deadbeef(\?|$)/.test(url));
    expect(urls.length).toBeGreaterThan(1);
    expect(urls.every((url) => url.endsWith('?day=abc123'))).toBe(true);
  });

  it('promises no text when none went out', async () => {
    await pickTime({ post: jsonResponse({ success: true, newDate: '2026-07-12', window: { start: '13:00', end: '14:00' }, linkedJobs: linkedJobs.jobs, texted: false }) });
    fireEvent.click(screen.getByRole('button', { name: 'Move both' }));
    expect(await screen.findByText(/Both jobs are now scheduled for/)).toBeInTheDocument();
    expect(screen.queryByText(/text you a confirmation/)).not.toBeInTheDocument();
  });

  it('"Only" sends that answer and no list', async () => {
    const fetchMock = await pickTime({ post: jsonResponse({ success: true, newDate: '2026-07-12', window: { start: '13:00', end: '14:00' } }) });
    fireEvent.click(screen.getByRole('button', { name: 'Only Pest Control' }));
    expect(await screen.findByText(/Your Pest Control visit is now scheduled/)).toBeInTheDocument();
    expect(sent(fetchMock)[0]).toMatchObject({ linked_choice: 'one' });
    expect(sent(fetchMock)[0]).not.toHaveProperty('linked_stamp');
  });

  it('a time that cannot fit both says why and keeps both answers on screen', async () => {
    const error = "That time doesn't fit both jobs, so nothing moved. Pick another time, or move only one.";
    await pickTime({ post: jsonResponse({ error, code: 'LINKED_NO_FIT' }, 409) });
    fireEvent.click(screen.getByRole('button', { name: 'Move both' }));
    expect(await screen.findByText(error)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Only Pest Control' })).toBeEnabled();
  });

  it('a job that cannot go along is named and Confirm stays', async () => {
    const fetchMock = await pickTime({ payload: { linkedJobs: { ...linkedJobs, stamp: null, together: false } }, post: jsonResponse({ success: true, newDate: '2026-07-12', window: { start: '13:00', end: '14:00' } }) });
    expect(screen.getByTestId('linked-note')).toHaveTextContent('It stays where it is if you move this one here. To move it too, text or call us.');
    fireEvent.click(screen.getByRole('button', { name: /confirm/i }));
    await screen.findByText(/now scheduled for/);
    expect(sent(fetchMock)[0]).not.toHaveProperty('linked_choice');
  });

  it('a plan visit says what each answer does to the later visits', async () => {
    await pickTime({ payload: { isRecurring: true, collectiveAnchor: true } });
    expect(screen.getByTestId('plan-note')).toHaveTextContent('Move both and your later visits stay as they are. Move only this one to a different day and your later visits follow the new date.');
  });

  it('a visit outside any plan says the later visits stay when the other job is on one', async () => {
    await pickTime({ payload: { linkedJobs: { ...linkedJobs, otherOnPlan: true } } });
    expect(screen.getByTestId('linked-note')).toHaveTextContent('Only this day moves. Later visits stay as they are.');
  });

  it('a plan visit placed within 3 days keeps that disclosure for "only this one"', async () => {
    await pickTime({ payload: { isRecurring: true, collectiveAnchor: true, futurePlacementDays: 3 } });
    expect(screen.getByTestId('plan-note')).toHaveTextContent('Move both and your later visits stay as they are. Move only this one to a different day and your later visits will follow the new schedule, with each day and time arranged within 3 days of its due date. Existing appointment commitments will be reviewed separately.');
  });
});
