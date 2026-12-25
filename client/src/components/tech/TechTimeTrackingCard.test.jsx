// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import TechTimeTrackingCard from './TechTimeTrackingCard';

function response(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: vi.fn(async () => body),
  };
}

describe('TechTimeTrackingCard', () => {
  beforeEach(() => {
    localStorage.setItem('waves_admin_token', 'tech-token');
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
    vi.unstubAllGlobals();
  });

  it('does not expose clock actions when status cannot be verified', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => response(503, { error: 'Time clock unavailable' })));

    render(<TechTimeTrackingCard nextStop={{ id: 'visit-1', status: 'on_site' }} />);

    expect(await screen.findByRole('alert')).toHaveTextContent('Time clock unavailable');
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Clock in' })).not.toBeInTheDocument();
  });

  const status = (over = {}) => ({
    clockedIn: false, onBreak: false, currentJob: null, todaySummary: { shiftMinutes: 0, jobCount: 0 },
    truckTracksMe: true, truckClockOutActive: true, ...over,
  });
  const show = (bodies, stopStatus = 'confirmed') => {
    const fetchMock = vi.fn();
    bodies.forEach((body) => fetchMock.mockResolvedValueOnce(response(200, body)));
    vi.stubGlobal('fetch', fetchMock);
    render(<TechTimeTrackingCard nextStop={{ id: 'visit-1', status: stopStatus, customerName: 'River Home' }} />);
  };
  const clockButton = () => screen.queryByRole('button', { name: /^Clock (in|out)$/ })?.textContent;

  it.each([
    ['no truck, not on shift: Clock in', { truckTracksMe: false }, 'Not on shift yet', /No truck GPS yet. Clock in when you start work/, 'Clock in'],
    ['no truck, on shift: Clock out', { truckTracksMe: false, clockedIn: true }, 'On shift', /Clock out when your work day is done/, 'Clock out'],
    ['truck, not on shift: GPS does it', {}, 'Not on shift yet', /starts your shift at your first stop/, undefined],
    ['truck, at a stop with no shift: Clock in', {}, 'Not on shift yet', /You are at your stop. Tap Clock in/, 'Clock in', 'on_site'],
    ['truck, a stop left after clock-out: Clock in', { todaySummary: { shiftMinutes: 300, jobCount: 4 } }, 'Clocked out', /Clock in again before your next stop/, 'Clock in'],
    ['truck, on shift: GPS ends it', { clockedIn: true }, 'On shift', /ends it after your last stop/, undefined, 'on_site'],
    ['truck, on shift, automatic clock-out off: Clock out', { clockedIn: true, truckClockOutActive: false }, 'On shift', /Clock out when your work day is done/, 'Clock out'],
  ])('%s', async (_, over, line, note, button, stopStatus) => {
    show([status(over)], stopStatus);
    expect(await screen.findByText(line)).toBeInTheDocument();
    expect(screen.getByText(note)).toBeInTheDocument();
    expect(clockButton()).toBe(button);
  });

  // A ride-along day has no stop of its own.
  it.each([
    ['on shift', { clockedIn: true }, 'On shift', 'Clock out when your work day is done.', 'Clock out'],
    ['after clock-out', { todaySummary: { shiftMinutes: 240, jobCount: 0 } }, 'Shift ended', 'Clock in again if you go back to work.', 'Clock in'],
  ])('no truck and no stop, %s', async (_, over, line, note, button) => {
    vi.stubGlobal('fetch', vi.fn(async () => response(200, status({ truckTracksMe: false, ...over }))));
    render(<TechTimeTrackingCard nextStop={null} />);
    expect(await screen.findByText(line)).toBeInTheDocument();
    expect(screen.getByText(note)).toBeInTheDocument();
    expect(clockButton()).toBe(button);
  });

  // GPS closes a shift only after a completed visit: a shop day would never end by itself.
  it.each([
    ['a visit done today: GPS ends it', true, /ends it after your last stop/, undefined],
    ['no visit done (shop or supplier day): Clock out', false, 'Clock out when your work day is done.', 'Clock out'],
  ])('truck, on shift, no stop left, %s', async (_, visitDone, note, button) => {
    vi.stubGlobal('fetch', vi.fn(async () => response(200, status({ clockedIn: true }))));
    render(<TechTimeTrackingCard nextStop={null} visitDone={visitDone} />);
    expect(await screen.findByText(note)).toBeInTheDocument();
    expect(clockButton()).toBe(button);
  });

  it('shows no button once the shift has ended and no stop is left', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => response(200, status({ todaySummary: { shiftMinutes: 438, jobCount: 4 } }))));
    render(<TechTimeTrackingCard nextStop={null} />);
    expect(await screen.findByText('Shift ended')).toBeInTheDocument();
    expect(clockButton()).toBeUndefined();
  });

  it('keeps the clock by hand inside My hours for a technician the truck tracks', async () => {
    show([status()]);
    await screen.findByText('Not on shift yet');
    fireEvent.click(screen.getByRole('button', { name: 'My hours' }));
    expect(await screen.findByText(/Did GPS miss work time/)).toBeInTheDocument();
    expect(clockButton()).toBe('Clock in');
  });

  it('omits unused Start break and Start job controls when clocked in, while allowing active legacy timers to end', async () => {
    const onShift = (over) => status({ clockedIn: true, truckTracksMe: false, ...over });
    show([onShift(), onShift({ onBreak: true }), onShift({ currentJob: { id: 'j-1', jobId: 'visit-1' } })], 'on_site');

    expect(await screen.findByRole('button', { name: 'Clock out' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Start break' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Start job/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Mark on site/i })).not.toBeInTheDocument();

    window.dispatchEvent(new Event('focus'));
    expect(await screen.findByRole('button', { name: 'End break' })).toBeInTheDocument();

    window.dispatchEvent(new Event('focus'));
    expect(await screen.findByRole('button', { name: 'End River Home' })).toBeInTheDocument();
  });

  it('reloads its status when the window regains focus', async () => {
    let clockedIn = false;
    const fetchMock = vi.fn(async () => response(200, { clockedIn, onBreak: false, currentJob: null, todaySummary: { shiftMinutes: 0, jobCount: 0 } }));
    vi.stubGlobal('fetch', fetchMock);
    render(<TechTimeTrackingCard nextStop={{ id: 'visit-1', status: 'on_site' }} />);
    expect(await screen.findByRole('button', { name: 'Clock in' })).toBeInTheDocument();
    clockedIn = true;
    window.dispatchEvent(new Event('focus'));
    expect(await screen.findByRole('button', { name: 'Clock out' })).toBeInTheDocument();
  });

  it('only the newest status read lands: an older read arriving last never puts back the old controls', async () => {
    const pending = [];
    vi.stubGlobal('fetch', vi.fn(() => new Promise((r) => pending.push(r))));
    render(<TechTimeTrackingCard nextStop={{ id: 'visit-1', status: 'on_site' }} />);
    window.dispatchEvent(new Event('focus'));
    const body = (clockedIn) => response(200, { clockedIn, onBreak: false, currentJob: null, todaySummary: { shiftMinutes: 0, jobCount: 0 } });
    // the newer read (after the timer started) answers first, the older one last
    pending[1](body(true));
    expect(await screen.findByRole('button', { name: 'Clock out' })).toBeInTheDocument();
    pending[0](body(false));
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.getByRole('button', { name: 'Clock out' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Clock in' })).not.toBeInTheDocument();
  });

  it('a read that began before a punch no longer counts, also when it fails', async () => {
    const fails = [];
    vi.stubGlobal('fetch', vi.fn(async () => response(200, status({ truckTracksMe: false }))));
    render(<TechTimeTrackingCard nextStop={{ id: 'visit-1', status: 'on_site' }} />);
    const button = await screen.findByRole('button', { name: 'Clock in' });
    fetch.mockImplementation(() => new Promise((_, reject) => { fails.push(reject); }));
    window.dispatchEvent(new Event('focus'));
    fireEvent.click(button);
    await act(async () => fails[0](new TypeError('No answer from Waves.')));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  describe('no unpaid lunch', () => {
    const clockedInStatus = (extra = {}) => ({
      clockedIn: true,
      onBreak: false,
      currentJob: null,
      todaySummary: { shiftMinutes: 120, jobCount: 0 },
      ...extra,
    });

    it('shows no lunch control or lunch wording', async () => {
      vi.stubGlobal('fetch', vi.fn(async () => response(200, clockedInStatus())));
      render(<TechTimeTrackingCard nextStop={null} />);
      expect(await screen.findByRole('button', { name: 'Clock out' })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /no lunch/i })).not.toBeInTheDocument();
      expect(screen.queryByText(/lunch/i)).not.toBeInTheDocument();
    });
  });
});
