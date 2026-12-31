'use strict';
// The morning read of the Dashboard (services/dashboard-reader.js): what the model may be sent, what of its answer is used, what it may cost.
const { chartFacts } = require('../services/dashboard-facts');
const llmCost = require('../services/llm-cost');
const { readDashboard, writtenHeadlines, headlineFault, CAP_USD } = require('../services/dashboard-reader');

const NOW = new Date('2026-12-28T10:30:00Z'); // 5:30 AM ET
// From here on, not only inside a test: `describe` reads the facts too, and they ask which month is still running.
jest.useFakeTimers({ now: NOW });
const months = [{ month: '2026-10-01', total: 5000 }, { month: '2026-11-01', total: 9000 }, { month: '2026-12-01', total: 775 }];
const FEEDS = {
  revenueByMonth: { months },
  capAlloc: { headline: {}, channels: [{ source: 'Google', planCustomers: 6 }, { source: 'Google Ads', planCustomers: 9 }] },
  cashForecast: { opening: { bank_usd: 9000 }, lowest: { booked: { week_start: '2027-01-03', usd: 1500 } }, week_ends: [{ booked: 4000 }, { booked: 1500 }] },
};
const CHECKS = [{ label: 'Money owed', meta: { number: { off: true, line: 'Money owed: $900 on 3 open bills. 1 open bill may be paid already (Pat (PJ) Doe INV-7).' } } }, { label: 'Broken', meta: {} }];

function memoryDb(state) {
  const store = { value: state ? JSON.stringify(state) : undefined };
  const conn = () => ({
    where: () => ({ first: async () => store }),
    insert: ({ value }) => ({ onConflict: () => ({ merge: async () => { store.value = value; } }) }),
  });
  conn.state = () => JSON.parse(store.value);
  return conn;
}
const idOf = (prompt, words) => prompt.split('\n').find((line) => line.includes(words)).split(' ')[0];
const answering = (write) => jest.fn(async (_route, { text }) => ({ ok: true, json: write(text), usage: { input_tokens: 3000, output_tokens: 2000 } }));
const run = (send, { conn = memoryDb(), checks = CHECKS } = {}) => readDashboard(conn, NOW, checks, { send, feeds: async () => FEEDS });

afterAll(() => jest.useRealTimers());
beforeEach(() => {
  process.env.GATE_DASHBOARD_READER = 'true';
  jest.spyOn(llmCost, 'loadPrices').mockResolvedValue({ map: new Map([[llmCost.normalizeModelId(require('../config/models').DASHBOARD_READER), { input: 4, output: 20, tiers: [] }]]) });
});
afterEach(() => { delete process.env.GATE_DASHBOARD_READER; jest.restoreAllMocks(); });

describe('the facts', () => {
  const [year] = chartFacts(FEEDS);

  test('mark the best month, and never call the month still running the lowest', () => {
    const fact = (about) => year.facts.find((f) => f.about === about);
    expect(year.key).toBe('revenue.Year');
    expect(fact('November')).toMatchObject({ text: 'November: $9,000 collected', rank: 'most' });
    expect(fact('October').rank).toBe('least');
    expect(fact('December')).toMatchObject({ text: 'December: $775 collected so far, the month is not over', rank: undefined });
  });

  test('name no winner when two tie', () => {
    const [tied] = chartFacts({ revenueByMonth: { months: months.map((m) => ({ ...m, total: 5000 })) } });
    expect(tied.facts.some((f) => f.rank)).toBe(false);
  });
});

describe('a headline', () => {
  const [year] = chartFacts(FEEDS);
  const [oct, nov] = ['October', 'November'].map((about) => year.facts.find((f) => f.about === about));
  const rise = year.facts.find((f) => f.dir === 'up');
  const fault = (say, fact) => headlineFault(say, fact, year.facts);

  test('is used when its facts hold all of it', () => {
    expect(fault('November brought in the most, $9,000', nov)).toBeNull();
    expect(fault('Collections rose $4,000 to $9,000', rise)).toBeNull();
  });
  test.each([
    ['a number no fact holds', 'number', 'November brought in the most, $9,500', [nov]],
    ['another month’s number', 'name', 'October brought in $9,000', [nov]],
    ['no month beside a month’s number', 'name', 'Collections reached $9,000', [nov]],
    ['two months’ numbers swapped', 'number', 'October brought in $9,000 and November $5,000', [oct]],
    ['a second month', 'name', 'November beat October with $9,000', [nov]],
    ['a change told backwards', 'number', 'Collections rose $9,000 to $4,000', [rise]],
    ['months told backwards', 'name', 'October rose $4,000 over November', [rise]],
    ['the wrong direction', 'claim', 'Collections fell $4,000 to $9,000', [rise]],
    ['a best month that is not', 'claim', 'October was the best month, $5,000', [oct]],
    ['a spelled-out number', 'words', 'November nearly doubled October', [nov]],
    ['a cause', 'words', 'November led because of $9,000 collected', [nov]],
    ['no fact at all', 'no such fact', 'November was a strong month', [undefined]],
    ['too many words', 'shape', `November brought in the most${' of all'.repeat(12)}`, [nov]],
  ])('is thrown away for %s', (_name, why, say, cited) => expect(fault(say, ...cited)).toBe(why));

  test('keeps a minus sign, a cost apart from a win, and what was lost apart from what was added', () => {
    const say = (words, fact) => headlineFault(words, fact, [fact]);
    const loss = { about: 'November', text: 'November: -20% profit after the owner\'s pay' };
    expect(say('November profit was 20%', loss)).toBe('number');
    expect(say('November profit was −20%', loss)).toBeNull();
    expect(say('Referral is the best, $300 for each customer', { about: 'Referral', rank: 'most', text: 'Referral: $300 for each plan customer' })).toBe('claim');
    expect(say('You added 4 plans this month', { text: 'Lost this month: 4 plans, $160 a month' })).toBe('claim');
  });

  test('naming Google Ads does not also name Google', () => {
    const chart = chartFacts(FEEDS).find((c) => c.key === 'customers.New');
    const ads = chart.facts.find((f) => f.about === 'Google Ads');
    expect(headlineFault('Google Ads won the most plan customers, 9 of 15', ads, chart.facts)).toBeNull();
  });
});

describe('the morning read', () => {
  const good = (prompt) => ({
    headlines: [
      { chart: 'revenue.Year', headline: 'November brought in the most, $9,000.', fact: idOf(prompt, 'November: $9,000') },
      { chart: 'customers.New', headline: 'Google won the most plan customers, 9 of 15', fact: idOf(prompt, 'Google: 6') },
      { chart: 'cash.Weeks', headline: 'Cash from booked work gets as low as $1,500', fact: idOf(prompt, 'Lowest cash') },
    ],
    wrong: [
      { looks_wrong: 'Money owed is $900 with 1 bill maybe paid.', likely_cause: 'A payment was not matched.', facts: [idOf(prompt, 'Money owed')] },
      { looks_wrong: 'Money owed is $12,000.', likely_cause: 'A guess.', facts: [idOf(prompt, 'Money owed')] },
    ],
  });

  test('keeps what its facts hold, and says how many notes were left out', async () => {
    const conn = memoryDb();
    const [section] = await run(answering(good), { conn });
    expect(section).toEqual({
      title: 'AI CHECK OF THE NUMBERS', need: 'fix',
      lines: ['Money owed is $900 with 1 bill maybe paid. Likely cause: A payment was not matched. From: Money owed: DIFFERS. Money owed: $900 on 3 open bills. 1 open bill may be paid already (…).', '1 more left out: it did not match the numbers.'],
    });
    const headlines = await writtenHeadlines({ owner: true }, conn);
    expect(Object.keys(headlines)).toEqual(['revenue.Year', 'cash.Weeks']);
    expect(headlines['revenue.Year']).toEqual({ say: 'November brought in the most, $9,000', feed: 'revenueByMonth', basis: { months: JSON.stringify(months) } });
    expect(Object.keys(await writtenHeadlines({}, conn))).toEqual(['revenue.Year']); // the forecast is the owner's alone
  });

  test('sends no name, even one with brackets in it', async () => {
    const send = answering(good);
    await run(send);
    const { text } = send.mock.calls[0][1];
    expect(text).toContain('Money owed: DIFFERS. Money owed: $900 on 3 open bills. 1 open bill may be paid already (…).');
    expect(text).not.toMatch(/Pat|PJ|Doe|INV-7/);
  });

  test('keeps the numbers of screens that differ', async () => {
    const send = answering(() => ({ headlines: [], wrong: [] }));
    const line = 'Active customers: the screens differ (Dashboard 214, Waves AI 1,631).';
    await run(send, { checks: [{ key: 'number_screens_customers', label: 'Active customers on every screen', meta: { number: { off: true, line } } }] });
    expect(send.mock.calls[0][1].text).toContain(line);
  });

  test('shows a fact that reads differently than it did yesterday', async () => {
    const send = answering(good);
    await run(send, { conn: memoryDb({ date: '2026-12-27', facts: ['revenue.Year October: $4,100 collected', 'revenue.Year November: $9,000 collected'] }) });
    const yesterday = send.mock.calls[0][1].text.split('READ DIFFERENTLY YESTERDAY')[1];
    expect(yesterday).toContain('October: $4,100');
    expect(yesterday).not.toContain('November');
  });

  test('is one call a day: the catch-up run uses what was written', async () => {
    const [conn, send] = [memoryDb(), answering(good)];
    expect(await run(send, { conn })).toEqual(await run(send, { conn }));
    expect(send).toHaveBeenCalledTimes(1);
    expect(conn.state().spentUsd).toBeCloseTo(0.052);
  });

  test('books the most a call can cost before it is sent, and stops at the day’s limit', async () => {
    const conn = memoryDb();
    let booked;
    const lost = jest.fn(async () => { booked = conn.state().spentUsd; return { ok: false }; }); // no usage: the call keeps its full price
    expect((await run(lost, { conn }))[0].lines).toEqual(['Did not run: the model did not answer.']);
    expect(booked).toBeGreaterThan(0.2);
    expect(conn.state().spentUsd).toBe(booked);
    for (let i = 0; i < 5; i += 1) await run(lost, { conn });
    expect(conn.state().spentUsd).toBeLessThanOrEqual(CAP_USD);
    expect(lost.mock.calls.length).toBeLessThan(3);
  });

  test('never calls a model whose price is not known', async () => {
    llmCost.loadPrices.mockResolvedValue({ map: new Map() });
    const send = answering(good);
    expect((await run(send))[0].lines).toEqual(['Did not run: its price is not known.']);
    expect(send).not.toHaveBeenCalled();
  });

  test('says so when it breaks, and the email still goes out', async () => {
    const send = jest.fn(async () => { throw new Error('no network'); });
    expect(await run(send)).toEqual([{ title: 'AI CHECK OF THE NUMBERS', lines: ['Did not run: something broke.'], need: 'broken' }]);
  });

  test('does nothing with the gate off, and an old morning’s headlines are not served', async () => {
    const send = answering(good);
    const conn = memoryDb({ date: '2026-12-27', headlines: { 'revenue.Year': { say: 'Old' } } });
    expect(await writtenHeadlines({ owner: true }, conn)).toEqual({});
    delete process.env.GATE_DASHBOARD_READER;
    expect(await run(send, { conn })).toEqual([]);
    expect(send).not.toHaveBeenCalled();
  });
});
