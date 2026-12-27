// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { adminFetch } from '../../lib/adminFetch';
import ScoreboardPage from './ScoreboardPage';

vi.mock('../../lib/adminFetch', () => ({ adminFetch: vi.fn() }));

const reply = (body, status = 200) => Promise.resolve({ ok: status < 400, status, json: async () => body });
const part = (key, label, weight, status, score, detail) => ({ key, label, target: `${label} goal`, weight, status, score, detail });
const PARTS = [
  part('callbacks', 'Return visits', 33, 'scored', 100, '1 return visit across 60 completed visits (3-month rolling).'),
  part('arrival', 'Arrival on time', 27, 'scored', 82.54, '52/60 stops inside the 2-hour window.'),
  part('productUse', 'Product use in line', 27, 'owner_missing', 100, 'Full points for now. Product use is not scored yet.'),
  part('truck', 'Truck clean & complete', 0, 'scored', 100, 'Not part of the score.'),
  part('closeout', 'Visit closed in 2 hours', 13, 'low_volume', null, 'Re-weighted across other parts (low volume).'),
];
const month = (value, label, score, tier, status = 'closed') => ({ month: value, label, status, score, tier });
const OPTIONS = [
  { key: 'arrival', label: 'Arrive on time', unit: 'percent', goal: 90, stretch: 95 },
  { key: 'reviews', label: 'Get Google reviews', unit: 'count', goal: 2, stretch: 3 },
];
const GAME = {
  points: 2420, level: 3, intoLevel: 420, levelPoints: 1000, minMeasured: 5, weekEnd: '2027-07-25', pointValues: { goal: 100, stretch: 150, review: 50, plan: 100 },
  challenge: null, options: OPTIONS, suggested: 'arrival', lastWeek: { label: 'Arrive on time', points: 0 }, perks: [],
};
const rung = (label, minPlans, maxPlans, rateBps) => ({ label, minPlans, maxPlans, rateBps, appliedBps: rateBps });
const LADDER = {
  gateEnabled: true, qualityGateMet: true, qualityGateMinScore: 80, isNewHireGrace: false, hasLadderEvents: true, effectivePlans90d: 4, earlyCancels90d: 1,
  effectiveRateBps: 750, plansToNextTier: 2, nextTierLabel: 'Pro', asOfDate: '2027-07-20', rateExamples: [rung('Starter', 1, 2, 500), rung('Builder', 3, 5, 750), rung('Pro', 6, null, 1000)],
};
const PAY = {
  latestCheck: {
    weekStart: '2027-07-05', payDate: '2027-07-16', grossCents: 145000, regularPayCents: 96000, overtimePayCents: 12000, commissionCents: 21000, reviewBonusCents: 6000,
    productionShareCents: 9000, techRewardsCents: 1000, netCents: 118500,
  },
  // An older server still sent what the plan was sold for.
  ownSoldPlanLines: [{ id: 'e1', paymentOn: '2027-07-14', planLabel: 'Pest plan', milestoneLabel: 'Second visit', rateBps: 750, status: 'paid', countedCents: 15000, commissionCents: 1125 }],
};
const LEAN = {
  fieldPaused: false,
  dailyRings: { route: { done: 4, target: 7, cancelledExemptCount: 1 }, quality: { done: 4, target: 4, status: 'measured' }, care: { done: 3, target: 4, status: 'measured' } },
  weeklyPace: { configured: true, shiftsWorked: 3, pacePct: 82, paceBand: 'building' },
  salesLadder: LADDER, fridayPay: PAY,
};
const BOARD = {
  technician: { id: 'tech-1', name: 'Sample Alpha' }, asOf: '2027-07-20', month: '2027-07', monthLabel: 'Jul 2027', isCurrentMonth: true,
  availableMonths: [{ value: '2027-07', label: 'Jul 2027' }, { value: '2027-06', label: 'Jun 2027' }],
  monthly: { status: 'in_progress', complete: true, score: 86.5, uncappedScore: 86.5, tier: 'silver', safetyCapped: false, parts: PARTS },
  streak: { consecutiveGoldPrior: 2, currentGoldStreak: 2, chips: [month('2027-04', 'Apr', null, null, 'pre_hire'), month('2027-05', 'May', 91, 'gold'), month('2027-06', 'Jun', 76, 'none'), month('2027-07', 'Jul', 86.5, 'silver', 'in_progress')] },
  reviews: { countedCount: 8, paidCount: 5, earnedCents: 12000, baseRateCents: 1500, stepThresholdCount: 5, stepAmountCents: 2000, monthlyCapCount: null, latestReview: { earnedDate: '2027-07-18', amountCents: 1700, overCap: false } },
  commission: { year: 2027, yearToDateCents: 30000, paidCents: 20000, unpaidCents: 10000 }, game: GAME, leanV3: LEAN,
};
const STATEMENT = { year: 2027, years: [2027], checkCount: 0 };

let board;
let answers;
const paths = () => adminFetch.mock.calls.map(([path]) => path);
beforeEach(() => {
  board = BOARD;
  answers = { challenge: () => reply({ ok: true }), seen: () => reply({ ok: true }) };
  adminFetch.mockReset();
  adminFetch.mockImplementation((path) => {
    if (path.includes('/year-statement')) return reply({ statement: STATEMENT });
    if (path.endsWith('/challenge')) return answers.challenge();
    if (path.endsWith('/seen')) return answers.seen();
    return typeof board === 'function' ? board(path) : reply({ scoreboard: board });
  });
});
afterEach(cleanup);

const header = ({ secondarySections = [], secondaryActiveKey, onSecondaryChange, secondaryAriaLabel }) => secondarySections.length > 0 && (
  <nav aria-label={secondaryAriaLabel}>
    {secondarySections.map(({ key, label }) => <button key={key} type="button" aria-current={key === secondaryActiveKey ? 'page' : undefined} onClick={() => onSecondaryChange(key)}>{label}</button>)}
  </nav>
);
function Address() { return <output data-testid="address">{useLocation().search}</output>; }
const show = (query = '') => render(<MemoryRouter initialEntries={[`/admin/dispatch?tab=scoreboard${query}`]}><ScoreboardPage renderHubHeader={header} /><Address /></MemoryRouter>);
const loaded = () => screen.findByLabelText('Scoreboard for Sample Alpha');
const open = async (view, patch = {}) => { board = { ...BOARD, ...patch }; show(view && `&view=${view}`); await loaded(); };
const lean = (patch) => ({ leanV3: { ...LEAN, ...patch } });
const rows = (title) => within(screen.getByRole('region', { name: title })).getAllByRole('listitem').map((row) => row.textContent);
const tap = (name) => fireEvent.click(screen.getByRole('button', { name }));
const sheet = (name) => screen.getByRole('dialog', { name });
const page = () => document.body.textContent;

describe('the page', () => {
  it('has its four views as the second row, and keeps the open one in the address', async () => {
    show();
    await loaded();
    const views = within(screen.getByRole('navigation', { name: 'Scoreboard view' }));
    expect(views.getAllByRole('button').map((button) => button.textContent)).toEqual(['Overview', 'Earnings', 'Sales', 'Reviews']);
    expect(views.getByRole('button', { name: 'Overview' })).toHaveAttribute('aria-current', 'page');
    tap('Sales');
    expect(screen.getByRole('region', { name: 'Last 90 days' })).toBeInTheDocument();
    expect(screen.getByTestId('address')).toHaveTextContent('?tab=scoreboard&view=sales');
    tap('Overview');
    expect(screen.getByTestId('address').textContent).toBe('?tab=scoreboard');
    expect(paths()).toEqual(['/tech/rewards-scoreboard']);
  });

  it('opens a view from its link, and Overview for one it does not have', async () => {
    await open('reviews');
    expect(screen.getByRole('region', { name: 'How reviews count' })).toBeInTheDocument();
    cleanup();
    await open('bonuses');
    expect(screen.getByRole('region', { name: 'Today' })).toBeInTheDocument();
  });

  it('greets them, and shows another month in the same view', async () => {
    const june = { ...BOARD, month: '2027-06', monthLabel: 'Jun 2027', isCurrentMonth: false, reviews: { ...BOARD.reviews, countedCount: 3, paidCount: 3 } };
    board = (path) => reply({ scoreboard: path.endsWith('?month=2027-06') ? june : BOARD });
    show('&view=reviews');
    await loaded();
    expect(screen.getByRole('heading', { name: /^Good (morning|afternoon|evening), Sample$/ })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Scoreboard month'), { target: { value: '2027-06' } });
    expect(await screen.findByRole('region', { name: 'Jun 2027' })).toBeInTheDocument();
    expect(rows('Jun 2027')).toEqual(['Verified reviews3', 'Paid3']);
    expect(paths()).toEqual(['/tech/rewards-scoreboard', '/tech/rewards-scoreboard?month=2027-06']);
  });

  it('has no month to pick when there is only one', async () => {
    await open('', { availableMonths: BOARD.availableMonths.slice(0, 1) });
    expect(screen.queryByLabelText('Scoreboard month')).toBeNull();
  });

  it.each([['during field activity', { ...LEAN, fieldPaused: true }], ['when the activity check is missing', { ...LEAN, fieldPaused: undefined }], ['with an older server', null]])(
    'shows nothing of the board %s', async (_name, leanV3) => {
      board = { ...BOARD, leanV3 };
      show('&view=earnings');
      expect(await screen.findByText(/Scoreboard paused/)).toBeInTheDocument();
      expect(screen.queryByRole('navigation')).toBeNull();
      expect(page()).not.toMatch(/\$|Pay|Silver|Sample/);
      board = BOARD;
      tap('Retry');
      await loaded();
      expect(screen.getByRole('navigation')).toBeInTheDocument();
    });

  it('says why it did not load, with Retry, and shows nothing where it is switched off', async () => {
    board = () => reply({ error: 'Unavailable' }, 500);
    show();
    expect(await screen.findByRole('alert')).toHaveTextContent('Unavailable');
    board = BOARD;
    tap('Retry');
    await loaded();
    cleanup();
    board = () => reply({ enabled: false }, 404);
    show('&view=earnings');
    await waitFor(() => expect(screen.queryByText('Loading')).toBeNull());
    expect(screen.queryByRole('region')).toBeNull();
    expect(paths().some((path) => path.includes('year-statement'))).toBe(false);
  });

  it('a perk from the owner pops up, and goes once it was seen', async () => {
    board = { ...BOARD, game: { ...GAME, perks: [{ id: 'p1', title: 'Lunch is on Waves' }] } };
    show();
    expect(await screen.findByText('Lunch is on Waves')).toBeInTheDocument();
    board = BOARD;
    tap('Thanks');
    await waitFor(() => expect(screen.queryByText('Lunch is on Waves')).toBeNull());
    expect(paths()).toContain('/tech/rewards-scoreboard/perks/p1/seen');
  });
});

describe('Overview', () => {
  it('is the day, the week, its challenge, the month and the level, without a dollar', async () => {
    await open();
    expect(screen.getAllByRole('region').map((card) => card.getAttribute('aria-label'))).toEqual(['Scoreboard for Sample Alpha', 'Today', 'This week', 'Weekly challenge', 'This month', 'Level 3']);
    expect(rows('Today')).toEqual(['Stops1 cancelled, not counted4 of 7', 'On time4 of 4', 'Reports3 of 4']);
    expect(rows('This week')).toEqual(['Pace82%', 'Shifts3']);
    expect(rows('This month')).toEqual(['ScoreSilver so far, 3.5 points to Gold86.5 of 100', 'Return visits100%', 'Arrival on time82.5%', 'Product use in lineFull points for now100%',
      'Visit closed in 2 hoursToo little work to score', 'Gold months in a row2']);
    expect(rows('Level 3')).toEqual(['PointsFor levels, not pay420 of 1,000', 'Next win2 plans to Pro', 'A review+50', 'A recurring plan+100']);
    expect(page()).not.toMatch(/\$/);
  });

  it('leaves out what is not measured yet, and says until when a clocked-out day counts', async () => {
    const rings = { pausedAtClockOut: true, pausedAt: '2027-07-20T20:12:00Z', perfectDay: true, route: { done: 7, target: 7, cancelledExemptCount: 0 }, quality: { done: 0, target: 0, status: 'unmeasured' }, care: { done: 7, target: 7, status: 'owner_missing' } };
    await open('', lean({ dailyRings: rings, weeklyPace: { configured: true, shiftsWorked: 0, pacePct: 0, paceBand: 'off_shift' } }));
    expect(rows('Today until 4:12 PM: a perfect day')).toEqual(['Stops7 of 7']);
    expect(screen.queryByRole('region', { name: 'This week' })).toBeNull();
    cleanup();
    await open('', lean({ dailyRings: { clockStatus: 'clocked_in' }, weeklyPace: { configured: false, shiftsWorked: 5, pacePct: null, paceBand: 'not_configured' } }));
    expect(screen.queryByRole('region', { name: 'Today' })).toBeNull();
    expect(screen.queryByRole('region', { name: 'This week' })).toBeNull();
  });

  it('says that payroll confirms a route share, once the week is above its bar', async () => {
    await open('', lean({ weeklyPace: { configured: true, shiftsWorked: 5, pacePct: 112, paceBand: 'above_bar', fourDayBarProtected: true } }));
    expect(rows('This week')).toEqual(['PaceAbove bar. Payroll confirms any route share.112%', 'Shifts4-shift bar protected5']);
  });

  it('the score opens the months before and how it counts; a part opens its goal, its count and its weight', async () => {
    await open();
    tap(/^Score /);
    expect(within(sheet('Score')).getAllByRole('listitem').slice(0, 2).map((row) => row.textContent)).toEqual(['Jun76', 'MayGold91']);
    expect(sheet('Score')).toHaveTextContent('higher commission rates require a prior-month score of at least 80');
    tap('Close');
    tap(/^Arrival on time/);
    expect(within(sheet('Arrival on time')).getAllByRole('listitem').map((row) => row.textContent)).toEqual(['52/60 stops inside the 2-hour window.', 'GoalArrival on time goal', 'Weight27%']);
  });

  it('an older month shows its own score and streak, and nothing of today', async () => {
    await open('', { month: '2027-06', monthLabel: 'Jun 2027', isCurrentMonth: false, game: null, monthly: { ...BOARD.monthly, status: 'closed', score: 93, tier: 'gold', parts: [] },
      streak: { ...BOARD.streak, currentGoldStreak: 3 }, ...lean({ dailyRings: null, weeklyPace: null }) });
    expect(screen.getAllByRole('region').slice(1).map((card) => card.getAttribute('aria-label'))).toEqual(['Jun 2027']);
    expect(rows('Jun 2027')).toEqual(['ScoreGold93 of 100', 'Gold months in a row3']);
  });

  it.each([
    ['a capped month, and no way to the next tier', { score: 79, uncappedScore: 94, tier: 'none', safetyCapped: true }, 'ScoreSafety cap active: held at 79 (uncapped 94)79 of 100'],
    ['a month without measured work', { complete: false, score: null, tier: 'none' }, 'ScoreWaiting for measured work'],
    ['a month before they were hired', { status: 'pre_hire', complete: false, score: null, tier: 'none' }, 'ScoreBefore your hire date'],
    ['Gold in an open month', { score: 92, tier: 'gold' }, 'ScoreGold so far92 of 100'],
    ['one point to go', { score: 79, tier: 'none' }, 'Score1 point to Silver79 of 100'],
    ['a closed month below Silver', { status: 'closed', score: 70, tier: 'none' }, 'Score70 of 100'],
  ])('%s', async (_name, monthly, line) => {
    await open('', { monthly: { ...BOARD.monthly, parts: [], ...monthly }, streak: { consecutiveGoldPrior: 0, currentGoldStreak: 0, chips: [] } });
    expect(rows('This month')).toEqual([line]);
    expect(page()).not.toMatch(/undefined|null|NaN/);
    tap(/^Score/);
    expect(sheet('Score')).not.toHaveTextContent('Earlier months');
  });
});

describe('the weekly challenge', () => {
  const picked = (index, progress) => ({ game: { ...GAME, options: [], lastWeek: null, challenge: { ...OPTIONS[index], progress } } });

  it('is picked once, and the board is read again', async () => {
    await open();
    expect(rows('Weekly challenge')).toEqual(['Arrive on timeGoal 90% · Stretch 95% · Your lowest scorePick', 'Get Google reviewsGoal 2 reviews · Stretch 3 reviewsPick', 'Last weekArrive on timeMissed']);
    board = { ...BOARD, ...picked(1, 0) };
    tap('Pick Get Google reviews');
    expect(screen.getByRole('button', { name: 'Pick Arrive on time' })).toBeDisabled();
    await waitFor(() => expect(rows('Weekly challenge')).toEqual(['Get Google reviewsEnds Jul 250 reviews', 'Goal 2 reviews+100', 'Stretch 3 reviews+150']));
    expect(adminFetch).toHaveBeenCalledWith('/tech/rewards-scoreboard/challenge', { method: 'POST', body: { key: 'reviews' } });
  });

  it('says why a pick failed, and it can be tapped again', async () => {
    answers.challenge = () => reply({ error: 'You already picked this week’s challenge.' }, 409);
    await open();
    tap('Pick Arrive on time');
    expect(await screen.findByRole('alert')).toHaveTextContent('You already picked this week’s challenge.');
    expect(screen.getByRole('button', { name: 'Pick Arrive on time' })).toBeEnabled();
  });

  it.each([
    ['a percent goal is on track, not hit', 0, 92, ['Arrive on timeEnds Jul 2592%', 'Goal 90%On track+100', 'Stretch 95%+150']],
    ['a review goal is hit', 1, 1, ['Get Google reviewsEnds Jul 251 review', 'Goal 2 reviews+100', 'Stretch 3 reviews+150']],
    ['both goals are hit', 1, 3, ['Get Google reviewsEnds Jul 253 reviews', 'Goal 2 reviewsHit+100', 'Stretch 3 reviewsHit+150']],
    ['too few stops yet', 0, null, ['Arrive on timeStarts counting after 5 stops. Ends Jul 25', 'Goal 90%+100', 'Stretch 95%+150']],
  ])('%s', async (_name, index, progress, lines) => {
    await open('', picked(index, progress));
    expect(rows('Weekly challenge')).toEqual(lines);
  });
});

describe('Earnings', () => {
  it('shows no amount until it is asked for, and then only that one', async () => {
    await open('earnings');
    expect(rows('Pay')).toEqual(['Latest paycheckPayday Jul 16, 2027Show', 'Commission2027Show', 'Review bonusesJul 2027Show', 'Pay statementBy yearShow']);
    expect(page()).not.toMatch(/\$/);
    expect(paths()).toEqual(['/tech/rewards-scoreboard']);

    tap('Show Latest paycheck');
    expect(within(sheet('Latest paycheck')).getAllByRole('listitem').map((row) => row.textContent)).toEqual([
      'Net paycheckPayday Jul 16, 2027$1,185.00', 'GrossWeek of Jul 5, 2027$1,450.00', 'Base and overtime$1,080.00', 'Commission$210.00', 'Reviews$60.00', 'Route share and rewards$100.00']);
    expect(sheet('Latest paycheck')).toHaveTextContent('Amounts hide in 10 seconds. Payroll confirms final amounts.');
    expect(sheet('Latest paycheck')).toHaveTextContent('A finalized check does not confirm a bank deposit.');
    tap('Close');
    expect(page()).not.toMatch(/\$/);

    tap('Show Review bonuses');
    expect(within(sheet('Review bonuses')).getAllByRole('listitem').map((row) => row.textContent)).toEqual(['Review bonuses$120.00', 'Each review$20.00 each at 5 reviews$15.00', 'Latest reviewJul 18, 2027+$17.00']);
    tap('Close');

    tap('Show Pay statement');
    await waitFor(() => expect(paths()).toContain('/tech/rewards-scoreboard/year-statement'));
  });

  it('names the pay the other rows leave out, so the rows add up to gross', async () => {
    const check = { ...PAY.latestCheck, grossCents: 173000 };
    await open('earnings', lean({ fridayPay: { ...PAY, latestCheck: check } }));
    tap('Show Latest paycheck');
    expect(within(sheet('Latest paycheck')).getAllByRole('listitem').at(-1).textContent).toBe('Time off, holidays and other pay$280.00');
  });

  it('names a sold plan and its locked rate, never what it was sold for', async () => {
    await open('earnings');
    tap('Show Commission');
    expect(within(sheet('Commission')).getAllByRole('listitem').map((row) => row.textContent)).toEqual(['Total$300.00', 'Paid$200.00', 'Open$100.00', 'Pest plan, 7.5% lockedJul 14, 2027 · Second visitPaid']);
    expect(page()).not.toMatch(/\$150\.00|\$11\.25/);
  });

  it('has no paycheck to show before the first one', async () => {
    await open('earnings', { ...lean({ fridayPay: { latestCheck: null, ownSoldPlanLines: [] } }), reviews: { ...BOARD.reviews, stepThresholdCount: null, stepAmountCents: null, latestReview: null } });
    expect(rows('Pay')).toEqual(['Commission2027Show', 'Review bonusesJul 2027Show', 'Pay statementBy yearShow']);
    tap('Show Review bonuses');
    expect(within(sheet('Review bonuses')).getAllByRole('listitem').map((row) => row.textContent)).toEqual(['Review bonuses$120.00', 'Each review$15.00']);
  });

  it('hides the amounts again after ten seconds', async () => {
    await open('earnings');
    vi.useFakeTimers();
    try {
      tap('Show Commission');
      await act(async () => vi.advanceTimersByTime(9000));
      expect(page()).toMatch(/\$/);
      await act(async () => vi.advanceTimersByTime(1000));
      expect(page()).not.toMatch(/\$/);
    } finally { vi.useRealTimers(); }
  });

  it.each([['loses focus', () => fireEvent.blur(window)], ['is left', () => fireEvent(window, new Event('pagehide'))]])('hides the amounts when the app %s', async (_name, leave) => {
    await open('earnings');
    tap('Show Commission');
    expect(page()).toMatch(/\$/);
    leave();
    expect(page()).not.toMatch(/\$/);
  });

  it('asks again whether they are driving when their clock changes, also on an older month', async () => {
    await open('earnings', { isCurrentMonth: false });
    tap('Show Commission');
    board = { ...BOARD, ...lean({ fieldPaused: true }) };
    fireEvent(window, new Event('waves:time-clock-changed'));
    await screen.findByText(/Scoreboard paused/);
    expect(page()).not.toMatch(/\$|Commission/);
  });
});

describe('Sales', () => {
  const sales = (patch) => open('sales', lean({ salesLadder: { ...LADDER, ...patch } }));

  it('has the plans that count, what is missing to the next tier, the rate, and the ladder with their own rung', async () => {
    await sales();
    expect(rows('Last 90 days')).toEqual(['Qualifying plans1 cancelled early, not counted4', 'Plans to Pro2', 'Rate for eligible recurring plansYour prior quality score qualifies you for higher rates.7.5%']);
    expect(rows('Sales ladder')).toEqual(['Pro6+ plans10%', 'Builder3–5 plans · You are here7.5%', 'Starter1–2 plans5%']);
    expect(rows('How commission works').join(' ')).toMatch(/second visit.*day 180/);
    expect(page()).not.toMatch(/\$/);
  });

  it.each([
    ['tiers off', { gateEnabled: false, effectiveRateBps: 500 }, 'Rate for eligible recurring plansThe flat rate applies until Waves activates higher tiers.5%'],
    ['a low score the month before', { qualityGateMet: false, effectiveRateBps: 500 }, 'Rate for eligible recurring plansThe base rate applies. The prior month needs a quality score of 80 or higher.5%'],
  ])('%s: the ladder is for reference, and no rung is theirs', async (_name, patch, rate) => {
    await sales(patch);
    expect(rows('Last 90 days')).toContain(rate);
    expect(screen.getByRole('region', { name: 'Sales ladder, for reference' })).toBeInTheDocument();
    expect(page()).not.toMatch(/You are here/);
  });

  it('does not invent a sale for a new hire', async () => {
    await sales({ hasLadderEvents: false, effectivePlans90d: 0, earlyCancels90d: 0, isNewHireGrace: true, effectiveRateBps: null });
    expect(rows('Last 90 days')).toEqual(['Qualifying plansStart with your first verified sale', 'Rate for eligible recurring plansThe new-hire grace period covers the quality requirement.Pending']);
    expect(page()).not.toMatch(/You are here|undefined|null|NaN/);
  });

  it('an older month says to which day it counts, the highest tier has no next, and before the ladder there was only a rate', async () => {
    await open('sales', { isCurrentMonth: false, ...lean({ salesLadder: { ...LADDER, asOfDate: '2026-11-30', plansToNextTier: 0, nextTierLabel: null, earlyCancels90d: 0, rateExamples: [] } }) });
    expect(rows('90 days to Nov 30, 2026')).toEqual(['Qualifying plans4', 'Rate for eligible recurring plans7.5%']);
    expect(screen.queryByRole('region', { name: /ladder|commission/ })).toBeNull();
    cleanup();
    await open('sales', lean({ salesLadder: null }));
    expect(screen.getByText('Sales tier data is unavailable for this month.')).toBeInTheDocument();
  });
});

it('Reviews: how many count, are paid and wait for pay, without an amount', async () => {
  await open('reviews');
  expect(rows('This month')).toEqual(['Verified reviews8', 'Paid5', 'Awaiting pay3']);
  expect(rows('How reviews count')[1]).toBe('No monthly cap. Waves pays review bonuses through payroll. Reviews do not affect your quality score.');
  expect(page()).not.toMatch(/\$/);
  cleanup();
  await open('reviews', { reviews: { ...BOARD.reviews, countedCount: 0, paidCount: 0, monthlyCapCount: 10 } });
  expect(rows('This month')).toEqual(['Verified reviews0']);
  expect(rows('How reviews count')[1]).toMatch(/^Monthly cap of 10\. /);
});
