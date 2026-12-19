// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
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

  it('omits unused Start break and Start job controls when clocked in, while allowing active legacy timers to end', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(response(200, {
        clockedIn: true,
        onBreak: false,
        currentJob: null,
        todaySummary: { shiftMinutes: 42, jobCount: 0 },
        truckClockInActive: true,
      }))
      .mockResolvedValueOnce(response(200, {
        clockedIn: true,
        onBreak: true,
        currentJob: null,
        todaySummary: { shiftMinutes: 42, jobCount: 0 },
        truckClockInActive: true,
      }))
      .mockResolvedValueOnce(response(200, {
        clockedIn: true,
        onBreak: false,
        currentJob: { id: 'j-1', jobId: 'visit-1' },
        todaySummary: { shiftMinutes: 42, jobCount: 1 },
        truckClockInActive: true,
        truckClockOutActive: true,
      }));
    vi.stubGlobal('fetch', fetchMock);

    render(<TechTimeTrackingCard nextStop={{ id: 'visit-1', status: 'on_site', customerName: 'River Home' }} />);

    expect(await screen.findByRole('button', { name: 'Clock out' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Start break' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Start job/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Mark on site/i })).not.toBeInTheDocument();
    expect(screen.getByText(/Truck GPS clocks you in at your first stop/)).toBeInTheDocument();
    expect(screen.queryByText(/handles normal route shifts/)).not.toBeInTheDocument();

    window.dispatchEvent(new Event('focus'));
    expect(await screen.findByRole('button', { name: 'End break' })).toBeInTheDocument();

    window.dispatchEvent(new Event('focus'));
    expect(await screen.findByRole('button', { name: 'End River Home' })).toBeInTheDocument();
    expect(screen.getByText(/Truck GPS handles normal route shifts/)).toBeInTheDocument();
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
