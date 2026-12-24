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
  leanV3: { fieldPaused: false, dailyRings: { clockStatus: 'clocked_in' } },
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
      { key: 'callbacks', label: 'Return visits', target: '2 or fewer per 100 visits (3-month rolling)', weight: 33, status: 'scored', score: 100, detail: '1 return visit across 60 completed visits (3-month rolling).' },
      { key: 'arrival', label: 'Arrival on time', target: 'First stop on time + 95% inside 2-hour window', weight: 27, status: 'scored', score: 95, detail: 'First stop on time 19/20 days; 57/60 stops inside the 2-hour window.' },
      { key: 'productUse', label: 'Product use in line', target: 'SiteOne buys within 15% of protocol (3-month rolling)', weight: 27, status: 'owner_missing', score: 100, detail: 'Full points for now. Product use is not scored yet.' },
      { key: 'truck', label: 'Truck clean & complete', target: '7 payday truck photos clean and complete', weight: 0, status: 'low_volume', score: null, detail: 'Re-weighted across other parts (low volume).' },
      { key: 'closeout', label: 'Visit closed in 2 hours', target: 'Report, photos and products logged within 2 hours (97%)', weight: 13, status: 'scored', score: 100, detail: '59/60 visits closed within 2 hours.' },
      { key: 'reviews', label: 'Reviews', target: '4+ confirmed Google reviews in the month (2–3 = half)', weight: 0, status: 'scored', score: 100, detail: '8 confirmed Google reviews this month.' },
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
    earnedCents: 12000,
    baseRateCents: 1500,
    stepThresholdCount: null,
    stepAmountCents: null,
    stepReached: false,
    monthlyCapCount: null,
    latestReview: { earnedDate: '2027-07-18', amountCents: 1500, overCap: false, status: 'earned' },
    recent: [{ earnedDate: '2027-07-18', amountCents: 1500, overCap: false, status: 'earned' }],
  },
  moneyThisMonth: {
    monthlyBonusCents: 30000,
    monthlyBonusPaid: false,
    monthlyBonusPayDate: '2027-08-06',
    reviewBonusCents: 12000,
    totalCents: 42000,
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
const reveal = () => press('Amounts');

describe('Personal scoreboard', () => {
  it('separates private earnings from coaching even if obsolete award projections are in the response', async () => {
    await showBoard(BOARD_V2);
    expect(adminFetch.mock.calls.map(c => c[0])).toEqual(['/tech/rewards-scoreboard']);
    expect(screen.getByRole('img', { name: /Monthly score 92\.5 out of 100, Gold/i })).toBeInTheDocument();
    expect(screen.getByText('2 straight Gold months')).toBeInTheDocument();
    expect(screen.getByText(/Best closed score.*93/)).toBeInTheDocument();
    press('Scores');
    const table = screen.getByRole('table', { name: 'Score parts' });
    expect(within(table).getAllByRole('row')).toHaveLength(5);
    for (const text of ['Return visits', 'Arrival on time', 'Product use in line', 'Visit closed in 2 hours', 'Full points for now']) {
      expect(within(table).getByText(text)).toBeInTheDocument();
    }
    expect(table.textContent).not.toMatch(/Truck|Reviews/);
    press(/My earnings/);
    expect(document.body.textContent).not.toMatch(/\$/);
    expect(screen.queryByTestId('year-statement')).not.toBeInTheDocument();
    reveal();
    expect(screen.getByTestId('year-statement')).toHaveTextContent(/^\/tech\/rewards-scoreboard\/year-statement$/);
    expect(screen.getByText('$120.00')).toBeInTheDocument();
    expect(screen.getByText(/\$200.00 paid/)).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/\$420|\$500|\$1,500|monthly score bonus|stay bonus|season|rankings/i);
    press('Reviews');
    expect(document.body.textContent).not.toMatch(/\$|rate changes|higher rate/);
    expect(screen.getByText(/once per customer/i)).toBeInTheDocument();
    expect(screen.getByText(/No monthly cap/)).toBeInTheDocument();
    expect(screen.getByText(/No monthly cap/)).not.toHaveTextContent(/(following|next) month|next (paycheck|payday)/i);
    expect(screen.getByText(/No monthly cap/)).toHaveTextContent(/payroll/i);
    reveal();
    expect(screen.getByText(/\$15.00 each/)).toBeInTheDocument();
    expect(screen.getByLabelText('Latest review notice')).toHaveTextContent(/Jul 18, 2027.*\$15.00/);
    fireEvent.blur(window);
    expect(document.body.textContent).not.toMatch(/\$/);
  });

  it.each([[true, true, 750, 1500], [false, true, 500, 500], [true, false, 500, 500]])(
    'models the plan that triggers the rate, honoring activation %s and quality %s', async (gateEnabled, qualityGateMet, next, top) => {
      const salesLadder = {
        gateEnabled, qualityGateMet, qualityGateMinScore: 80, hasLadderEvents: true,
        effectivePlans90d: 2, effectiveRateBps: 500, tierLabel: 'Starter', plansToNextTier: 1, nextTierLabel: 'Builder',
        rateExamples: [
          { label: 'Starter', minPlans: 1, maxPlans: 2, rateBps: 500, appliedBps: 500 },
          { label: 'Builder', minPlans: 3, maxPlans: 5, rateBps: 750, appliedBps: next },
          { label: 'Top Producer', minPlans: 24, maxPlans: null, rateBps: 1500, appliedBps: top },
        ],
      };
      await showBoard({ ...BOARD_V2, leanV3: { ...BOARD_V2.leanV3, salesLadder } });
      press('Sales');
      expect(screen.getByText('1 plan to Builder')).toBeInTheDocument();
      const input = screen.getByRole('slider', { name: 'Plan count for estimate' });
      expect(input).toHaveValue('3');
      expect(screen.getByLabelText('Estimated rate')).toHaveTextContent(next / 100 + '%');
      fireEvent.change(input, { target: { value: '24' } });
      expect(screen.getByLabelText('Estimated rate')).toHaveTextContent(top / 100 + '%');
      expect(Boolean(document.querySelector('.personal-row[data-current=true]'))).toBe(gateEnabled && qualityGateMet);
      if (!gateEnabled) expect(screen.getByText(/Tiers off/)).toBeInTheDocument();
      if (!qualityGateMet) expect(screen.getByText(/prior month.*80/i)).toBeInTheDocument();
      expect(document.body.textContent).toMatch(/second visit/i);
      expect(document.body.textContent).toMatch(/day 180/i);
      expect(document.body.textContent).not.toMatch(/\$|pilot|unlocked/i);
      expect(adminFetch).toHaveBeenCalledTimes(1);
    });

  it('does not invent a sale, a score or a personal best for a new hire', async () => {
    await showBoard({ ...BOARD_V2, monthly: { complete: false }, streak: { chips: [], consecutiveGoldPrior: 0 },
      leanV3: { ...BOARD_V2.leanV3, salesLadder: { hasLadderEvents: false, effectivePlans90d: 0 } } });
    expect(screen.getByRole('img', { name: 'Monthly score not yet available' })).toBeInTheDocument();
    expect(screen.getByText('Awaiting verified plans')).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/Best closed score|undefined|null|0 straight/);
    press('Sales');
    expect(document.body.textContent).not.toMatch(/0 qualifying plans|undefined|null|0%/);
  });

  it('hides private amounts again after ten seconds', async () => {
    await showBoard(BOARD_V2);
    press('Earnings');
    vi.useFakeTimers();
    try {
      reveal();
      expect(screen.getByTestId('year-statement')).toBeInTheDocument();
      await vi.advanceTimersByTimeAsync(10000);
      await vi.waitFor(() => expect(screen.queryByTestId('year-statement')).not.toBeInTheDocument());
      expect(document.body.textContent).not.toMatch(/\$/);
    } finally { vi.useRealTimers(); }
  });

  it('rechecks current activity on a clock change even while looking at an older month', async () => {
    const past = { ...BOARD_V2, isCurrentMonth: false, leanV3: { fieldPaused: false, dailyRings: null } };
    await showBoard(past);
    press('Earnings');
    reveal();
    expect(document.body.textContent).toMatch(/\$/);
    adminFetch.mockImplementation(() => reply({ scoreboard: { ...past, leanV3: { fieldPaused: true, dailyRings: null } } }));
    fireEvent(window, new Event('waves:time-clock-changed'));
    await screen.findByText(/Scoreboard paused/);
    expect(screen.queryByRole('button', { name: 'Amounts' })).not.toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/\$|Gold/);
  });

  it('fails closed during field activity and when the activity check is missing', async () => {
    await showBoard({ ...BOARD_V2, leanV3: { ...BOARD_V2.leanV3, fieldPaused: undefined } });
    expect(screen.getByText(/Scoreboard paused/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Earnings' })).toBeNull();
    cleanup();
    await showBoard({ ...BOARD_V2, leanV3: null });
    expect(screen.queryByRole('button', { name: 'Earnings' })).toBeNull();
  });

  it('says what paused the board', async () => {
    const line = async (pauseReason) => {
      cleanup();
      await showBoard({ ...BOARD_V2, leanV3: { fieldPaused: true, pauseReason } });
      return screen.getByText(/Scoreboard paused/).textContent;
    };
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2027-07-20T16:00:00Z') });
    try {
      expect(await line({ kind: 'job', since: '2027-07-20T13:12:00Z' })).toMatch(/a job timer has been open since 9:12\sAM\./);
      expect(await line({ kind: 'break', since: '2027-07-18T17:05:00Z' })).toMatch(/a break has been open since Jul 18, 1:05\sPM\./);
      expect(await line({ kind: 'stop' })).toMatch(/one of your stops is marked en route or on site/);
      expect(await line({ kind: 'driving' })).toMatch(/your status shows you driving/);
      expect(await line({ kind: 'truck' })).toMatch(/your truck was moving/);
      expect(await line(null)).toBe('Scoreboard paused. Check back when parked and between visits or after your shift.');
    } finally { vi.useRealTimers(); }
  });

  it('keeps a capped month out of the next score guidance', async () => {
    await showBoard({ ...BOARD_V2, monthly: { ...BOARD_V2.monthly, score: 79, uncappedScore: 94, tier: 'none', safetyCapped: true } });
    expect(screen.getByText(/Safety cap active: held at 79 \(uncapped 94\)/i)).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/point to Silver|on track|\$/i);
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

  it('lets staff retry a failed or paused read without retaining private details', async () => {
    adminFetch.mockImplementationOnce(() => reply({ error: 'Unavailable' }, false, 500))
      .mockImplementationOnce(() => reply({ scoreboard: { ...BOARD_V2, leanV3: { fieldPaused: true } } }))
      .mockImplementationOnce(() => reply({ scoreboard: BOARD_V2 }));
    render(<Scoreboard />);
    fireEvent.click(await screen.findByText('Retry'));
    fireEvent.click(await screen.findByText('Retry'));
    await screen.findByRole('button', { name: 'Earnings' });
    expect(document.body.textContent).not.toMatch(/\$/);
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

  it('sends a perk and still shows one Perks card after the board reloads', async () => {
    const perks = [];
    const game = {
      points: 0, level: 1, intoLevel: 0, levelPoints: 1000, minMeasured: 5, weekEnd: '2027-07-25', suggested: null, lastWeek: null,
      pointValues: { goal: 100, stretch: 150, review: 50, plan: 100 }, challenge: null, options: [],
    };
    adminFetch.mockImplementation((path, options) => {
      if (path === '/admin/tech-rewards-scoreboard') return reply({ technicians: [{ id: 'tech-1', name: 'Sample Alpha' }] });
      if (path.endsWith('/waiting-on-you')) return reply({ waitingOnYou: EMPTY_WAITING });
      if (path.endsWith('/tech-1/perks')) { perks.push({ id: 'p1', title: options.body.title, seenAt: null }); return reply({ perk: perks[0] }); }
      return reply({ scoreboard: { ...BOARD_V2, game: { ...game, perks: [...perks] } } });
    });
    render(<ScoreboardPreview />);
    await screen.findByRole('option', { name: 'Sample Alpha' });
    fireEvent.change(screen.getByLabelText('Technician'), { target: { value: 'tech-1' } });
    fireEvent.change(await screen.findByLabelText('Perk'), { target: { value: 'New boots' } });
    press('Send');
    expect(await screen.findByText('New boots')).toBeInTheDocument();
    expect(screen.getByText('Perk sent.')).toBeInTheDocument();
    expect(screen.getAllByRole('heading', { name: 'Perks' })).toHaveLength(1);
  });
});
