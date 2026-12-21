// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DailyRingsStrip,
  FridayPayCard,
  SalesLadderCard,
  TechFieldWinCard,
  TechFieldWinCardSlot,
  WeeklyPaceCard,
} from './TechLeanScoreboardCards';
import { adminFetch } from '../../lib/adminFetch';

vi.mock('../../lib/adminFetch', () => ({ adminFetch: vi.fn() }));

const LEAN_V3 = {
  fieldPaused: false,
  dailyRings: {
    date: '2027-07-16',
    clockStatus: 'paused_clocked_out',
    pausedAtClockOut: true,
    drivingNow: false,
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

describe('Lean Scoreboard v3 UI cards', () => {
  it('renders 3 daily rings with clock-out pause and day-of cancel exemption', () => {
    render(<DailyRingsStrip dailyRings={LEAN_V3.dailyRings} />);
    expect(screen.getByText('Paused at clock-out')).toBeInTheDocument();
    expect(screen.getByText(/off-duty time is yours/i)).toBeInTheDocument();
    expect(screen.getByText('2 cancel exempt')).toBeInTheDocument();
    expect(screen.getByRole('img', { name: /Route ring: 8 of 9/i })).toBeInTheDocument();
    expect(screen.getByRole('img', { name: /On time ring: 8 of 8/i })).toBeInTheDocument();
    expect(screen.getByRole('img', { name: /Reports ring: 8 of 8/i })).toBeInTheDocument();
  });

  it('renders Planned-Week Pace Bar with 4-shift protection and zero dollar prices', () => {
    const { container } = render(<WeeklyPaceCard weeklyPace={LEAN_V3.weeklyPace} />);
    expect(screen.getByText('4-shift bar protected')).toBeInTheDocument();
    expect(screen.getByText('Above bar')).toBeInTheDocument();
    expect(screen.getByText(/112% of weekly pace bar/i)).toBeInTheDocument();
    expect(container.textContent).not.toMatch(/\$/);
  });

  it('renders Dynamic Sales Ladder with shadow live rate, rolling 90d counts, early-cancel guard, 80+ quality floor, and prepay/refund notes', () => {
    render(<SalesLadderCard salesLadder={LEAN_V3.salesLadder} />);
    expect(screen.getByText(/Shadow preview · 5% live/i)).toBeInTheDocument();
    expect(screen.getByText(/7 effective plans \(7 active, 1 early cancel excluded, 1 move\/sale exempt\)/i)).toBeInTheDocument();
    expect(screen.getByText(/5 more recurring plans to Closer \(12\.5%\)/i)).toBeInTheDocument();
    expect(screen.getByText(/Builder · 7\.5%/i)).toBeInTheDocument();
    expect(screen.getByText(/Prior month scored below 80/i)).toBeInTheDocument();
    expect(screen.getByText(/Annual prepay awaiting Visit #2: \$60\.00/i)).toBeInTheDocument();
    expect(screen.getByText(/Refund offset carried to future origination commissions only: \$15\.00/i)).toBeInTheDocument();
  });

  it('renders Paid-to-the-Cent Friday paycheck and own sold-plan proof with zero customer PII', () => {
    const { container } = render(<FridayPayCard fridayPay={LEAN_V3.fridayPay} />);
    expect(screen.getByText('$1,185.00')).toBeInTheDocument();
    expect(screen.getByText('Gross $1,450.00')).toBeInTheDocument();
    const proof = screen.getByRole('table', { name: 'Sold-plan commission proof' });
    expect(within(proof).getByText('Pest plan')).toBeInTheDocument();
    expect(within(proof).getByText('7.5%')).toBeInTheDocument();
    expect(within(proof).getByText('$150.00')).toBeInTheDocument();
    expect(within(proof).getByText('$11.25')).toBeInTheDocument();
    expect(container.textContent).not.toMatch(/customer name|address|@/i);
  });

  it('keeps customer prices out of the personal view even for an old response', () => {
    render(<FridayPayCard fridayPay={LEAN_V3.fridayPay} personal />);
    expect(screen.getByText(/Pest plan · 7.5% locked/)).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/\$150\.00|\$11\.25|Basis/);
    expect(screen.getByText('$1,185.00')).toBeInTheDocument();
  });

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
    expect(screen.getByRole('link', { name: 'Full scoreboard' })).toHaveAttribute('href', '/admin/timetracking?tab=scoreboard');
    expect(container.textContent).not.toMatch(/\$/);
  });

  it('TechFieldWinCardSlot fails closed when scoreboard gate is off and never fetches the board', async () => {
    adminFetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ available: false }) });
    const { container } = render(
      <MemoryRouter>
        <TechFieldWinCardSlot />
      </MemoryRouter>,
    );
    await waitFor(() => expect(adminFetch).toHaveBeenCalledWith('/tech/rewards-scoreboard/availability', expect.anything()));
    expect(adminFetch).toHaveBeenCalledTimes(1);
    expect(container).toBeEmptyDOMElement();
  });

  it('TechFieldWinCardSlot refreshes immediately when waves:time-clock-changed fires', async () => {
    let boardCalls = 0;
    adminFetch.mockImplementation((path) => {
      if (path === '/tech/rewards-scoreboard/availability') return Promise.resolve({ ok: true, status: 200, json: async () => ({ available: true }) });
      boardCalls += 1;
      const clockStatus = boardCalls === 1 ? 'clocked_in' : 'paused_clocked_out';
      return Promise.resolve({
        ok: true, status: 200,
        json: async () => ({
          scoreboard: { leanV3: { ...LEAN_V3, dailyRings: { ...LEAN_V3.dailyRings, clockStatus, pausedAtClockOut: clockStatus === 'paused_clocked_out' } } },
        }),
      });
    });
    render(<MemoryRouter><TechFieldWinCardSlot /></MemoryRouter>);
    expect(await screen.findByText(/My scoreboard · On shift/i)).toBeInTheDocument();
    window.dispatchEvent(new CustomEvent('waves:time-clock-changed'));
    expect(await screen.findByText(/My scoreboard · Paused at clock-out/i)).toBeInTheDocument();
    expect(boardCalls).toBe(2);
  });
});
