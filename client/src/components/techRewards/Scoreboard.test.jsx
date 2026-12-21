// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Scoreboard, { ScoreboardPreview } from './Scoreboard';
import useTechScoreboardAvailability from '../../hooks/useTechScoreboardAvailability';
import { adminFetch } from '../../lib/adminFetch';

vi.mock('../../lib/adminFetch', () => ({ adminFetch: vi.fn() }));
vi.mock('./YearStatement', () => ({ default: ({ path }) => <div data-testid="year-statement">{path}</div> }));

const reply = (body, ok = true, status = ok ? 200 : 400) => Promise.resolve({ ok, status, json: async () => body });

const BOARD_V2 = {
  version: 2,
  technician: { id: 'tech-1', name: 'Sample Alpha' },
  asOf: '2027-07-20',
  month: '2027-07',
  monthLabel: 'Jul 2027',
  isCurrentMonth: true,
  availableMonths: [
    { value: '2027-07', label: 'Jul 2027' },
    { value: '2027-06', label: 'Jun 2027' },
  ],
  monthly: {
    status: 'in_progress',
    complete: true,
    score: 92.5,
    uncappedScore: 92.5,
    tier: 'gold',
    safetyCapped: false,
    parts: [
      { key: 'callbacks', label: 'Return visits', target: '2 or fewer per 100 visits (3-month rolling)', weight: 25, status: 'scored', score: 100, detail: '1 return visit across 60 completed visits (3-month rolling).' },
      { key: 'arrival', label: 'Arrival on time', target: 'First stop on time + 95% inside 2-hour window', weight: 20, status: 'scored', score: 95, detail: 'First stop on time 19/20 days; 57/60 stops inside the 2-hour window.' },
      { key: 'productUse', label: 'Product use in line', target: 'SiteOne buys within 15% of protocol (3-month rolling)', weight: 20, status: 'owner_missing', score: 100, detail: 'Full points awarded — waiting on office data.' },
      { key: 'truck', label: 'Truck clean & complete', target: '7 payday truck photos clean and complete', weight: 15, status: 'low_volume', score: null, detail: 'Re-weighted across other parts (low volume).' },
      { key: 'closeout', label: 'Visit closed in 2 hours', target: 'Report, photos and products logged within 2 hours (97%)', weight: 10, status: 'scored', score: 100, detail: '59/60 visits closed within 2 hours.' },
      { key: 'reviews', label: 'Reviews', target: '4+ confirmed Google reviews in the month (2–3 = half)', weight: 10, status: 'scored', score: 100, detail: '8 confirmed Google reviews this month.' },
    ],
  },
  streak: {
    consecutiveGoldPrior: 2,
    currentGoldStreak: 3,
    streakBonusUnlocked: true,
    chips: [
      { month: '2027-02', label: 'Feb', status: 'closed', score: 85, tier: 'silver' },
      { month: '2027-03', label: 'Mar', status: 'closed', score: 88, tier: 'silver' },
      { month: '2027-04', label: 'Apr', status: 'closed', score: 89, tier: 'silver' },
      { month: '2027-05', label: 'May', status: 'closed', score: 91, tier: 'gold' },
      { month: '2027-06', label: 'Jun', status: 'closed', score: 93, tier: 'gold' },
      { month: '2027-07', label: 'Jul', status: 'in_progress', score: 92.5, tier: 'gold' },
    ],
  },
  reviews: {
    count: 8,
    countedCount: 8,
    paidCount: 4,
    earnedCents: 16000,
    baseRateCents: 1500,
    stepThresholdCount: 8,
    stepAmountCents: 2000,
    stepReached: true,
    monthlyCapCount: 15,
    latestReview: { earnedDate: '2027-07-18', amountCents: 2000, overCap: false, status: 'earned' },
    recent: [{ earnedDate: '2027-07-18', amountCents: 2000, overCap: false, status: 'earned' }],
  },
  moneyThisMonth: {
    monthlyBonusCents: 30000,
    monthlyBonusPaid: false,
    monthlyBonusPayDate: '2027-08-06',
    reviewBonusCents: 16000,
    totalCents: 46000,
  },
  busySeason: {
    eligible: true,
    year: 2027,
    start: '2027-03-01',
    end: '2027-08-31',
    payDate: '2027-09-24',
    status: 'running',
    goldMonths: 5,
    requiredGoldMonths: 5,
    scoredMonths: 5,
    averageScore: 92,
    qualified: true,
    prizeCents: 50000,
    altPaidDaysOff: 2,
    choice: 'cash',
    paidCents: null,
    months: [
      { month: '2027-03', label: 'Mar', status: 'closed', score: 91, tier: 'gold' },
      { month: '2027-04', label: 'Apr', status: 'closed', score: 90, tier: 'gold' },
      { month: '2027-05', label: 'May', status: 'closed', score: 92, tier: 'gold' },
      { month: '2027-06', label: 'Jun', status: 'closed', score: 93, tier: 'gold' },
      { month: '2027-07', label: 'Jul', status: 'in_progress', score: 92.5, tier: 'gold' },
      { month: '2027-08', label: 'Aug', status: 'upcoming', score: null, tier: null },
    ],
  },
  stayBonus: { years: 1, amountCents: 150000, dueDate: '2028-01-12', status: 'upcoming', settledYears: [] },
  commission: { year: 2027, yearToDateCents: 30000, paidCents: 20000, unpaidCents: 10000, recordedThrough: { weekEnd: '2027-07-11' } },
};

const EMPTY_WAITING = { asOf: '2027-07-20', totalCount: 0, truckPhotoChecks: [], topPrizeChoices: [], missingHireDates: [] };

beforeEach(() => { adminFetch.mockReset(); });
afterEach(cleanup);

async function showBoard(board) {
  adminFetch.mockImplementation(() => reply({ scoreboard: board }));
  render(<Scoreboard />);
  await screen.findByLabelText(`Scoreboard for ${board.technician.name}`);
}

const press = name => fireEvent.click(screen.getByRole('button', { name }));
const reveal = () => press('Show my amounts');

describe('Personal scoreboard', () => {
  it('shows progress without promising unsigned rewards or inventing a plan count', async () => {
    await showBoard({ ...BOARD_V2,
      moneyThisMonth: { ...BOARD_V2.moneyThisMonth, planPending: true, monthlyBonusEligible: false,
        monthlyBonusCents: 0, monthlyBonusPayDate: null, totalCents: 16000 },
      busySeason: { ...BOARD_V2.busySeason, planPending: true, eligible: false, qualified: false,
        prizeCents: 0, altPaidDaysOff: 0, choice: null, payDate: null },
      leanV3: { salesLadder: { hasLadderEvents: false, effectivePlans90d: 0, tierLabel: 'Starter',
        plansToNextTier: 5, nextTierLabel: 'Builder', effectiveRateBps: 1000 } },
    });
    expect(screen.getByText('2 straight Gold months')).toBeInTheDocument();
    expect(screen.getByText('Awaiting verified plans')).toBeInTheDocument();
    press('Sales');
    expect(screen.getByText(/Plan progress will appear/)).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/0 qualifying plans|5 plans to Builder/);
    press('Bonuses');
    expect(screen.getByText(/signed rewards plan/i)).toBeInTheDocument();
    expect(screen.getByText('5 / 6 Gold')).toBeInTheDocument();
    reveal();
    expect(screen.getByText('Pending')).toBeInTheDocument();
    expect(screen.getByText('Signed rewards plan pending')).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/\$500|Jan 2027|Mar 2027|Qualified!/);
    expect(screen.getAllByText('$300.00')).toHaveLength(1);
    expect(document.body.textContent).toContain('Commission recorded, 2027$300.00');
    expect(document.body.textContent).toContain('$160.00');
  });

  it.each([[false, true], [true, false], [false, false]])('keeps inactive sales tiers separate from earnings (%s / %s)', async (gateEnabled, pilotActive) => {
    await showBoard({ ...BOARD_V2, leanV3: { salesLadder: {
      gateEnabled, pilotActive, effectivePlans90d: 11, tierLabel: 'Builder', effectiveRateBps: 1000,
      plansToNextTier: 1, nextTierLabel: 'Closer', qualityGateMet: true,
    } } });
    expect(screen.getByText('2 straight Gold months')).toBeInTheDocument();
    press('Sales');
    expect(screen.getByText('Pilot off')).toBeInTheDocument();
    expect(screen.getByText('1 plan to Closer')).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/\$|13% active|20% active|unlocked/i);
    reveal();
    expect(screen.getByText(/\$200.00 paid/)).toBeInTheDocument();
    press('Reviews');
    expect(document.body.textContent).not.toMatch(/\$/);
    expect(screen.getByText('Google reviews pay separately and do not change your monthly quality score.')).toBeInTheDocument();
    reveal();
    fireEvent.blur(window);
    expect(document.body.textContent).not.toMatch(/\$/);
  });

  it('uses the effective rate when quality limits an active pilot, even at the top plan tier', async () => {
    await showBoard({ ...BOARD_V2, leanV3: { salesLadder: {
      gateEnabled: true, pilotActive: true, tier: 'top_producer', tierLabel: 'Top Producer',
      effectivePlans90d: 24, effectiveRateBps: 1000, qualityGateMet: false, qualityGateMinScore: 80,
    } } });
    press('Sales');
    expect(screen.getByText('Pilot active')).toBeInTheDocument();
    expect(screen.getByText(/Base rate applies. Prior-month quality needs 80 points/)).toBeInTheDocument();
    expect(screen.getByText('Highest plan tier')).toBeInTheDocument();
    expect(screen.getAllByText('10%')).toHaveLength(2);
  });

  it('shows no invented score or review step when no measurement or step is available', async () => {
    await showBoard({ ...BOARD_V2, monthly: { ...BOARD_V2.monthly, complete: false, score: null, tier: 'none' },
      reviews: { ...BOARD_V2.reviews, stepThresholdCount: null, stepAmountCents: null, stepReached: false } });
    expect(screen.getByRole('img', { name: 'Monthly score not yet available' })).toBeInTheDocument();
    press('Reviews');
    expect(document.body.textContent).not.toMatch(/null|undefined|higher rate|rate changes/i);
  });

  it.each([['clocked_in', false, true], ['clocked_in', true, false], ['off_duty', false, false]])(
    'limits milestone animation to a parked shift (%s, driving %s)', async (clockStatus, drivingNow, visible) => {
      await showBoard({ ...BOARD_V2, leanV3: { dailyRings: { clockStatus, drivingNow } },
        reviews: { ...BOARD_V2.reviews, count: 17, countedCount: 15 } });
      expect(Boolean(screen.queryByText('Review milestone reached'))).toBe(visible);
      press('Reviews');
      expect(screen.getByText(/Monthly cap reached/)).toBeInTheDocument();
      expect(document.body.textContent).not.toMatch(/\$/);
    });

  it('hides private amounts again after ten seconds', async () => {
    await showBoard(BOARD_V2);
    press('Bonuses');
    vi.useFakeTimers();
    try {
      reveal();
      expect(screen.getByTestId('year-statement')).toBeInTheDocument();
      await vi.advanceTimersByTimeAsync(10000);
      await vi.waitFor(() => expect(screen.queryByTestId('year-statement')).not.toBeInTheDocument());
      expect(document.body.textContent).not.toMatch(/\$/);
    } finally { vi.useRealTimers(); }
  });
  it('renders month score ring, tier, money earned this month, instant review notice, 6 parts, streak chips, busy-season top prize, and flat stay bonus', async () => {
    await showBoard(BOARD_V2);
    expect(adminFetch.mock.calls.map(c => c[0])).toEqual(['/tech/rewards-scoreboard']);
    expect(screen.getByRole('img', { name: /Monthly score 92\.5 out of 100, Gold/i })).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/\$/);
    expect(screen.queryByTestId('year-statement')).not.toBeInTheDocument();
    press('Reviews');
    reveal();
    expect(screen.getByText(/Latest review landed on Jul 18, 2027 — \+\$20\.00/)).toBeInTheDocument();
    press('Bonuses');
    reveal();
    expect(screen.getByText('$460.00')).toBeInTheDocument(); // $300 + $160
    expect(screen.getAllByText('$300.00').length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText('$160.00')).toBeInTheDocument();
    expect(screen.getByText('5 / 6 Gold')).toBeInTheDocument();
    expect(screen.getByText('$1,500.00 on Jan 12, 2028')).toBeInTheDocument();
    expect(screen.getByTestId('year-statement')).toHaveTextContent(/^\/tech\/rewards-scoreboard\/year-statement$/);
    press('Overview');
    press('See my six scores');
    const parts = screen.getByRole('table', { name: 'Score parts' });
    expect(within(parts).getByText('Return visits')).toBeInTheDocument();
    expect(within(parts).getByText('Arrival on time')).toBeInTheDocument();
    expect(within(parts).getByText('Product use in line')).toBeInTheDocument();
    expect(within(parts).getByText('Truck clean & complete')).toBeInTheDocument();
    expect(within(parts).getByText('Visit closed in 2 hours')).toBeInTheDocument();
    expect(within(parts).getByText('Reviews')).toBeInTheDocument();
    expect(within(parts).getByText('Full points (waiting on office)')).toBeInTheDocument();
    expect(within(parts).getByText('Re-weighted (low volume)')).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/owner rating/i);

    expect(document.body.textContent).not.toMatch(/unlocked|\$/i);
  });

  it('switches months when another month is picked', async () => {
    adminFetch.mockImplementation(path => {
      if (path === '/tech/rewards-scoreboard?month=2027-06') {
        return reply({ scoreboard: { ...BOARD_V2, month: '2027-06', monthLabel: 'Jun 2027', monthly: { ...BOARD_V2.monthly, score: 84, tier: 'silver' } } });
      }
      return reply({ scoreboard: BOARD_V2 });
    });
    render(<Scoreboard />);
    await screen.findByLabelText('Scoreboard for Sample Alpha');
    fireEvent.change(screen.getByLabelText('Scoreboard month'), { target: { value: '2027-06' } });
    expect(await screen.findByRole('img', { name: /Monthly score 84 out of 100, Silver/i })).toBeInTheDocument();
    expect(adminFetch.mock.calls.map(c => c[0])).toEqual(['/tech/rewards-scoreboard', '/tech/rewards-scoreboard?month=2027-06']);
  });

  it('shows safety cap warning, paid monthly bonus wording, and missing hire date fallback', async () => {
    await showBoard({
      ...BOARD_V2,
      monthly: { ...BOARD_V2.monthly, score: 79, uncappedScore: 94, tier: 'none', safetyCapped: true },
      moneyThisMonth: { ...BOARD_V2.moneyThisMonth, monthlyBonusCents: 20000, monthlyBonusPaid: true },
      stayBonus: { reason: 'no_hire_date' },
    });
    expect(screen.getByText(/Safety cap active: held at 79 \(uncapped 94\)/i)).toBeInTheDocument();
    press('Bonuses');
    reveal();
    expect(screen.getByText('Paid on your paycheck.')).toBeInTheDocument();
    expect(screen.getByText('Hire date not on file')).toBeInTheDocument();
  });

  it('explains that monthly score bonuses and busy-season top prize begin in 2027 when viewing a 2026 month', async () => {
    await showBoard({
      ...BOARD_V2,
      month: '2026-11',
      monthLabel: 'Nov 2026',
      moneyThisMonth: {
        monthlyBonusEligible: false, monthlyBonusCents: 0, monthlyBonusPaid: false, monthlyBonusPayDate: null,
        reviewBonusCents: 3000, totalCents: 3000,
      },
      busySeason: {
        ...BOARD_V2.busySeason,
        year: 2026, eligible: false, qualified: false, prizeCents: 0, altPaidDaysOff: 0, payDate: null, choice: null,
      },
    });
    press('Bonuses');
    reveal();
    expect(screen.getByText('Monthly score bonuses begin Jan 2027.')).toBeInTheDocument();
    expect(screen.getByText(/Busy-season top prize starts Mar 2027/i)).toBeInTheDocument();
  });

  it('availability hook fails closed and 404 renders nothing without asking for year-statement', async () => {
    adminFetch.mockImplementation(() => reply({ available: true }));
    const { result } = renderHook(() => useTechScoreboardAvailability());
    await waitFor(() => expect(result.current.status).toBe('ready'));
    expect(adminFetch.mock.calls.map(c => c[0])).toEqual(['/tech/rewards-scoreboard/availability']);

    adminFetch.mockReset().mockImplementation(() => reply({ enabled: false }, false, 404));
    const { container } = render(<Scoreboard />);
    expect(screen.queryByTestId('year-statement')).not.toBeInTheDocument();
    await waitFor(() => expect(container).toBeEmptyDOMElement());
  });

  it('shows no customer data', async () => {
    await showBoard(BOARD_V2);
    expect(document.body.textContent).not.toMatch(/customer name|address|@/i);
  });
});

describe('Admin Scoreboard v2 preview and Waiting-on-you panel', () => {
  it('renders Waiting-on-you truck photo checks, prize choices, and missing hire dates and resolves actions', async () => {
    let resolved = false;
    let savedChoice = 'cash';
    adminFetch.mockImplementation((path, options) => {
      if (path === '/admin/tech-rewards-scoreboard') {
        return reply({ technicians: [{ id: 'tech-1', name: 'Sample Alpha' }, { id: 'tech-9', name: 'Sample Former', active: false }] });
      }
      if (path === '/admin/tech-rewards-scoreboard/waiting-on-you') {
        return reply({
          waitingOnYou: {
            asOf: '2027-08-20',
            totalCount: (resolved ? 0 : 1) + 2,
            truckPhotoChecks: resolved ? [] : [{
              id: 'chk-1', technicianId: 'tech-1', technicianName: 'Sample Alpha', vehicleLabel: 'Truck 2 WPC-02',
              paydayDate: '2027-08-13', reusedDetected: true, disagreedSlots: ['cab'], disagreeNote: 'Cleaned it',
              flaggedPhotos: [{ label: 'cab', viewUrl: 'https://signed.example/cab.jpg' }],
            }],
            topPrizeChoices: [{
              technicianId: 'tech-1', technicianName: 'Sample Alpha', seasonYear: 2027, goldMonths: 5, choice: savedChoice, payDate: '2027-09-24',
            }],
            missingHireDates: [{ technicianId: 'tech-2', technicianName: 'Sample New', reason: 'missing' }],
          },
        });
      }
      if (path === '/admin/tech-rewards-scoreboard/truck-photo-checks/chk-1/resolve' && options?.method === 'POST') {
        resolved = true;
        return reply({ check: { id: 'chk-1', effectiveResult: 'pass' } });
      }
      if (path === '/admin/tech-rewards-scoreboard/tech-1/season-prize-choice' && options?.method === 'PUT') {
        savedChoice = options.body.choice;
        return reply({ choice: { technicianId: 'tech-1', seasonYear: 2027, choice: savedChoice } });
      }
      if (path === '/admin/tech-rewards-scoreboard/tech-1') {
        return reply({ scoreboard: { ...BOARD_V2, busySeason: { ...BOARD_V2.busySeason, choice: savedChoice } } });
      }
      return reply({}, false, 404);
    });

    render(<ScoreboardPreview />);
    expect(await screen.findByText('Truck 2 WPC-02', { exact: false })).toBeInTheDocument();
    expect(screen.getByText(/Sample New \(no hire date on profile\)/)).toBeInTheDocument();

    // Override truck photo check to pass
    fireEvent.click(screen.getByRole('button', { name: 'Override to pass' }));
    expect(await screen.findByText('Truck photo check overridden to pass.')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText('Truck 2 WPC-02', { exact: false })).not.toBeInTheDocument());

    // 2 paid days off option is retired; only cash option renders
    expect(screen.queryByRole('button', { name: '2 paid days off' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '$500 cash' })).toBeDisabled();

    // Pick technician and verify board + year statement + zero owner rating controls
    const select = screen.getByLabelText('Technician');
    fireEvent.change(select, { target: { value: 'tech-1' } });
    expect(await screen.findByLabelText('Scoreboard for Sample Alpha')).toBeInTheDocument();
    expect(screen.getByTestId('year-statement')).toHaveTextContent(/^\/admin\/tech-rewards-scoreboard\/tech-1\/year-statement$/);
    expect(screen.queryByText(/Owner ratings/i)).not.toBeInTheDocument();
  });

  it('shows calm empty Waiting-on-you state and lists former technician', async () => {
    adminFetch.mockImplementation(path => {
      if (path === '/admin/tech-rewards-scoreboard') {
        return reply({ technicians: [{ id: 'tech-1', name: 'Sample Alpha' }, { id: 'tech-9', name: 'Sample Former', active: false }] });
      }
      if (path === '/admin/tech-rewards-scoreboard/waiting-on-you') return reply({ waitingOnYou: EMPTY_WAITING });
      return reply({ scoreboard: { ...BOARD_V2, technician: { id: 'tech-9', name: 'Sample Former' } } });
    });
    render(<ScoreboardPreview />);
    expect(await screen.findByText('Nothing waiting on you right now.')).toBeInTheDocument();
    const select = screen.getByLabelText('Technician');
    expect(within(select).getAllByRole('option').map(o => o.textContent)).toEqual([
      'Choose a technician', 'Sample Alpha', 'Sample Former (no longer active)',
    ]);
  });
});
