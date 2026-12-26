// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import PublicBookingPage from './PublicBookingPage';
import { ESTIMATE_QUOTE_URL } from '../lib/estimateMarketingRedirects';
import { WAVES_SUPPORT_PHONE_DISPLAY, WAVES_SUPPORT_PHONE_TEL } from '../constants/business';

vi.mock('../components/AddressAutocomplete', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    default: ({ value, onChange, onSelect, placeholder, geocodeOnBlur = true }) => (
      <>
        <input
          aria-label="Service address"
          value={value}
          placeholder={placeholder}
          data-geocode-on-blur={String(geocodeOnBlur)}
          onChange={(event) => onChange(event.target.value)}
          onBlur={() => {
            if (geocodeOnBlur !== false && value) {
              onSelect?.({
                line1: value,
                line2: '',
                formatted: `${value}, Sarasota, FL 34236`,
                city: 'Sarasota',
                state: 'FL',
                zip: '34236',
                lat: 27.34,
                lng: -82.53,
                source: 'typed',
              });
            }
          }}
        />
        <button type="button" onClick={() => onSelect?.({
          line1: '123 Main St', line2: 'Apt A', formatted: '123 Main St Apt A, Sarasota, FL 34236',
          city: 'Sarasota', state: 'FL', zip: '34236', lat: 27.34, lng: -82.53,
        })}>Choose address with Apt A</button>
      </>
    ),
  };
});
vi.mock('../components/brand', async (importOriginal) => ({ ...(await importOriginal()), WavesShell: ({ children }) => <div>{children}</div> }));
vi.mock('../components/BrandFooter', () => ({ default: () => null }));
vi.mock('../components/booking/WavesAIScheduleSearch', () => ({
  default: ({ onSearch }) => <button type="button" onClick={() => onSearch('Tuesday afternoon')}>Test AI search</button>,
}));
vi.mock('../glass/glass-engine', () => ({ fireGlassConfetti: vi.fn(), useGlassSurface: () => {} }));
vi.mock('../lib/analytics/events', () => ({
  track: vi.fn(),
  FUNNEL_EVENTS: new Proxy({}, { get: (_target, key) => String(key) }),
}));

// Controllable auth surface for the customers-only gate: default = signed
// out. Tests flip fields per scenario; the component re-reads on render.
const authState = vi.hoisted(() => ({
  customer: null,
  isAuthenticated: false,
  error: null,
  sendCode: vi.fn(async () => true),
  verifyCode: vi.fn(async () => false),
  clearError: vi.fn(),
}));
vi.mock('../hooks/useAuth', () => ({
  useAuth: () => authState,
}));

// Ambient portal session surface: token present + a fetchRaw spy that
// delegates to the (stubbed) global fetch, so tests can prove which path a
// confirm rode without breaking the walk.
const apiMock = vi.hoisted(() => ({
  token: 'ambient-token',
  ensureFreshToken: vi.fn(async () => 'valid'),
  fetchRaw: vi.fn((url, opts) => globalThis.fetch(url, opts)),
  getSchedule: vi.fn(async () => ({ upcoming: [], reservice: null })),
}));
vi.mock('../utils/api', () => ({ api: apiMock, default: apiMock }));

function jsonResponse(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

// The availability payload the wizard walks are driven with. Days must be
// FUTURE-dated or the funnel's staleness guard (correctly) hides them.
const futureDay = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
const availabilityPayload = () => ({
  capture_token: 'capture-1',
  days: [{ date: futureDay(3), fullDate: 'Thursday, July 30', nearby: true, slots: [{ start_time: '09:00', start_label: '9:00 AM' }] }],
  slots: [{ start_time: '09:00' }],
});

function stubFetch({ config, confirmMode, browseDay, defaultPayload } = {}) {
  const fetchMock = vi.fn(async (url) => {
    const parsed = new URL(String(url), 'https://portal.test');
    if (parsed.pathname.endsWith('/booking/config')) {
      if (config === 'error') return jsonResponse({ error: 'nope' }, 500);
      return jsonResponse(config || { enabled: true });
    }
    if (parsed.pathname.endsWith('/booking/confirm')) {
      // A 2xx whose body doesn't parse (captive portal, truncation).
      if (confirmMode === 'non-json') return { ok: true, status: 200, json: async () => { throw new Error('unparseable'); } };
      return jsonResponse({ confirmationCode: 'WPC-1234' });
    }
    if (parsed.searchParams.has('date_from')) {
      if (browseDay) return jsonResponse({ capture_token: 'capture-2', days: [browseDay], slots: [] });
      return jsonResponse({ error: 'unavailable' }, 503);
    }
    return jsonResponse(defaultPayload || availabilityPayload());
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

beforeEach(() => {
  authState.customer = null;
  authState.isAuthenticated = false;
  authState.error = null;
  authState.sendCode = vi.fn(async () => true);
  authState.verifyCode = vi.fn(async () => false);
  apiMock.fetchRaw.mockClear();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('PublicBookingPage custom-date browse', () => {
  it('feeds the browsed day through the one picker — that day selected, its times listed, and a reset back to the window', async () => {
    const browsed = futureDay(40);
    stubFetch({ browseDay: { date: browsed, fullDate: 'Saturday, September 5', nearby: false, slots: [{ start_time: '13:00', start_label: '1:00 PM' }] } });

    render(<MemoryRouter initialEntries={['/book']}><PublicBookingPage /></MemoryRouter>);
    fireEvent.change(await screen.findByLabelText('Service address'), { target: { value: '123 Main St' } });
    fireEvent.click(screen.getByRole('button', { name: /Find my best times/ }));
    await screen.findByRole('button', { name: /^Choose 9:00 AM/ });

    fireEvent.change(await screen.findByLabelText(/Need a date further out/), { target: { value: browsed } });
    // A slot tapped in the still-visible window while the browse loads must
    // not survive the swap.
    fireEvent.click(screen.getByRole('button', { name: /^Choose 9:00 AM/ }));

    // One picker: the browsed day is the selected day and the only times shown.
    const chosen = await screen.findByRole('button', { name: /^Choose 1:00 PM on Saturday, September 5/ });
    expect(screen.queryByRole('button', { name: /^Choose 9:00 AM/ })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Continue/ })).toBeDisabled();
    expect(screen.queryByRole('button', { name: /^Choose 9:00 AM/ })).not.toBeInTheDocument();
    expect(screen.getAllByRole('option', { selected: true }).map((o) => o.getAttribute('aria-label'))).toEqual([expect.stringMatching(/^Saturday, September 5/)]);
    fireEvent.click(chosen);
    expect(chosen).toHaveAttribute('aria-pressed', 'true');

    fireEvent.click(screen.getByRole('button', { name: 'Show all open times' }));
    expect(await screen.findByRole('button', { name: /^Choose 9:00 AM/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Choose 1:00 PM/ })).not.toBeInTheDocument();
  });
});

describe('PublicBookingPage offer identity', () => {
  it('sends estimate identity and unit on initial, AI-search, and date-browse offers', async () => {
    const browsed = futureDay(40);
    const fetchMock = stubFetch({ browseDay: { date: browsed, fullDate: 'Saturday, September 5', nearby: false, slots: [] } });
    render(
      <MemoryRouter initialEntries={['/book?estimate_id=est-fixture']}>
        <PublicBookingPage />
      </MemoryRouter>,
    );

    await screen.findByLabelText('Service address');
    fireEvent.click(screen.getByRole('button', { name: 'Choose address with Apt A' }));
    fireEvent.change(screen.getByLabelText('Apartment or unit (optional)'), { target: { value: 'Apt B' } });
    fireEvent.click(screen.getByRole('button', { name: /Find my best times/ }));
    await screen.findByRole('button', { name: /^Choose 9:00 AM/ });
    fireEvent.click(screen.getByRole('button', { name: 'Test AI search' }));
    fireEvent.change(await screen.findByLabelText(/Need a date further out/), { target: { value: browsed } });

    await waitFor(() => {
      const calls = fetchMock.mock.calls.map(([url, options]) => ({
        url: new URL(String(url), 'https://portal.test'),
        body: options?.body ? JSON.parse(options.body) : null,
      }));
      const availability = calls.find(call => call.url.pathname.endsWith('/booking/availability') && !call.url.searchParams.has('date_from'));
      const search = calls.find(call => call.url.pathname.endsWith('/booking/find-slots'));
      const browse = calls.find(call => call.url.pathname.endsWith('/booking/availability') && call.url.searchParams.has('date_from'));
      for (const call of [availability, browse]) {
        expect(call.url.searchParams.get('estimate_id')).toBe('est-fixture');
        expect(call.url.searchParams.get('address')).toBe('123 Main St');
        expect(call.url.searchParams.get('city')).toBe('Sarasota');
        expect(call.url.searchParams.get('state')).toBe('FL');
        expect(call.url.searchParams.get('zip')).toBe('34236');
        expect(call.url.searchParams.get('unit')).toBe('Apt B');
      }
      expect(search.body).toMatchObject({
        estimate_id: 'est-fixture', address: '123 Main St', city: 'Sarasota', state: 'FL', zip: '34236', unit: 'Apt B',
      });
    });
  });

  it('uses the authenticated fetch path for all three bare-entry offers', async () => {
    const browsed = futureDay(40);
    authState.customer = { id: 'customer-a', first_name: 'Pat', phone: '9415550101', email: 'pat@example.com' };
    authState.isAuthenticated = true;
    stubFetch({ browseDay: { date: browsed, fullDate: 'Saturday, September 5', nearby: false, slots: [] } });
    render(<MemoryRouter initialEntries={['/book']}><PublicBookingPage /></MemoryRouter>);

    fireEvent.click(await screen.findByRole('button', { name: 'Choose address with Apt A' }));
    fireEvent.click(screen.getByRole('button', { name: /Find my best times/ }));
    await screen.findByRole('button', { name: /^Choose 9:00 AM/ });
    fireEvent.click(screen.getByRole('button', { name: 'Test AI search' }));
    fireEvent.change(await screen.findByLabelText(/Need a date further out/), { target: { value: browsed } });

    await waitFor(() => {
      const offerCalls = apiMock.fetchRaw.mock.calls.filter(([url]) => (
        String(url).includes('/booking/availability') || String(url).includes('/booking/find-slots')
      ));
      expect(offerCalls).toHaveLength(3);
      expect(offerCalls.map(([url]) => String(url))).toEqual(expect.arrayContaining([
        expect.stringContaining('/booking/find-slots'),
        expect.stringContaining('/booking/availability?'),
        expect.stringContaining(`date_from=${browsed}`),
      ]));
    });
  });
});

describe('PublicBookingPage custom-date failures', () => {
  it('shows a retryable outage instead of claiming the selected date has no openings', async () => {
    const fetchMock = stubFetch();

    render(<MemoryRouter initialEntries={['/book']}><PublicBookingPage /></MemoryRouter>);
    fireEvent.change(await screen.findByLabelText('Service address'), { target: { value: '123 Main St' } });
    fireEvent.click(screen.getByRole('button', { name: /Find my best times/ }));

    const dateInput = await screen.findByLabelText(/Need a date further out/);
    fireEvent.change(dateInput, { target: { value: '2026-08-01' } });

    expect(await screen.findByRole('alert')).toHaveTextContent("We couldn't check that date right now");
    expect(screen.queryByText(/No open times on that date/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => {
      const customDateCalls = fetchMock.mock.calls.filter(([url]) => String(url).includes('date_from=2026-08-01'));
      expect(customDateCalls).toHaveLength(2);
    });
  });
});

describe('PublicBookingPage customers-only gate (GATE_BOOKING_CUSTOMERS_ONLY)', () => {
  it('bare entries see the verification gate, with the quote wizard as the standing new-customer path', async () => {
    stubFetch({ config: { enabled: true, customers_only: true } });

    render(<MemoryRouter initialEntries={['/book']}><PublicBookingPage /></MemoryRouter>);

    expect(await screen.findByRole('heading', { name: 'Your visits' })).toBeInTheDocument();
    expect(screen.getByText('Enter your mobile number and we’ll text you a sign-in code.')).toBeInTheDocument();
    expect(screen.getByLabelText('Mobile number')).toBeInTheDocument();
    const quoteLink = screen.getByRole('link', { name: /Get your free quote/ });
    expect(quoteLink).toHaveAttribute('href', ESTIMATE_QUOTE_URL);
    // The wizard itself stays hidden until verification.
    expect(screen.queryByLabelText('Service address')).not.toBeInTheDocument();
  });

  it('signing in from a link that names a service still says it leads to booking', async () => {
    stubFetch({ config: { enabled: true, customers_only: true } });

    render(<MemoryRouter initialEntries={['/book?service=rodent']}><PublicBookingPage /></MemoryRouter>);

    expect(await screen.findByRole('heading', { name: 'Book your next visit' })).toBeInTheDocument();
    expect(screen.getByLabelText('Mobile number')).toBeInTheDocument();
  });

  it('two failed verifies surface the "may not be on file" hint without leaking which numbers exist', async () => {
    stubFetch({ config: { enabled: true, customers_only: true } });

    render(<MemoryRouter initialEntries={['/book']}><PublicBookingPage /></MemoryRouter>);

    // Pasted/autofilled E.164 shape — the leading US "1" must not dead-end
    // the gate (Codex round-2 P3); the send still goes out as 10 digits.
    fireEvent.change(await screen.findByLabelText('Mobile number'), { target: { value: '+1 (941) 555-0101' } });
    fireEvent.click(screen.getByRole('button', { name: 'Text me a sign-in code' }));
    await waitFor(() => expect(authState.sendCode).toHaveBeenCalledWith('+19415550101'));

    const codeInput = await screen.findByLabelText(/Enter the 6-digit code/);
    // Shown before any failed verify, so a number with no account is not left waiting on a text.
    expect(screen.getByText(/No code\? We text only numbers we have on file\. New here\?/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Get a free quote' })).toHaveAttribute('href', ESTIMATE_QUOTE_URL);
    expect(screen.getByRole('link', { name: WAVES_SUPPORT_PHONE_DISPLAY })).toHaveAttribute('href', WAVES_SUPPORT_PHONE_TEL);
    fireEvent.change(codeInput, { target: { value: '123456' } });
    const verifyButton = screen.getByRole('button', { name: 'Verify & continue' });

    fireEvent.click(verifyButton);
    await waitFor(() => expect(authState.verifyCode).toHaveBeenCalledTimes(1));
    expect(screen.queryByText(/may not be on file/)).not.toBeInTheDocument();

    fireEvent.click(verifyButton);
    await waitFor(() => expect(authState.verifyCode).toHaveBeenCalledTimes(2));
    expect(await screen.findByText(/may not be on file/)).toBeInTheDocument();
    // Both the standing hint and the failed-verify hint carry the support number.
    const phoneLinks = screen.getAllByRole('link', { name: '(941) 297-5749' });
    expect(phoneLinks).toHaveLength(2);
    phoneLinks.forEach((link) => expect(link).toHaveAttribute('href', 'tel:+19412975749'));
    // The quote path stays visible beside the failure.
    expect(screen.getByRole('link', { name: /Get your free quote/ })).toBeInTheDocument();
  });

  it('accepted-estimate links (?accept_token=) skip the gate — the server re-verifies at confirm', async () => {
    stubFetch({ config: { enabled: true, customers_only: true } });

    render(
      <MemoryRouter initialEntries={['/book?service=lawn_care&source=estimate-accept&estimate_id=est-1&accept_token=tok']}>
        <PublicBookingPage />
      </MemoryRouter>,
    );

    expect(await screen.findByLabelText('Service address')).toBeInTheDocument();
    expect(screen.queryByText('Book your next visit')).not.toBeInTheDocument();
  });

  it('a signed-in customer at a bare /book sees their visits and is not asked for a service', async () => {
    authState.isAuthenticated = true;
    authState.customer = { id: 'cust-1' };
    stubFetch({ config: { enabled: true, customers_only: true, multi_service: true } });

    render(<MemoryRouter initialEntries={['/book']}><PublicBookingPage /></MemoryRouter>);

    expect(await screen.findByRole('heading', { name: 'No visits scheduled' })).toBeInTheDocument();
    expect(screen.queryByLabelText('Mobile number')).not.toBeInTheDocument();
    expect(screen.queryByText(/What can we help with/)).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Service address')).not.toBeInTheDocument();
    expect(screen.queryByText('Book your next visit')).not.toBeInTheDocument();
  });

  it('a signed-in customer on a link that names a service still gets the booking steps', async () => {
    authState.isAuthenticated = true;
    authState.customer = { id: 'cust-1' };
    stubFetch({ config: { enabled: true, customers_only: true, multi_service: true } });

    render(<MemoryRouter initialEntries={['/book?service=rodent']}><PublicBookingPage /></MemoryRouter>);

    expect(await screen.findByLabelText('Service address')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Your visits' })).not.toBeInTheDocument();
  });

  it('token entries never ride the ambient portal session — no bearer, no prefill, no body customer_id', async () => {
    // A household member's signed-in session must not re-point a booking
    // link that belongs to the ESTIMATE's customer (Codex round-2 P2).
    authState.isAuthenticated = true;
    authState.customer = { id: 'cust-ambient', first_name: 'Alex', last_name: 'Ambient', phone: '9415559999', email: 'alex@example.com' };
    const fetchMock = stubFetch({ config: { enabled: true, customers_only: true } });

    render(
      <MemoryRouter initialEntries={['/book?service=lawn_care&source=estimate-accept&estimate_id=est-1&accept_token=tok']}>
        <PublicBookingPage />
      </MemoryRouter>,
    );

    fireEvent.change(await screen.findByLabelText('Service address'), { target: { value: '123 Main St' } });
    fireEvent.click(screen.getByRole('button', { name: /Find my best times/ }));
    fireEvent.click(await screen.findByRole('option', { name: /Thursday, July 30.*opening/ }));
    fireEvent.click(await screen.findByRole('button', { name: /Choose 9:00 AM/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Continue →' }));

    // Contact step is EMPTY — the ambient customer was not prefilled in.
    const firstName = await screen.findByLabelText('First name');
    expect(firstName).toHaveValue('');
    fireEvent.change(firstName, { target: { value: 'Pat' } });
    fireEvent.change(screen.getByLabelText('Last name'), { target: { value: 'Lee' } });
    fireEvent.change(screen.getByLabelText('Phone number'), { target: { value: '9415550101' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm booking' }));

    await waitFor(() => {
      const confirmCall = fetchMock.mock.calls.find(([url]) => String(url).includes('/booking/confirm'));
      expect(confirmCall).toBeTruthy();
      expect(confirmCall[1].headers.Authorization).toBeUndefined();
      const body = JSON.parse(confirmCall[1].body);
      expect(body.customer_id).toBeNull();
      expect(body.accept_token).toBe('tok');
    });
    expect(apiMock.fetchRaw).not.toHaveBeenCalled();
  });

  it('a config outage fails OPEN client-side (server still enforces at /confirm)', async () => {
    stubFetch({ config: 'error' });

    render(<MemoryRouter initialEntries={['/book']}><PublicBookingPage /></MemoryRouter>);

    expect(await screen.findByLabelText('Service address')).toBeInTheDocument();
    expect(screen.queryByText('Book your next visit')).not.toBeInTheDocument();
  });

  it('a 2xx confirm with an unparseable body never claims "You\'re booked!"', async () => {
    stubFetch({ confirmMode: 'non-json' });

    render(<MemoryRouter initialEntries={['/book']}><PublicBookingPage /></MemoryRouter>);

    fireEvent.change(await screen.findByLabelText('Service address'), { target: { value: '123 Main St' } });
    fireEvent.click(screen.getByRole('button', { name: /Find my best times/ }));
    fireEvent.click(await screen.findByRole('option', { name: /Thursday, July 30.*opening/ }));
    fireEvent.click(await screen.findByRole('button', { name: /Choose 9:00 AM/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Continue →' }));

    const firstName = await screen.findByLabelText('First name');
    fireEvent.change(firstName, { target: { value: 'Pat' } });
    fireEvent.change(screen.getByLabelText('Last name'), { target: { value: 'Lee' } });
    fireEvent.change(screen.getByLabelText('Phone number'), { target: { value: '9415550101' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm booking' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(/couldn't confirm whether your booking went through/i);
    expect(screen.queryByText(/You're booked!/)).not.toBeInTheDocument();
  });

  it('a signed-in customer still sends the bearer when the config fetch failed open', async () => {
    // The Authorization decision keys on the SESSION, not the config-derived
    // gate flag — otherwise a /booking/config blip would strip the header
    // while the server gate is on, 403ing a real customer (Codex round-4 P2).
    authState.isAuthenticated = true;
    authState.customer = { id: 'cust-1', first_name: 'Pat', last_name: 'Lee', phone: '9415550101', email: 'pat@example.com' };
    stubFetch({ config: 'error' });

    render(<MemoryRouter initialEntries={['/book']}><PublicBookingPage /></MemoryRouter>);

    fireEvent.change(await screen.findByLabelText('Service address'), { target: { value: '123 Main St' } });
    fireEvent.click(screen.getByRole('button', { name: /Find my best times/ }));
    fireEvent.click(await screen.findByRole('option', { name: /Thursday, July 30.*opening/ }));
    fireEvent.click(await screen.findByRole('button', { name: /Choose 9:00 AM/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Continue →' }));

    const firstName = await screen.findByLabelText('First name');
    fireEvent.change(firstName, { target: { value: 'Pat' } });
    fireEvent.change(screen.getByLabelText('Last name'), { target: { value: 'Lee' } });
    fireEvent.change(screen.getByLabelText('Phone number'), { target: { value: '9415550101' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm booking' }));

    await waitFor(() => {
      const confirmCalls = apiMock.fetchRaw.mock.calls.filter(([url]) => String(url).includes('/booking/confirm'));
      expect(confirmCalls).toHaveLength(1);
    });
  });

  it('sends capture-intent through api.fetchRaw for signed-in non-token entries and plain fetch when signed out', async () => {
    authState.isAuthenticated = true;
    authState.customer = { id: 'cust-1', first_name: 'Pat', last_name: 'Lee', phone: '9415550101', email: 'pat@example.com' };
    const fetchMock = stubFetch();
    render(<MemoryRouter initialEntries={['/book']}><PublicBookingPage /></MemoryRouter>);

    fireEvent.change(await screen.findByLabelText('Service address'), { target: { value: '123 Main St' } });
    fireEvent.click(screen.getByRole('button', { name: /Find my best times/ }));
    fireEvent.click(await screen.findByRole('option', { name: /Thursday, July 30.*opening/ }));
    fireEvent.click(await screen.findByRole('button', { name: /Choose 9:00 AM/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Continue →' }));

    const phoneInput = await screen.findByLabelText('Phone number');
    fireEvent.change(phoneInput, { target: { value: '9415550101' } });
    fireEvent.blur(phoneInput);

    await waitFor(() => {
      const captureRaw = apiMock.fetchRaw.mock.calls.filter(([url]) => String(url).includes('/booking/capture-intent'));
      expect(captureRaw).toHaveLength(1);
    });
    expect(apiMock.ensureFreshToken).toHaveBeenCalledTimes(1);

    cleanup();
    apiMock.fetchRaw.mockClear();
    authState.isAuthenticated = false;
    authState.customer = null;
    const anonFetch = stubFetch();
    render(<MemoryRouter initialEntries={['/book']}><PublicBookingPage /></MemoryRouter>);

    fireEvent.change(await screen.findByLabelText('Service address'), { target: { value: '123 Main St' } });
    fireEvent.click(screen.getByRole('button', { name: /Find my best times/ }));
    fireEvent.click(await screen.findByRole('option', { name: /Thursday, July 30.*opening/ }));
    fireEvent.click(await screen.findByRole('button', { name: /Choose 9:00 AM/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Continue →' }));

    const anonPhone = await screen.findByLabelText('Phone number');
    fireEvent.change(anonPhone, { target: { value: '9415550101' } });
    fireEvent.blur(anonPhone);

    await waitFor(() => {
      expect(anonFetch.mock.calls.some(([url]) => String(url).includes('/booking/capture-intent'))).toBe(true);
    });
    expect(apiMock.fetchRaw.mock.calls.some(([url]) => String(url).includes('/booking/capture-intent'))).toBe(false);
  });
});

describe('PublicBookingPage contact phone normalization', () => {
  const walkToContactStep = async () => {
    render(<MemoryRouter initialEntries={['/book']}><PublicBookingPage /></MemoryRouter>);
    fireEvent.change(await screen.findByLabelText('Service address'), { target: { value: '123 Main St' } });
    fireEvent.click(screen.getByRole('button', { name: /Find my best times/ }));
    fireEvent.click(await screen.findByRole('option', { name: /Thursday, July 30.*opening/ }));
    fireEvent.click(await screen.findByRole('button', { name: /Choose 9:00 AM/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Continue →' }));
    fireEvent.change(await screen.findByLabelText('First name'), { target: { value: 'Pat' } });
    fireEvent.change(screen.getByLabelText('Last name'), { target: { value: 'Lee' } });
  };

  it('an autofilled E.164 number (11 digits) is accepted and submitted as 10 digits', async () => {
    // The gate step already stripped the leading country code; the contact
    // step disabled Confirm on the same input and sent 11 digits elsewhere.
    const fetchMock = stubFetch();
    await walkToContactStep();
    fireEvent.change(screen.getByLabelText('Phone number'), { target: { value: '+1 (941) 555-0101' } });
    expect(screen.queryByText('Enter a 10-digit phone number.')).not.toBeInTheDocument();
    const confirm = screen.getByRole('button', { name: 'Confirm booking' });
    expect(confirm).not.toBeDisabled();
    fireEvent.click(confirm);
    await waitFor(() => {
      const confirmCalls = fetchMock.mock.calls.filter(([url]) => String(url).includes('/booking/confirm'));
      expect(confirmCalls).toHaveLength(1);
      expect(JSON.parse(confirmCalls[0][1].body).new_customer.phone).toBe('9415550101');
    });
  });

  it('a short number shows an inline message instead of a silently disabled Confirm', async () => {
    stubFetch();
    await walkToContactStep();
    const phone = screen.getByLabelText('Phone number');
    fireEvent.change(phone, { target: { value: '941555' } });
    expect(screen.getByText('Enter a 10-digit phone number.')).toBeInTheDocument();
    expect(phone).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByRole('button', { name: 'Confirm booking' })).toBeDisabled();
  });

  it('rejects foreign E.164 (+44) and invalid-NANP 10-digit numbers without calling customer-lookup or enabling Confirm', async () => {
    const fetchMock = stubFetch();
    await walkToContactStep();
    const phone = screen.getByLabelText('Phone number');
    for (const invalidPhone of ['+44 2234 5678', '0123456789', '1941555010', '9411550101']) {
      fireEvent.change(phone, { target: { value: invalidPhone } });
      fireEvent.blur(phone);
      expect(screen.getByText('Enter a 10-digit phone number.')).toBeInTheDocument();
      expect(phone).toHaveAttribute('aria-invalid', 'true');
      expect(screen.getByRole('button', { name: 'Confirm booking' })).toBeDisabled();
    }
    const phoneLookups = fetchMock.mock.calls.filter(([url]) => (
      String(url).includes('/booking/customer-lookup') && String(url).includes('phone=')
    ));
    expect(phoneLookups).toHaveLength(0);
  });

  it('preserves the entered phone when customer-lookup matches a profile without returning phone', async () => {
    const fetchMock = vi.fn(async (url) => {
      const parsed = new URL(String(url), 'https://portal.test');
      if (parsed.pathname.endsWith('/booking/config')) return jsonResponse({ enabled: true });
      if (parsed.pathname.endsWith('/booking/customer-lookup') && parsed.searchParams.has('phone')) {
        return jsonResponse({
          customer: {
            id: 'cust-returning',
            first_name: 'Pat',
            last_name: 'Lee',
            email: 'pat@example.com',
            address_line1: '123 Main St',
            city: 'Sarasota',
            state: 'FL',
            zip: '34236',
          },
        });
      }
      if (parsed.pathname.endsWith('/booking/confirm')) return jsonResponse({ confirmationCode: 'WPC-5678' });
      return jsonResponse(availabilityPayload());
    });
    vi.stubGlobal('fetch', fetchMock);
    await walkToContactStep();
    const phone = screen.getByLabelText('Phone number');
    fireEvent.change(phone, { target: { value: '+1 (941) 555-0101' } });
    fireEvent.blur(phone);

    await waitFor(() => {
      expect(screen.getByText('Customer found')).toBeInTheDocument();
      expect(screen.getByText('Pat Lee')).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm booking' }));
    await waitFor(() => {
      const confirmCalls = fetchMock.mock.calls.filter(([url]) => String(url).includes('/booking/confirm'));
      expect(confirmCalls).toHaveLength(1);
      expect(JSON.parse(confirmCalls[0][1].body).new_customer.phone).toBe('9415550101');
    });
    expect(await screen.findByText(/We just texted a confirmation to \+1 \(941\) 555-0101\./)).toBeInTheDocument();
  });
});

describe('PublicBookingPage ?service= names', () => {
  const chip = (name) => screen.queryByRole('button', { name: new RegExp(`^${name}$`) });
  const renderAt = (url) => render(<MemoryRouter initialEntries={[url]}><PublicBookingPage /></MemoryRouter>);
  const fillAddress = async () => {
    fireEvent.change(await screen.findByLabelText('Service address'), { target: { value: '123 Main St' } });
  };
  const availabilityCalls = (fetchMock) => fetchMock.mock.calls
    .filter(([url]) => new URL(String(url), 'https://portal.test').pathname.endsWith('/booking/availability'));

  it('a bare /book keeps the Pest Control default', async () => {
    const fetchMock = stubFetch({ config: { enabled: true, multi_service: true } });
    renderAt('/book');
    await fillAddress();
    await waitFor(() => expect(chip('Pest Control')).toHaveAttribute('aria-pressed', 'true'));
    fireEvent.click(screen.getByRole('button', { name: /Find my best times/ }));
    await screen.findByRole('button', { name: /^Choose 9:00 AM/ });
    expect(new URL(String(availabilityCalls(fetchMock)[0][0]), 'https://portal.test').searchParams.get('service_type')).toBe('pest_control');
  });

  it('a website name (mosquito-control) preselects Mosquito Control, not Pest Control', async () => {
    const fetchMock = stubFetch({ config: { enabled: true, multi_service: true } });
    renderAt('/book?service=mosquito-control');
    await fillAddress();
    await waitFor(() => expect(chip('Mosquito Control')).toHaveAttribute('aria-pressed', 'true'));
    expect(chip('Pest Control')).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(screen.getByRole('button', { name: /Find my best times/ }));
    await screen.findByRole('button', { name: /^Choose 9:00 AM/ });
    expect(new URL(String(availabilityCalls(fetchMock)[0][0]), 'https://portal.test').searchParams.get('service_type')).toBe('mosquito');
  });

  it('an unreadable name starts with nothing selected and holds the continue button until one is picked', async () => {
    const fetchMock = stubFetch({ config: { enabled: true, multi_service: true } });
    renderAt('/book?service=gutter-cleaning');
    await fillAddress();
    expect(await screen.findByText('Pick your service.')).toBeInTheDocument();
    const next = screen.getByRole('button', { name: /Find my best times/ });
    expect(next).toBeDisabled();
    for (const name of ['Pest Control', 'Mosquito Control']) expect(chip(name)).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(next);
    expect(availabilityCalls(fetchMock)).toHaveLength(0);

    fireEvent.click(chip('Mosquito Control'));
    await waitFor(() => expect(screen.getByRole('button', { name: /Find my best times/ })).toBeEnabled());
    expect(screen.queryByText('Pick your service.')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Find my best times/ }));
    await screen.findByRole('button', { name: /^Choose 9:00 AM/ });
    expect(new URL(String(availabilityCalls(fetchMock)[0][0]), 'https://portal.test').searchParams.get('service_type')).toBe('mosquito');
  });

  it('an unreadable name still shows the chips when multi-service is off (one at a time)', async () => {
    stubFetch({ config: { enabled: true, multi_service: false } });
    renderAt('/book?service=gutter-cleaning');
    await fillAddress();
    expect(await screen.findByText('Pick your service.')).toBeInTheDocument();
    fireEvent.click(chip('Lawn Care'));
    fireEvent.click(chip('Rodent Control'));
    expect(chip('Lawn Care')).toHaveAttribute('aria-pressed', 'false');
    expect(chip('Rodent Control')).toHaveAttribute('aria-pressed', 'true');
  });

  it('a token entry with an unreadable name shows the chips (single select) and holds the continue button', async () => {
    stubFetch({ config: { enabled: true, multi_service: true } });
    renderAt('/book?service=gutter-cleaning&estimate_id=est-1&estimate_token=tok-1');
    await fillAddress();
    expect(await screen.findByText('Pick your service.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Find my best times/ })).toBeDisabled();
    fireEvent.click(chip('Termite Inspection'));
    fireEvent.click(chip('Rodent Control'));
    expect(chip('Termite Inspection')).toHaveAttribute('aria-pressed', 'false');
    expect(chip('Rodent Control')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: /Find my best times/ })).toBeEnabled();
  });

  it('a token entry with a readable name keeps the chips hidden', async () => {
    stubFetch({ config: { enabled: true, multi_service: true } });
    renderAt('/book?service=mosquito-control&estimate_id=est-1&estimate_token=tok-1');
    await fillAddress();
    await waitFor(() => expect(screen.getByRole('button', { name: /Find my best times/ })).toBeEnabled());
    expect(chip('Mosquito Control')).not.toBeInTheDocument();
    expect(chip('Pest Control')).not.toBeInTheDocument();
    expect(screen.queryByText('Pick your service.')).not.toBeInTheDocument();
  });

  it('quotes 2-hour arrival windows on step 2 and step 3 even for 60-min and 90-min services', async () => {
    stubFetch({ config: { enabled: true, multi_service: false } });
    renderAt('/book?service=termite');
    await fillAddress();
    fireEvent.click(screen.getByRole('button', { name: /Find my best times/ }));
    expect(await screen.findByText(/within 2 hours of the time you pick/i)).toBeInTheDocument();
    expect(screen.queryByText(/1-hour|90-minute/i)).not.toBeInTheDocument();
    fireEvent.click(await screen.findByRole('button', { name: /^Choose 9:00 AM/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Continue →' }));
    expect(await screen.findByText(/Thursday, July 30 · 9:00 AM – 11:00 AM/)).toBeInTheDocument();
  });

  it('restores a beyond-window ?slot= date by fetching date_from/date_to before falling back', async () => {
    const farDay = futureDay(40);
    const fetchMock = stubFetch({
      config: { enabled: true, multi_service: false },
      browseDay: { date: farDay, fullDate: 'Saturday, September 5', nearby: false, slots: [{ start_time: '13:00', start_label: '1:00 PM' }] },
    });
    renderAt(`/book?slot=${encodeURIComponent(`${farDay}|13:00`)}`);
    await fillAddress();
    fireEvent.click(screen.getByRole('button', { name: /Find my best times/ }));
    const chosen = await screen.findByRole('button', { name: /^Choose 1:00 PM on Saturday, September 5/ });
    expect(chosen).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: /Continue/ })).toBeEnabled();
    expect(screen.queryByText(/Your earlier time just filled/i)).not.toBeInTheDocument();
    const calls = availabilityCalls(fetchMock).map(([url]) => new URL(String(url), 'https://portal.test'));
    expect(calls.some((u) => u.searchParams.get('date_from') === farDay && u.searchParams.get('date_to') === farDay)).toBe(true);
  });

  it('restores a beyond-window ?slot= date even when the default 2-week window returns zero days', async () => {
    const farDay = futureDay(40);
    stubFetch({
      config: { enabled: true, multi_service: false },
      defaultPayload: { capture_token: 'capture-1', days: [], slots: [] },
      browseDay: { date: farDay, fullDate: 'Saturday, September 5', nearby: false, slots: [{ start_time: '13:00', start_label: '1:00 PM' }] },
    });
    renderAt(`/book?slot=${encodeURIComponent(`${farDay}|13:00`)}`);
    await fillAddress();
    fireEvent.click(screen.getByRole('button', { name: /Find my best times/ }));
    const chosen = await screen.findByRole('button', { name: /^Choose 1:00 PM on Saturday, September 5/ });
    expect(chosen).toHaveAttribute('aria-pressed', 'true');
    expect(screen.queryByText(/No times available in the next 2 weeks/i)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Continue/ })).toBeEnabled();
  });

  it('ignores slow beyond-window recovery once the customer selects another slot manually', async () => {
    const farDay = futureDay(40);
    let resolveFar;
    const farPromise = new Promise((r) => { resolveFar = r; });
    const fetchMock = vi.fn(async (url) => {
      const parsed = new URL(String(url), 'https://portal.test');
      if (parsed.pathname.endsWith('/booking/config')) return jsonResponse({ enabled: true, multi_service: false });
      if (parsed.searchParams.has('date_from')) return farPromise;
      return jsonResponse(availabilityPayload());
    });
    vi.stubGlobal('fetch', fetchMock);

    renderAt(`/book?slot=${encodeURIComponent(`${farDay}|13:00`)}`);
    await fillAddress();
    fireEvent.click(screen.getByRole('button', { name: /Find my best times/ }));
    const nineAm = await screen.findByRole('button', { name: /^Choose 9:00 AM/ });
    fireEvent.click(nineAm);
    expect(nineAm).toHaveAttribute('aria-pressed', 'true');

    resolveFar(jsonResponse({
      capture_token: 'capture-2',
      days: [{ date: farDay, fullDate: 'Saturday, September 5', nearby: false, slots: [{ start_time: '13:00', start_label: '1:00 PM' }] }],
      slots: [],
    }));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /^Choose 9:00 AM/ })).toHaveAttribute('aria-pressed', 'true');
    });
    expect(screen.queryByRole('button', { name: /^Choose 1:00 PM on Saturday, September 5/ })).not.toBeInTheDocument();
  });
});

describe('PublicBookingPage member saved-address auto-fill', () => {
  it('auto-fills a signed-in member address and sends it on availability without re-typing', async () => {
    authState.isAuthenticated = true;
    authState.customer = {
      id: 'member-1',
      firstName: 'Jordan',
      lastName: 'Sample',
      phone: '9415550199',
      email: 'jordan@example.com',
      address: {
        line1: '450 Palm Way',
        line2: 'Unit 2B',
        city: 'Sarasota',
        state: 'FL',
        zip: '34236',
      },
    };
    stubFetch({ config: { enabled: true, customers_only: true } });

    render(<MemoryRouter initialEntries={['/book?service=rodent']}><PublicBookingPage /></MemoryRouter>);

    expect(await screen.findByDisplayValue('450 Palm Way')).toBeInTheDocument();
    expect(screen.getByDisplayValue('Unit 2B')).toBeInTheDocument();
    expect(screen.getByText(/Using your saved address/)).toBeInTheDocument();

    const next = screen.getByRole('button', { name: /Find my best times/ });
    expect(next).toBeEnabled();
    fireEvent.click(next);
    await screen.findByRole('button', { name: /^Choose 9:00 AM/ });

    const availCall = apiMock.fetchRaw.mock.calls.find(([url]) => String(url).includes('/booking/availability'));
    expect(availCall).toBeTruthy();
    const parsed = new URL(String(availCall[0]), 'https://portal.test');
    expect(parsed.searchParams.get('service_type')).toBe('rodent');
    expect(parsed.searchParams.get('address')).toBe('450 Palm Way');
    expect(parsed.searchParams.get('unit')).toBe('Unit 2B');
    expect(parsed.searchParams.get('city')).toBe('Sarasota');
    expect(parsed.searchParams.get('state')).toBe('FL');
    expect(parsed.searchParams.get('zip')).toBe('34236');
  });

  it('allows editing or clearing the auto-filled street without snapping back or leaking old city/zip', async () => {
    authState.isAuthenticated = true;
    authState.customer = {
      id: 'member-1',
      firstName: 'Jordan',
      lastName: 'Sample',
      phone: '9415550199',
      email: 'jordan@example.com',
      address: {
        line1: '450 Palm Way',
        line2: 'Unit 2B',
        city: 'Sarasota',
        state: 'FL',
        zip: '34236',
      },
    };
    stubFetch({ config: { enabled: true, customers_only: true } });

    render(<MemoryRouter initialEntries={['/book?service=pest_control']}><PublicBookingPage /></MemoryRouter>);
    const streetInput = await screen.findByLabelText('Service address');
    expect(streetInput).toHaveValue('450 Palm Way');

    fireEvent.change(streetInput, { target: { value: '' } });
    expect(streetInput).toHaveValue('');
    expect(screen.queryByText(/Using your saved address/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Find my best times/ })).toBeDisabled();

    fireEvent.change(streetInput, { target: { value: '900 Oak St' } });
    fireEvent.click(screen.getByRole('button', { name: /Find my best times/ }));
    await screen.findByRole('button', { name: /^Choose 9:00 AM/ });

    const availCall = apiMock.fetchRaw.mock.calls.find(([url]) => String(url).includes('/booking/availability'));
    const parsed = new URL(String(availCall[0]), 'https://portal.test');
    expect(parsed.searchParams.get('address')).toBe('900 Oak St');
    expect(parsed.searchParams.get('city')).toBeNull();
    expect(parsed.searchParams.get('zip')).toBeNull();
    expect(parsed.searchParams.get('unit')).toBeNull();
  });

  it('never auto-fills an ambient signed-in member address on a token-entry booking link', async () => {
    authState.isAuthenticated = true;
    authState.customer = {
      id: 'member-ambient',
      firstName: 'Alex',
      lastName: 'Ambient',
      phone: '9415559999',
      address: { line1: '450 Palm Way', city: 'Sarasota', state: 'FL', zip: '34236' },
    };
    stubFetch({ config: { enabled: true, customers_only: true } });

    render(
      <MemoryRouter initialEntries={['/book?service=rodent&estimate_id=est-1&estimate_token=tok-1']}>
        <PublicBookingPage />
      </MemoryRouter>,
    );

    const streetInput = await screen.findByLabelText('Service address');
    expect(streetInput).toHaveValue('');
    expect(screen.queryByText(/Using your saved address/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Find my best times/ })).toBeDisabled();
  });

  it('preserves a saved unit when the prefilled street loses focus or blur-geocodes to the same street', async () => {
    authState.isAuthenticated = true;
    authState.customer = {
      id: 'member-1',
      firstName: 'Jordan',
      lastName: 'Sample',
      phone: '9415550199',
      email: 'jordan@example.com',
      address: {
        line1: '450 Palm Way',
        line2: 'Unit 2B',
        city: 'Sarasota',
        state: 'FL',
        zip: '34236',
      },
    };
    stubFetch({ config: { enabled: true, customers_only: true } });

    render(<MemoryRouter initialEntries={['/book?service=rodent']}><PublicBookingPage /></MemoryRouter>);

    const streetInput = await screen.findByLabelText('Service address');
    const unitInput = screen.getByLabelText('Apartment or unit (optional)');
    expect(streetInput).toHaveValue('450 Palm Way');
    expect(streetInput).toHaveAttribute('data-geocode-on-blur', 'false');
    expect(unitInput).toHaveValue('Unit 2B');

    // Leaving the auto-focused prefilled input does not geocode or clear the unit.
    fireEvent.blur(streetInput);
    expect(unitInput).toHaveValue('Unit 2B');

    // Editing and re-entering the same street enables blur-geocode, yet sameAutocompleteAddress keeps the unit.
    fireEvent.change(streetInput, { target: { value: '451 Palm Way' } });
    fireEvent.change(streetInput, { target: { value: '450 Palm Way' } });
    fireEvent.change(unitInput, { target: { value: 'Unit 2B' } });
    expect(streetInput).toHaveAttribute('data-geocode-on-blur', 'true');
    fireEvent.blur(streetInput);
    expect(unitInput).toHaveValue('Unit 2B');

    // Switching to a different suggestion without a subpremise still clears the old unit.
    fireEvent.click(screen.getByRole('button', { name: 'Choose address with Apt A' }));
    expect(unitInput).toHaveValue('Apt A');
  });

  it('accepts unlocked specialty quote links (?service=cockroach_control) through availability and confirm', async () => {
    const fetchMock = stubFetch({ config: { enabled: true } });

    render(
      <MemoryRouter initialEntries={['/book?service=cockroach_control&estimate_id=est-roach&estimate_token=tok-roach']}>
        <PublicBookingPage />
      </MemoryRouter>,
    );

    const streetInput = await screen.findByLabelText('Service address');
    expect(screen.queryByText(/Pick your service/i)).not.toBeInTheDocument();

    fireEvent.change(streetInput, { target: { value: '500 Bay St' } });
    fireEvent.click(screen.getByRole('button', { name: /Find my best times/ }));
    const slotBtn = await screen.findByRole('button', { name: /^Choose 9:00 AM/ });

    const availCall = fetchMock.mock.calls.find(([url]) => String(url).includes('/booking/availability'));
    expect(availCall).toBeTruthy();
    const availUrl = new URL(String(availCall[0]), 'https://portal.test');
    expect(availUrl.searchParams.get('service_type')).toBe('cockroach_control');
    expect(availUrl.searchParams.get('duration_minutes')).toBe('45');

    fireEvent.click(slotBtn);
    fireEvent.click(screen.getByRole('button', { name: /Continue/ }));

    fireEvent.change(await screen.findByLabelText('First name'), { target: { value: 'Jordan' } });
    fireEvent.change(screen.getByLabelText('Last name'), { target: { value: 'Sample' } });
    fireEvent.change(screen.getByLabelText(/Phone/i), { target: { value: '9415550199' } });
    fireEvent.click(screen.getByRole('button', { name: /Confirm booking/i }));

    await screen.findByText(/WPC-1234/);
    const confirmCall = fetchMock.mock.calls.find(([url]) => String(url).includes('/booking/confirm'));
    expect(confirmCall).toBeTruthy();
    const confirmBody = JSON.parse(confirmCall[1].body);
    expect(confirmBody.service_id).toBe('cockroach_control');
    expect(confirmBody.service_type).toBe('Cockroach Treatment Service');
    expect(confirmBody.duration_minutes).toBe(45);
  });
});
