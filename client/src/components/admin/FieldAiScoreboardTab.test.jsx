// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { act, render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { _resetAdminReadCacheForTests } from '../../lib/adminReadCache';
import FieldAiScoreboardTab from './FieldAiScoreboardTab';

beforeEach(_resetAdminReadCacheForTests);

describe('FieldAiScoreboardTab', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    window.history.replaceState({}, '', '/admin/compliance?tab=field-ai');
  });

  afterEach(() => {
    cleanup();
  });

  it('renders 4-number scoreboard, evening spot-check, and confirms a lawn grass type in 1 tap', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      if (url === '/api/admin/field-ai/scoreboard') {
        return {
          ok: true,
          json: async () => ({
            asOfDate: '2027-01-15',
            closeUp: { usableVisits: 8, totalVisits: 10, ratePct: 80, targetPct: 70 },
            freeLawnCallbacks90d: 2,
            treeShrubLogged90d: 5,
            treeShrubTotal90d: 5,
            mattPaidStopsThisWeek: 34,
            mattTargetStopsPerWeek: 48,
            targetTechnician: { id: 'tech-1', name: 'Field Tech' },
            mattEveningSpotCheck: {
              active: true,
              endsOn: '2027-02-03',
              stops: [{ serviceId: 'svc-1', customerName: 'Alex Sample', techName: 'Field Tech', serviceType: 'Lawn Care', reasons: ['Curative fungicide or spot insecticide applied'] }],
            },
          }),
        };
      }
      if (url === '/api/admin/field-ai/unconfirmed-grass-lawns') {
        return {
          ok: true,
          json: async () => ({
            totalActiveLawns: 44,
            unconfirmedCount: 1,
            lawns: [{ customerId: 'cust-1', customerName: 'Alex Sample', address: '100 Example Ln, Sample City', currentGrass: 'st_augustine', grassSource: 'estimate', confirmedAsOf: '2026-12-01T12:00:00.000Z', latestPhotoUrl: null }],
          }),
        };
      }
      if (url === '/api/admin/field-ai/confirm-grass/cust-1') {
        return { ok: true, json: async () => ({ ok: true, customerId: 'cust-1', grassType: 'zoysia', grassSource: 'staff' }) };
      }
      throw new Error(`Unexpected fetch ${url}`);
    });

    render(<FieldAiScoreboardTab token="tok-admin" />);
    await waitFor(() => expect(screen.getByText('80%')).toBeInTheDocument());
    expect(screen.getByText('34 / 48')).toBeInTheDocument();
    // Dates read as dates, and the source of the grass type on file reads as words.
    expect(screen.getByText('Evening spot-check (through 2/3/2027)')).toBeInTheDocument();
    expect(screen.getByText(/Confirm active lawn grass types \(1 of 44 left\)/i)).toBeInTheDocument();
    expect(screen.getByText('Current: St. Augustine (from the estimate)')).toBeInTheDocument();
    expect(screen.getByText('8 of 10 stops. Target 70%')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Zoysia' }));
    await waitFor(() => expect(screen.queryByText(/Confirm active lawn grass types/)).not.toBeInTheDocument());
    expect(fetchMock).toHaveBeenCalledWith('/api/admin/field-ai/confirm-grass/cust-1', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ grassType: 'zoysia', confirmedAsOf: '2026-12-01T12:00:00.000Z' }),
    }));
  });

  it('reads again on return to the page, and an older read never brings back a confirmed lawn', async () => {
    const lawn = { customerId: 'cust-1', customerName: 'Alex Sample', address: '100 Example Ln', currentGrass: null, latestPhotoUrl: null };
    const other = { ...lawn, customerId: 'cust-2', customerName: 'Blake Sample' };
    const lists = { totalActiveLawns: 2, unconfirmedCount: 2, lawns: [lawn, other] };
    let hold = null;
    let reads = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      if (url.endsWith('/unconfirmed-grass-lawns')) {
        reads += 1;
        if (reads === 2) await new Promise((resolve) => { hold = resolve; });
        // The read under way when the lawn was confirmed still lists it; a newer one does not.
        const answer = reads > 2 ? { ...lists, unconfirmedCount: 1, lawns: [other] } : lists;
        return { ok: true, json: async () => answer };
      }
      if (url.endsWith('/scoreboard')) return { ok: true, json: async () => ({ asOfDate: '2027-01-15', closeUp: {} }) };
      return { ok: true, json: async () => ({ ok: true }) };
    });
    render(<FieldAiScoreboardTab token="tok-admin" />);
    await screen.findByText('Alex Sample');
    expect(screen.queryByRole('button', { name: 'Refresh' })).not.toBeInTheDocument();
    fireEvent.focus(window);
    await waitFor(() => expect(reads).toBe(2));
    fireEvent.click(screen.getAllByRole('button', { name: 'Zoysia' })[0]);
    await waitFor(() => expect(screen.queryByText('Alex Sample')).not.toBeInTheDocument());
    await act(async () => hold());
    expect(screen.queryByText('Alex Sample')).not.toBeInTheDocument();
    expect(screen.getByText('Blake Sample')).toBeInTheDocument();
  });

  it('loads signed flag photo card when flagPhoto query param is present', async () => {
    const flagId = '66666666-6666-4666-8666-666666666666';
    window.history.replaceState({}, '', `/admin/compliance?tab=field-ai&flagPhoto=${flagId}`);
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      if (url === `/api/admin/field-ai/flag-photo/${flagId}`) {
        return { ok: true, json: async () => ({ ok: true, flagId, label: 'Unpaid recheck', note: 'Corner thinning', serviceId: 'svc-1', serviceDate: '2027-01-14', url: 'https://signed.example/flag.jpg' }) };
      }
      if (url === '/api/admin/field-ai/scoreboard') {
        return { ok: true, json: async () => ({ asOfDate: '2027-01-15', closeUp: {}, mattEveningSpotCheck: { active: false, stops: [] } }) };
      }
      return { ok: true, json: async () => ({ totalActiveLawns: 0, unconfirmedCount: 0, lawns: [] }) };
    });
    render(<FieldAiScoreboardTab token="tok-admin" />);
    await waitFor(() => expect(screen.getByText(/Field flag photo · Unpaid recheck/i)).toBeInTheDocument());
    expect(screen.getByRole('link', { name: /Open flagged visit/i })).toHaveAttribute('href', '/admin/schedule?date=2027-01-14&appointment=svc-1');
  });

  const emptyBoard = { asOfDate: '2027-01-15', closeUp: {}, targetTechnician: null, mattEveningSpotCheck: { active: false, stops: [] } };
  const oneLawn = { totalActiveLawns: 3, unconfirmedCount: 1, lawns: [{ customerId: 'cust-1', customerName: 'Alex Sample', address: '100 Example Ln', currentGrass: null, grassSource: 'default', confirmedAsOf: null, latestPhotoUrl: null }] };

  it('a failed load says so and offers Try again, which loads the tab', async () => {
    let attempt = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      if (url === '/api/admin/field-ai/scoreboard') {
        attempt += 1;
        return attempt === 1 ? { ok: false, status: 503, json: async () => ({}) } : { ok: true, json: async () => emptyBoard };
      }
      return { ok: true, json: async () => ({ totalActiveLawns: 0, unconfirmedCount: 0, lawns: [] }) };
    });
    render(<FieldAiScoreboardTab token="tok-admin" />);
    expect(await screen.findByText("Couldn't load Field AI: The server had a problem. Try again.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Free lawn callbacks (90 days)')).toBeInTheDocument();
    expect(screen.queryByText(/Couldn't load Field AI/)).not.toBeInTheDocument();
  });

  it('with no field technician leaves out the stops tile and shows no flag count or spot check', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => (
      { ok: true, json: async () => (url === '/api/admin/field-ai/scoreboard' ? emptyBoard : { totalActiveLawns: 0, unconfirmedCount: 0, lawns: [] }) }
    ));
    render(<FieldAiScoreboardTab token="tok-admin" />);
    expect(await screen.findByText('Free lawn callbacks (90 days)')).toBeInTheDocument();
    expect(screen.queryByText(/paid stops/)).not.toBeInTheDocument();
    expect(screen.queryByText(/field flags/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Evening spot-check/i)).not.toBeInTheDocument();
  });

  it('keeps the address-changed reason on screen after the list reloads, and shows the server reason for a refused save', async () => {
    let answerWith = { ok: false, status: 409, json: async () => ({ error: 'The address changed since this list loaded.' }) };
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      if (url === '/api/admin/field-ai/scoreboard') return { ok: true, json: async () => emptyBoard };
      if (url === '/api/admin/field-ai/unconfirmed-grass-lawns') return { ok: true, json: async () => oneLawn };
      return answerWith;
    });
    render(<FieldAiScoreboardTab token="tok-admin" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Zoysia' }));
    expect(await screen.findByText('The address changed since this list loaded.')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Zoysia' })).toBeEnabled());
    expect(screen.getByText('The address changed since this list loaded.')).toBeInTheDocument();

    answerWith = { ok: false, status: 400, json: async () => ({ error: 'grassType is not a lawn grass' }) };
    fireEvent.click(screen.getByRole('button', { name: 'Zoysia' }));
    expect(await screen.findByText("Couldn't save the grass type: grassType is not a lawn grass")).toBeInTheDocument();
  });
});
