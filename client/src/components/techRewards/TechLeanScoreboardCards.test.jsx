// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TechFieldWinCard } from './TechLeanScoreboardCards';
import { adminFetch } from '../../lib/adminFetch';

vi.mock('../../lib/adminFetch', () => ({ adminFetch: vi.fn() }));

const LEAN_V3 = {
  fieldPaused: false,
  dailyRings: {
    date: '2027-07-16',
    clockStatus: 'paused_clocked_out',
    pausedAtClockOut: true,
    perfectDay: false,
    route: { done: 8, target: 9, pct: 89, cancelledExemptCount: 2 },
    quality: { done: 8, target: 8, pct: 100, status: 'measured' },
    care: { done: 8, target: 8, pct: 100, status: 'measured' },
  },
  weeklyPace: {
    weekStart: '2027-07-12',
    weekEnd: '2027-07-18',
    configured: true,
    shiftsWorked: 5,
    barShifts: 4,
    fourDayBarProtected: true,
    pacePct: 112,
    paceBand: 'above_bar',
    aboveBar: true,
  },
  salesLadder: {
    gateEnabled: false,
    hasLadderEvents: true,
    pilotEndDate: '2099-12-31',
    pilotActive: true,
    activePlans90d: 7,
    earlyCancels90d: 1,
    exemptCancels90d: 1,
    effectivePlans90d: 7,
    tier: 'pro',
    tierLabel: 'Pro',
    tierRateBps: 1000,
    effectiveRateBps: 500,
    nextTier: 'closer',
    nextTierLabel: 'Closer',
    nextTierRateBps: 1250,
    plansToNextTier: 5,
    prepayAwaitingVisit2Cents: 6000,
    pendingRefundOffsetCents: 1500,
    qualityGateMinScore: 80,
    qualityGateMet: false,
    currentMonthScore: 91,
  },
  fridayPay: {
    routeOpen: false,
    latestCheck: {
      weekStart: '2027-07-05',
      payDate: '2027-07-16',
      grossCents: 145000,
      regularPayCents: 96000,
      overtimePayCents: 12000,
      commissionCents: 21000,
      reviewBonusCents: 6000,
      productionShareCents: 10000,
      techRewardsCents: 0,
      netCents: 118500,
    },
    ownSoldPlanLines: [
      {
        id: 'entry-1',
        paymentOn: '2027-07-14',
        acceptedOn: '2027-07-10',
        planLabel: 'Pest plan',
        rateBps: 750,
        countedCents: 15000,
        commissionCents: 1125,
        refundCountedCents: 0,
        status: 'paid',
      },
    ],
  },
};

beforeEach(() => adminFetch.mockReset());
afterEach(cleanup);

describe("Today's win card", () => {
  it('omits the Today link during field activity or an unknown activity state', () => {
    for (const fieldPaused of [true, undefined]) {
      const { container } = render(<MemoryRouter><TechFieldWinCard leanV3={{ ...LEAN_V3, fieldPaused }} /></MemoryRouter>);
      expect(container).toBeEmptyDOMElement();
    }
  });

  it('renders compact Today Win Card with strictly zero dollar amounts (plan-count privacy)', () => {
    const { container } = render(
      <MemoryRouter>
        <TechFieldWinCard leanV3={LEAN_V3} />
      </MemoryRouter>,
    );
    expect(screen.getByLabelText("Today's win card")).toBeInTheDocument();
    expect(container.textContent).not.toMatch(/5%|preview|to Closer/i);
    expect(screen.getByRole('link', { name: 'Full scoreboard' })).toHaveAttribute('href', '/admin/dispatch?tab=scoreboard');
    expect(container.textContent).not.toMatch(/\$/);
  });

});
