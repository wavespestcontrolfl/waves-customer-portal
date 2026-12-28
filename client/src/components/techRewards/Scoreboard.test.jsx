// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ScoreboardPreview } from './Scoreboard';
import { adminFetch } from '../../lib/adminFetch';

vi.mock('../../lib/adminFetch', () => ({ adminFetch: vi.fn() }));
vi.mock('./YearStatement', async (original) => ({ ...await original(), default: ({ path }) => <div data-testid="year-statement">{path}</div> }));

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

const press = name => fireEvent.click(screen.getByRole('button', { name }));

describe('the picked technician, as the owner sees them', () => {
  const GAME = {
    points: 420, level: 1, intoLevel: 420, levelPoints: 1000, minMeasured: 5, weekEnd: '2027-07-25', suggested: 'arrival', lastWeek: null, perks: [],
    pointValues: { goal: 100, stretch: 150, review: 50, plan: 100 }, challenge: null,
    options: [{ key: 'arrival', label: 'Arrive on time', unit: 'percent', goal: 90, stretch: 95 }],
  };
  const LEAN = {
    ...BOARD_V2.leanV3,
    salesLadder: {
      gateEnabled: false, hasLadderEvents: true, effectivePlans90d: 7, earlyCancels90d: 0, plansToNextTier: 5, nextTierLabel: 'Closer',
      effectiveRateBps: 1000, asOfDate: '2027-07-20', rateExamples: [], prepayAwaitingVisit2Cents: 6000, pendingRefundOffsetCents: 1500,
    },
    fridayPay: {
      latestCheck: {
        weekStart: '2027-07-05', payDate: '2027-07-16', grossCents: 145000, regularPayCents: 96000, regularMinutes: 2400, hourlyRateCents: 2400,
        overtimePayCents: 0, overtimeMinutes: 0, commissionCents: 21000, reviewBonusCents: 6000, productionShareCents: 22000, techRewardsCents: 0, netCents: 118500,
        payLines: [{ id: 'l1', kind: 'commission', customerName: 'Sample Customer', planLabel: 'Pest plan', rateBps: 1000, date: '2027-07-06', cents: 21000 }],
      },
      ownSoldPlanLines: [{ id: 's1', paymentOn: '2027-07-14', planLabel: 'Lawn plan', rateBps: 750, mixedRate: true, countedCents: 15000, commissionCents: 1125, status: 'paid' }],
    },
  };
  const open = async (board) => {
    adminFetch.mockImplementation(path => {
      if (path === '/admin/tech-rewards-scoreboard') return reply({ technicians: [{ id: 'tech-1', name: 'Sample Alpha' }] });
      if (path.endsWith('/waiting-on-you')) return reply({ waitingOnYou: EMPTY_WAITING });
      return reply({ scoreboard: { ...BOARD_V2, leanV3: LEAN, game: GAME, ...board } });
    });
    render(<ScoreboardPreview />);
    await screen.findByRole('option', { name: 'Sample Alpha' });
    fireEvent.change(screen.getByLabelText('Technician'), { target: { value: 'tech-1' } });
    return screen.findByLabelText('Scoreboard for Sample Alpha');
  };
  const part = name => within(screen.getByRole('region', { name }));

  it('uses the technician\'s own names, and a paycheck amount opens the sale it came from', async () => {
    const view = await open();
    expect(within(view).getAllByRole('heading', { level: 2 }).map(h => h.textContent)).toEqual(['Overview', 'Earnings', 'Sales', 'Reviews', 'Owner only']);
    expect(view.textContent).not.toMatch(/route share/i);
    expect(part('Latest paycheck').getByText('Production share and rewards').closest('li')).toHaveTextContent('$220.00');
    fireEvent.click(part('Latest paycheck').getByRole('button', { name: /^Commission/ }));
    expect(within(screen.getByRole('dialog')).getByText('Sample Customer').closest('li')).toHaveTextContent('$210.00');
  });
  it('keeps what only the owner sees', async () => {
    await open();
    expect(part('Sold plans').getByText('Lawn plan').closest('li')).toHaveTextContent('7.5% and 5% of $150.00 · Paid');
    expect(part('Sold plans').getByText('Lawn plan').closest('li')).toHaveTextContent('$11.25');
    expect(part('Commission to come').getByText('Waiting for the first two visits').closest('li')).toHaveTextContent('$60.00');
    expect(part('Commission to come').getByText('Refunds off future commission').closest('li')).toHaveTextContent('-$15.00');
    expect(part('Bonuses').getByText('1-year stay bonus').closest('li')).toHaveTextContent('$1,500.00');
  });
  it('reads the weekly challenge and never picks it', async () => {
    await open();
    expect(part('Weekly challenge').getByText('Not picked yet')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Pick/ })).toBeNull();
  });
  it('leaves the owner part out when it is empty', async () => {
    await open({ leanV3: BOARD_V2.leanV3, stayBonus: { reason: 'retired' } });
    expect(screen.queryByRole('heading', { name: 'Owner only' })).toBeNull();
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

  it('leaves Waiting on you out when nothing is waiting, and lists a former technician', async () => {
    adminFetch.mockImplementation(path => {
      if (path === '/admin/tech-rewards-scoreboard') {
        return reply({ technicians: [{ id: 'tech-1', name: 'Sample Alpha' }, { id: 'tech-9', name: 'Sample Former', active: false }] });
      }
      if (path === '/admin/tech-rewards-scoreboard/waiting-on-you') return reply({ waitingOnYou: EMPTY_WAITING });
      return reply({ scoreboard: { ...BOARD_V2, technician: { id: 'tech-9', name: 'Sample Former' } } });
    });
    render(<ScoreboardPreview />);
    const select = screen.getByLabelText('Technician');
    await within(select).findByRole('option', { name: 'Sample Alpha' });
    expect(screen.queryByText('Waiting on you')).toBeNull();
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
