jest.mock('../models/db', () => jest.fn());

const {
  PLAN, RUN_END, EMAIL_LAST_DAY, LAST_DAY, toCaller, buildLsaSimulation, formatLsaSimulationLines, loadLsaSimulationLines,
} = require('../services/ads/lsa-simulation');
const { addDays } = require('../services/ads/lsa-practice');
const { DEFAULT_CUSTOMER_ID } = require('../services/ads/google-lsa')._private;

const call = (date, hour, over = {}) => ({ date, hour, minute: 5, answered: true, won: false, ...over });
const band = (low, high) => ({ calls: { low, mid: low, high } });
const base = {
  today: '2026-12-22', plan: { ...PLAN, end: RUN_END, openWeekBudget: 1000 }, doneDays: 0, weekBudget: 300.02, expected: { enough: band(6, 11), few: band(0, 3) }, performanceMax: false, otherBudget: null,
  matt: { places: 44, weeks: [{ week: '2027-01-04', booked: 21, open: 23, rideAlong: true }, { week: '2027-01-18', booked: 18, open: 26, rideAlong: false }] },
};
const MATT_LINE = 'Matt, week of Jan 4 (ride-along): 21 of 44 places booked, 23 open';
const practice = {
  kind: 'practice', days: [{ date: '2026-12-20', darkAt: null, spend: 0 }, { date: '2026-12-21', darkAt: { hour: 14, minute: 27 }, spend: 60 }, { date: '2026-12-22', darkAt: null, spend: 0 }],
  calls: [call('2026-12-21', 14, { minute: 27, answered: false })], totals: { calls: 1, spend: 60, missed: 1, customers: 0 },
  open: { calls: [call('2026-12-21', 16, { won: true })], totals: { calls: 2, spend: 120, missed: 1, customers: 1 } },
};
const real = (over = {}) => ({
  kind: 'real', costUntil: '2026-12-29', days: [{ date: '2026-12-28', spend: 60 }, { date: '2026-12-29', spend: 0 }, { date: '2026-12-30', spend: null }],
  calls: [call('2026-12-28', 10, { won: true })], totals: { calls: 1, spend: 60, missed: 0, customers: 1, firstSales: 250 }, ...over,
});

describe('lsa simulation: the lines of the morning email', () => {
  test('before the real ad: the practice ad with and without the $300 limit, and the open places of Matt', () => {
    expect(formatLsaSimulationLines({ ...base, ad: practice })).toEqual([
      'Practice yesterday: 2:27 PM missed ($60); then the ad was off until morning. Without the limit also 4:05 PM answered, became a customer',
      'Practice, Dec 20 to Dec 21: 1 paid call, $60, 1 missed, 0 new customers. No money spent',
      'Without the $300 limit, up to $1,000 a week: 2 paid calls, $120, 1 missed, 1 new customer',
      MATT_LINE,
    ]);
  });

  test('on the first day of the real ad there is nothing to compare yet', () => {
    const data = { ...base, today: PLAN.start, ad: real({ costUntil: null, days: [{ date: PLAN.start, spend: null }], calls: [], totals: { calls: 0, spend: 0, missed: 0, customers: 0 } }) };
    expect(formatLsaSimulationLines(data)).toEqual(['The real ad starts today', MATT_LINE]);
  });

  test('after that: the real ad next to what the same number of days may give', () => {
    const data = { ...base, today: '2026-12-30', doneDays: 2, expected: { enough: band(1, 2), few: band(0, 0) }, ad: real() };
    expect(formatLsaSimulationLines(data)).toEqual([
      'Real ad yesterday: no paid call',
      'Real ad, Dec 28 to Dec 29: 1 paid call, $60, 0 missed, 1 new customer, $250 first-visit sales',
      'Expected by now: 1 to 2 calls if $60 is enough, 0 if it is too low',
      MATT_LINE,
    ]);
  });

  test('a cost that Google has not sent yet is never shown as $0', () => {
    const days = [{ date: '2026-12-28', spend: null }, { date: '2026-12-29', spend: null }];
    const first = { ...base, today: '2026-12-29', doneDays: 1, ad: real({ costUntil: null, days, totals: { calls: 1, spend: 0, missed: 0, customers: 1 } }) };
    expect(formatLsaSimulationLines(first).slice(0, 2)).toEqual(['Real ad yesterday: 10:05 AM answered, became a customer', 'Real ad, Dec 28: 1 paid call, cost not in yet, 0 missed, 1 new customer']);
    const later = { ...base, today: '2026-12-30', doneDays: 2, ad: real({ costUntil: '2026-12-28', days: [{ date: '2026-12-28', spend: 60 }, { date: '2026-12-29', spend: null }, { date: '2026-12-30', spend: null }] }) };
    expect(formatLsaSimulationLines(later)[1]).toContain('$60 until Dec 28');
  });

  test('a call without a phone match is not called missed', () => {
    const data = { ...base, today: '2026-12-29', doneDays: 1, ad: real({ calls: [call('2026-12-28', 10, { answered: null })] }) };
    expect(formatLsaSimulationLines(data)[0]).toContain('10:05 AM not matched yet');
  });

  test('says when the ad no longer runs as planned', () => {
    const lines = formatLsaSimulationLines({ ...base, ad: practice, otherBudget: 500, performanceMax: true });
    expect(lines[4]).toBe("Google's budget is now $500 a week. The simulation still follows $300");
    expect(lines[5]).toBe('There is a Performance Max campaign in the account. Its calls and cost may not be in these numbers');
  });

  test('from Jan 4 it names the limit that Google has now, and an own week of Matt is no ride-along', () => {
    const data = { ...base, today: '2027-01-12', doneDays: 15, weekBudget: 1000.02, ad: real(), matt: { places: 44, weeks: base.matt.weeks.slice(1) } };
    expect(formatLsaSimulationLines(data).slice(-2)).toEqual(['The LSA limit is now $1,000 a week', 'Matt, week of Jan 18: 18 of 44 places booked, 26 open']);
    expect(formatLsaSimulationLines({ ...data, today: '2027-01-03' }).join()).not.toContain('The LSA limit is now');
  });

  test('ends on its own: no email line and no read after the last day, no panel after January', async () => {
    let reads = 0;
    const conn = { raw: () => { reads += 1; return Promise.reject(new Error('read after the last day')); } };
    expect(formatLsaSimulationLines({ ...base, today: '2027-01-19', ad: practice })).toEqual([]);
    expect(await loadLsaSimulationLines(conn, new Date('2027-01-19T10:30:00Z'))).toEqual([]);
    expect(await buildLsaSimulation({ conn, now: new Date('2027-02-01T12:00:00Z') })).toBeNull();
    expect(reads).toBe(0);
    expect([EMAIL_LAST_DAY, LAST_DAY]).toEqual(['2027-01-18', '2027-01-31']);
  });

  test('a database problem never blocks the email', async () => {
    const conn = Object.assign(() => { throw new Error('down'); }, { raw: () => Promise.reject(new Error('down')) });
    expect(await loadLsaSimulationLines(conn, new Date('2026-12-22T10:30:00Z'))).toEqual([]);
  });
});

// A database that answers with these rows: callers for the practice ad, leads and costs for the real ad, Matt's booked stops.
// `otherCampaigns` are older Local Services rows that the sync does not own.
const SYNCED = { lsa_customer_id: DEFAULT_CUSTOMER_ID.replace(/-/g, '') };
function fakeConn({ callers = [], leads = [], costs = [], campaign = {}, otherCampaigns = [], matt = [], syncedAt = '2026-12-23T11:10:00Z' }) {
  const row = { id: 1, platform: 'google_lsa', status: 'paused', daily_budget_current: '42.86', ...campaign, metadata: { ...SYNCED, ...campaign.metadata } };
  const query = (answer) => {
    const q = { where: () => q, whereBetween: () => q, orderBy: () => q, first: async () => answer, select: () => (Array.isArray(answer) ? Promise.resolve(answer) : q) };
    return q;
  };
  return Object.assign((table) => query({ ad_campaigns: [...otherCampaigns, row], job_health: { last_success_at: syncedAt } }[table] || costs), {
    raw: (sql, bindings) => (bindings ? Promise.resolve({ rows: bindings.start ? (bindings.account === SYNCED.lsa_customer_id ? leads : []) : bindings.from ? matt : callers }) : sql),
  });
}
const dailyCallers = (last, count, hours = [10]) => Array.from({ length: count }, (_, i) => hours.map((hour) => ({
  date: addDays(last, -i), hour, minute: 0, answered: true, lead: true, won: false, lawn: false, seconds: 90, pick: 0.25, pick2: 0.5, first_sale: 0,
}))).flat();

describe('lsa simulation: rows from the database', () => {
  const account = process.env.GOOGLE_LSA_CUSTOMER_ID;
  beforeAll(() => { delete process.env.GOOGLE_LSA_CUSTOMER_ID; });
  afterAll(() => { if (account !== undefined) process.env.GOOGLE_LSA_CUSTOMER_ID = account; });

  test('the practice ad shows today and 14 finished days, and its totals stop at yesterday', async () => {
    const data = await buildLsaSimulation({ conn: fakeConn({ callers: dailyCallers('2026-12-23', 120) }), now: new Date('2026-12-23T17:00:00Z') });
    expect([data.ad.days.length, data.ad.days[0].date, data.ad.days.at(-1).date]).toEqual([15, '2026-12-09', '2026-12-23']);
    expect([data.ad.calls.length, data.ad.totals.calls, data.otherBudget]).toEqual([15, 14, null]);
    expect(data.text).toMatchObject({
      today: 'Today, Dec 23: 10:00 AM answered ($60); then the ad was off until morning',
      sum: 'Practice, Dec 9 to Dec 22: 14 paid calls, $840, 0 missed, 0 new customers', warnings: [],
    });
    expect([data.text.days.length, data.text.days[0]]).toEqual([15, 'Wed Dec 9: 10:00 AM answered ($60); then the ad was off until morning']);
  });

  test('without the $300 limit the same callers buy more: the ad stays on after its first call', async () => {
    const callers = dailyCallers('2026-12-23', 120, [10, 15]).map((c, i) => ({ ...c, pick: 0.25 + i / 1e6, answered: c.hour === 10, won: c.hour === 10 }));
    const { ad, expected, text } = await buildLsaSimulation({ conn: fakeConn({ callers }), now: new Date('2026-12-23T17:00:00Z') });
    expect([ad.totals.calls, ad.totals.spend, ad.totals.missed]).toEqual([14, 840, 0]);
    expect([ad.open.totals.calls, ad.open.totals.spend, ad.open.totals.missed]).toEqual([28, 1680, 14]);
    expect([ad.open.calls.length, ad.open.calls.every((c) => c.hour === 15)]).toEqual([15, true]); // only the calls the $300 ad was off for
    expect([expected.enough.calls.high, expected.open.calls.high]).toEqual([14, 28]); // one a day, and both of the day
    expect(text.open).toBe('Without the $300 limit, up to $1,000 a week: 28 paid calls, $1,680, 14 missed, 14 new customers');
    expect(text.days[0]).toBe('Wed Dec 9: 10:00 AM answered, became a customer ($60); then the ad was off until morning. Without the limit also 3:00 PM missed');
  });

  test("Matt's next five weeks: from the ride-along, later from this week; more stops than places is 0 open", async () => {
    const matt = [{ week: '2027-01-04', booked: 21 }, { week: '2027-01-18', booked: 50 }];
    const read = async (now) => (await buildLsaSimulation({ conn: fakeConn({ callers: dailyCallers('2026-12-23', 120), matt }), now: new Date(now) })).matt.weeks;
    expect(await read('2026-12-23T17:00:00Z')).toEqual([
      { week: '2027-01-04', booked: 21, open: 23, rideAlong: true }, { week: '2027-01-11', booked: 0, open: 44, rideAlong: true },
      { week: '2027-01-18', booked: 50, open: 0, rideAlong: false }, { week: '2027-01-25', booked: 0, open: 44, rideAlong: false }, { week: '2027-02-01', booked: 0, open: 44, rideAlong: false },
    ]);
    expect((await read('2027-01-31T17:00:00Z'))[0].week).toBe('2027-01-25'); // a Sunday belongs to the week that ends
  });

  test('until Jan 3 another limit is a warning; from Jan 4 the simulation follows the limit that Google has', async () => {
    const callers = dailyCallers('2027-01-12', 150, [10, 15]).map((c, i) => ({ ...c, pick: 0.25 + i / 1e6 }));
    const read = async (now, daily) => {
      const { otherBudget, text, expected } = await buildLsaSimulation({ conn: fakeConn({ callers, campaign: { status: 'active', daily_budget_current: daily } }), now: new Date(now) });
      return [otherBudget, text.limit, expected.enough.calls.high];
    };
    expect(await read('2027-01-03T17:00:00Z', '142.86')).toEqual([1000, null, 6]); // 6 days, one call a day as planned
    expect(await read('2027-01-12T17:00:00Z', '142.86')).toEqual([null, 'The LSA limit is now $1,000 a week', 23]); // 7 days of one call, 8 days of two
    expect(await read('2027-01-12T17:00:00Z', '42.86')).toEqual([null, 'The LSA limit is now $300 a week', 15]); // never raised
  });

  test('a budget that Google did not send is unknown, never $0: no false warning, and no comparison that needs it', async () => {
    const read = (now) => buildLsaSimulation({ conn: fakeConn({ callers: dailyCallers('2027-01-12', 150), campaign: { status: 'active', daily_budget_current: null } }), now: new Date(now) });
    const before = await read('2027-01-03T17:00:00Z'); // these days follow the plan
    expect([before.weekBudget, before.otherBudget, before.text.warnings, before.expected.enough.calls.high]).toEqual([null, null, [], 6]);
    const after = await read('2027-01-12T17:00:00Z');
    expect([after.text.limit, after.expected]).toEqual([null, null]);
    expect(formatLsaSimulationLines(after).join()).not.toMatch(/Expected by now|LSA limit/);
  });

  test('the comparison ends on Jan 17 and is gone after the last email: a new limit would not fit those days', async () => {
    const read = (now) => buildLsaSimulation({ conn: fakeConn({ callers: dailyCallers('2027-01-20', 160), campaign: { status: 'active' }, syncedAt: now }), now: new Date(now) });
    const last = await read('2027-01-18T10:30:00Z');
    expect([last.doneDays, last.ad.days.at(-1).date, last.expected.enough.calls.high]).toEqual([21, '2027-01-17', 21]);
    const after = await read('2027-01-19T10:30:00Z');
    expect([after.doneDays, after.ad.days.length, after.expected]).toEqual([21, 21, null]);
  });

  test('the real ad: totals stop at yesterday, and the cost stops at the last day Google has sent', async () => {
    const lead = (date, over = {}) => ({ date, hour: 9, minute: 30, answered: true, won: false, first_sale: null, ...over });
    const conn = fakeConn({
      callers: dailyCallers('2026-12-31', 130),
      leads: [lead('2026-12-28', { won: true, first_sale: '99.50' }), lead('2026-12-29', { answered: false }), lead('2026-12-30', { answered: null }), lead('2026-12-31')],
      costs: [{ date: '2026-12-28', cost: '60.00' }, { date: '2026-12-29', cost: '58.00' }, { date: '2026-12-30', cost: '12.00' }],
      campaign: { status: 'active', updated_at: '2026-12-31T05:30:00Z' }, // the office renamed the ad on Dec 31, before the sync
      syncedAt: '2026-12-30T11:10:00Z', // the last sync ran on the morning of Dec 30
    });
    const data = await buildLsaSimulation({ conn, now: new Date('2026-12-31T17:00:00Z') });
    expect([data.doneDays, data.rangeDays, data.expected.enough.calls.high]).toEqual([3, 3, 3]);
    expect(data.ad).toMatchObject({ kind: 'real', costUntil: '2026-12-29', totals: { calls: 3, spend: 118, missed: 1, customers: 1, firstSales: 99.5 } });
    expect(data.ad.days.map((d) => d.spend)).toEqual([60, 58, null, null]);
    expect(data.text.today).toBe('Today, Dec 31: 9:30 AM answered');
    expect(data.text.sum).toBe('Real ad, Dec 28 to Dec 30: 3 paid calls, $118 until Dec 29, 1 missed, 1 new customer, $100 first-visit sales');
  });

  test('one new customer behind two paid calls is one customer and one first sale', async () => {
    const lead = (date, customer_id, over = {}) => ({ date, hour: 9, minute: 30, answered: true, won: true, first_sale: '150.00', customer_id, ...over });
    const leads = [lead('2026-12-28', 'a', { won: false }), lead('2026-12-28', 'a', { hour: 11 }), lead('2026-12-28', 'a', { hour: 15 }), lead('2026-12-29', 'b')];
    const { ad, text } = await buildLsaSimulation({ conn: fakeConn({ callers: dailyCallers('2026-12-31', 130), leads, campaign: { status: 'active' } }), now: new Date('2026-12-31T17:00:00Z') });
    expect(ad.totals).toMatchObject({ calls: 4, customers: 2, firstSales: 300 });
    expect(ad.calls.map((c) => c.won)).toEqual([false, true, false, true]);
    expect(JSON.stringify({ ad, text })).not.toContain('customer_id');
  });

  test('reads the campaign of the sync, never an older one typed in by hand or from an earlier account', async () => {
    const old = (id, metadata) => ({ id, platform: 'google_lsa', status: 'active', daily_budget_current: '10.00', metadata });
    const otherCampaigns = [old(7, null), old(8, { lsa_customer_id: '1112223333' })];
    const read = (campaign) => buildLsaSimulation({ conn: fakeConn({ callers: dailyCallers('2026-12-23', 120), otherCampaigns, campaign }), now: new Date('2026-12-23T17:00:00Z') });
    expect((await read({})).weekBudget).toBeCloseTo(300.02);
    expect(await read({ platform: 'other' })).toBeNull(); // no row of the sync: no panel
  });

  test('without one sync that worked, no cost is shown', async () => {
    const conn = fakeConn({ callers: dailyCallers('2026-12-31', 130), costs: [{ date: '2026-12-28', cost: '60.00' }], campaign: { status: 'active' }, syncedAt: null });
    const { ad, text } = await buildLsaSimulation({ conn, now: new Date('2026-12-31T17:00:00Z') });
    expect([ad.costUntil, ad.days.map((d) => d.spend)]).toEqual([null, [null, null, null, null]]);
    expect(text.sum).toContain('cost not in yet');
  });

  test('warns when the budget in Google is not the budget of the plan', async () => {
    const conn = fakeConn({ callers: dailyCallers('2026-12-23', 120, [10, 11]), campaign: { daily_budget_current: '71.43', metadata: { performance_max_present: true } } });
    const data = await buildLsaSimulation({ conn, now: new Date('2026-12-23T17:00:00Z') });
    expect(data.text.warnings).toHaveLength(2);
    expect(data.ad.totals.spend).toBe(840); // one $60 call a day, as planned: a new budget does not change finished days
  });

  test('Postgres sends numbers as text; a lead that is no customer has no sale', () => {
    const row = { date: '2026-12-21', hour: 9, minute: 0, answered: true, lead: true, won: true, lawn: false, seconds: '61', pick: '0.25', pick2: '0.5', first_sale: '99.50' };
    expect(toCaller(row)).toMatchObject({ seconds: 61, pick: 0.25, pick2: 0.5, firstSale: 99.5 });
    expect(toCaller({ ...row, won: false }).firstSale).toBe(0);
  });
});
