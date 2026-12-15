// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import FieldAiScoreboardTab from './FieldAiScoreboardTab';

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
            techFlags7d: 6,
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
            lawns: [{ customerId: 'cust-1', customerName: 'Alex Sample', address: '100 Example Ln, Sample City', currentGrass: 'st_augustine', grassSource: 'default', confirmedAsOf: '2026-12-01T12:00:00.000Z', latestPhotoUrl: null }],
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
    expect(screen.getByText(/Evening spot-check/i)).toBeInTheDocument();
    expect(screen.getByText(/Confirm active lawn grass types \(1 of 44 left\)/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Zoysia' }));
    await waitFor(() => expect(screen.getByText(/All active recurring lawns have owner-confirmed grass types/i)).toBeInTheDocument());
    expect(fetchMock).toHaveBeenCalledWith('/api/admin/field-ai/confirm-grass/cust-1', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ grassType: 'zoysia', confirmedAsOf: '2026-12-01T12:00:00.000Z' }),
    }));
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
});
