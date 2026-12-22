// The rules of the "one list" checks (owner 2026-12-21) that need no database: thresholds, missing data, wording.
const { gates } = require('../config/feature-gates');
const { checkAiSpend, checkPaidLeadWaits, fridayAdLine } = require('../services/morning-ops-audit-list-checks');
const { composeMorningOpsAuditEmail, _private: { selectSurfacedItems } } = require('../services/morning-ops-audit-email');
const { _private: { runCheck } } = require('../services/morning-ops-audit-checks');

const NOW = new Date('2026-12-18T10:30:00Z'); // Fri Dec 18, 5:30 AM ET
const costs = (...usd) => ({ priced: true, byLane: new Map(usd.map((v, i) => [`lane-${i}`, { usd: v }])) });
const aiSpend = (day, week) => checkAiSpend({}, NOW, async (from) => (from.toISOString() === '2026-12-17T05:00:00.000Z' ? day : week));

describe('AI spend for the day', () => {
  test('names a day at $15 or more and at least twice the average of the 7 days before', async () => {
    const { items } = await aiSpend(costs(12, 8), costs(35, 35));
    expect(items).toEqual([expect.objectContaining({
      key: 'ai-spend:2026-12-17', bucket: 'adam', urgent48h: true,
      title: 'AI spend was $20.00 on Dec 17', detail: 'Normal is $10.00 a day (average of the 7 days before)',
    })]);
  });

  test.each([
    ['under $15', costs(14.99), costs(7)],
    ['under twice the average', costs(19.99), costs(70)],
  ])('stays quiet %s', async (_label, day, week) => {
    expect((await aiSpend(day, week)).items).toEqual([]);
  });

  const unpriced = (usd, calls) => ({ priced: true, byLane: new Map([['lane-0', { usd, unpricedCalls: calls }]]) });

  test('a spike says how many calls had no price', async () => {
    expect((await aiSpend(unpriced(20, 30), unpriced(70, 140))).items[0].detail)
      .toBe('Normal is $10.00 a day (average of the 7 days before). Calls with no price are not counted: 30 that day, about 20 a day before');
  });

  test('a jump in calls with no price reads "did not report"; the normal number stays quiet', async () => {
    const jump = await runCheck('ai_spend_total', 'AI spend', () => aiSpend(unpriced(5, 401), unpriced(35, 1400)));
    expect(jump).toMatchObject({ ok: false, error: 'did not report' });
    expect((await aiSpend(unpriced(5, 230), unpriced(35, 1400))).items).toEqual([]);
    expect((await aiSpend(unpriced(5, 99), unpriced(35, 0))).items).toEqual([]);
  });

  test('a day with no ledger rows or no prices reads "did not report", never clean', async () => {
    for (const day of [costs(), { ...costs(20), priced: false }]) {
      const check = await runCheck('ai_spend_total', 'AI spend', () => aiSpend(day, costs(70)));
      expect(check).toMatchObject({ ok: false, error: 'did not report', items: [] });
    }
  });
});

describe('a paid ad lead waiting for a call back', () => {
  const prior = gates.callCommitments;
  beforeEach(() => { gates.callCommitments = true; });
  afterAll(() => { gates.callCommitments = prior; });
  const row = { callId: 'call-1', dueAt: '2026-12-16T15:00:00Z', campaign: 'Search ads' };

  test('asks for leads due over 24 hours ago and pins the line above the 5-line cap', async () => {
    const load = jest.fn(async () => [row]);
    const conn = {};
    const { items } = await checkPaidLeadWaits(conn, NOW, load);
    expect(load).toHaveBeenCalledWith(conn, new Date('2026-12-17T10:30:00Z'));
    expect(items).toEqual([expect.objectContaining({
      title: '1 paid ad lead waits over 24 hours for a call back', detail: 'Oldest: Search ads, due Dec 16',
      urgent48h: true, priorityPin: true,
    })]);
    expect((await checkPaidLeadWaits(conn, NOW, async () => [])).items).toEqual([]);
  });

  test('with call promises off it reads "did not report", never clean', async () => {
    gates.callCommitments = false;
    const check = await runCheck('paid_lead_waits', 'Paid leads', () => checkPaidLeadWaits({}, NOW, async () => []));
    expect(check).toMatchObject({ ok: false, error: 'did not report' });
  });
});

describe('the Friday ad line', () => {
  const connWith = (...successAt) => () => {
    const names = ['google-ads-sync', 'google-lsa-sync'];
    const q = { whereIn: () => q, select: async () => successAt.map((at, i) => ({ job_name: names[i], last_success_at: at })) };
    return q;
  };
  const results = (spend, booked, lsa) => jest.fn(async () => ({
    totals: { spend, booked }, rows: [{ platform: 'google_ads', spend: spend - lsa }, { platform: 'google_lsa', spend: lsa }],
  }));
  const YESTERDAY = '2026-12-17T11:00:00Z';

  test('covers the 7 days that end two days back, with cost per won customer and pace against $300', async () => {
    const load = results(320, 4, 240);
    const line = await fridayAdLine(connWith(YESTERDAY, YESTERDAY), NOW, load);
    expect(load).toHaveBeenCalledWith(expect.objectContaining({ since: '2026-12-10', until: '2026-12-16' }));
    expect(line).toBe('Ads, Dec 10 to Dec 16: $320.00 spent, 4 won, $80.00 per won customer. Local Service Ads: $240.00 of $300 a week (80%).');
  });

  test('gives no cost per won customer when nothing was won', async () => {
    expect(await fridayAdLine(connWith(YESTERDAY, YESTERDAY), NOW, results(20, 0, 0)))
      .toBe('Ads, Dec 10 to Dec 16: $20.00 spent, 0 won. Local Service Ads: $0.00 of $300 a week (0%).');
  });

  test.each([
    ['one import did not run since the last day covered', ['2026-12-16T11:00:00Z', YESTERDAY]],
    ['one import has no record', [YESTERDAY]],
  ])('reads "did not report" when %s', async (_label, successAt) => {
    expect(await fridayAdLine(connWith(...successAt), NOW, results(1, 1, 1))).toBe('Ads, Dec 10 to Dec 16: did not report.');
  });
});

describe('a wait with no dollars stays in STILL OPEN', () => {
  const wait = { key: 'review-waits:a', bucket: 'adam', title: '2 Google reviews', detail: 'Lowest: 1 star', dollarImpact: 0, urgent48h: false, alwaysOpen: true };
  const old = [500, 400, 300, 200].map((d) => ({ key: `old-${d}`, bucket: 'office', title: `Bill ${d}`, dollarImpact: d, urgent48h: false }));

  test.each([['new', []], ['already seen', [wait.key]]])('when it is %s, beside the 3 biggest old dollar items', (_label, seen) => {
    const out = composeMorningOpsAuditEmail({
      checks: [{ key: 'k', label: 'K', ok: true, items: [wait, ...old], meta: {} }],
      isFriday: false, priorState: { seenKeys: [...old.map((i) => i.key), ...seen] }, autoDispatchNote: 'ok', nowDate: NOW,
    });
    expect(out.text).toContain('STILL OPEN (4):\n- Bill 500');
    expect(out.text).toContain('- 2 Google reviews: Lowest: 1 star');
    expect(out.text).not.toContain('ADAM DECIDES');
    expect(out.text).toContain('Old backlog: 1 standing (unchanged) · $200');
  });

  test('on day 1 too', () => {
    const { surfaced, stillOpen } = selectSurfacedItems([wait], null);
    expect([surfaced, stillOpen]).toEqual([[], [wait]]);
  });
});
