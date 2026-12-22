const {
  PROSPECT_SHARE, addDays, standIns, prepare, playAd, pastRange, band,
} = require('../services/ads/lsa-practice');

const PRICE = { pest: 50, lawn: 30 };
const caller = (date, hour, over = {}) => ({
  date, hour, minute: 0, answered: true, seconds: 90, lead: true, won: false, pick: 0, pick2: 0, firstSale: 0, lawn: false, ...over,
});
const everyone = { price: PRICE, perDay: Infinity };
const play = (callers, ad) => playAd(prepare(callers), { ...everyone, ...ad });

/** One caller at the start of every ad hour, on each day of the range. */
function busyDays(from, to) {
  const out = [];
  for (let d = from; d <= to; d = addDays(d, 1)) for (let h = 7; h < 19; h += 1) out.push(caller(d, h));
  return out;
}

describe('lsa practice run: who stands in for an LSA caller', () => {
  test('an answered caller counts only when they wanted service', () => {
    expect(standIns([caller('2026-01-05', 9), caller('2026-01-05', 10, { lead: false })])).toHaveLength(1);
  });

  test('a missed caller counts only after more than 20 seconds (what Google charges for)', () => {
    const missed = (seconds) => caller('2026-01-05', 9, { answered: false, lead: false, seconds });
    expect(standIns([missed(20), missed(21)]).map((c) => c.seconds)).toEqual([21]);
  });

  test('a part of the missed callers counts, by their fixed number; one who left a lead always counts', () => {
    const missed = (pick2, lead = false) => caller('2026-01-05', 9, { answered: false, lead, pick2 });
    const counted = standIns([missed(0), missed(PROSPECT_SHARE - 0.01), missed(PROSPECT_SHARE), missed(0.99), missed(0.98, true)]);
    expect(counted.map((c) => c.pick2)).toEqual([0, PROSPECT_SHARE - 0.01, 0.98]);
  });

  test('calls outside 7 AM to 7 PM never count', () => {
    expect(standIns([6, 7, 18, 19].map((h) => caller('2026-01-05', h))).map((c) => c.hour)).toEqual([7, 18]);
  });
});

describe('lsa practice run: when the ad shows and what it costs', () => {
  test('goes dark once the calls of the day used up its money, like the one real day', () => {
    // $70 a day, $50 a call: the first call leaves $20, the second one uses it up, the third one never comes through.
    const r = play([caller('2026-01-05', 9), caller('2026-01-05', 12, { minute: 41 }), caller('2026-01-05', 15)], { from: '2026-01-05', to: '2026-01-05', dayBudget: 70 });
    expect(r.totals).toMatchObject({ calls: 2, spend: 100 });
    expect(r.days[0].darkAt).toEqual({ hour: 12, minute: 41 });
  });

  test('each day has its own money; with carry an overspent day is paid back by the next days', () => {
    const days = ['2026-01-05', '2026-01-06', '2026-01-07'];
    const callers = days.map((d) => caller(d, 9));
    const ad = { from: days[0], to: days[2], dayBudget: 25 };
    expect(play(callers, ad).totals.calls).toBe(3);
    // 25 - 50 = -25, then 0 (dark all day), then 25 (shows again).
    expect(play(callers, { ...ad, carry: true }).days.map((d) => [d.calls, d.darkAt === 'all day'])).toEqual([[1, false], [0, true], [1, false]]);
  });

  test('a limit that goes up on a day counts from that day', () => {
    // $50 a call: one call uses up $40 a day, two use up $100. From the third day the limit is $100.
    const ad = { from: '2026-01-05', to: '2026-01-08', dayBudget: (n) => (n < 2 ? 40 : 100) };
    expect(play(busyDays(ad.from, ad.to), ad).days.map((d) => d.calls)).toEqual([1, 1, 2, 2]);
  });

  test('unused money is lost at the end of the day; with carry it is kept, but never more than one week of it', () => {
    const ad = { from: '2026-01-02', to: '2026-01-31', dayBudget: 50 };
    expect(play(busyDays('2026-01-31', '2026-01-31'), ad).totals.spend).toBe(50);
    expect(play(busyDays('2026-01-31', '2026-01-31'), { ...ad, carry: true }).totals.spend).toBe(350);
  });

  test('with carry, two weeks cost at most the average budget plus the one call that crosses it', () => {
    const { totals } = play(busyDays('2026-01-05', '2026-01-18'), { from: '2026-01-05', to: '2026-01-18', dayBudget: 40, carry: true });
    expect(totals.spend).toBeGreaterThan(14 * 40 - 1);
    expect(totals.spend).toBeLessThanOrEqual(14 * 40 + PRICE.pest);
  });

  test('a month never costs more than daily budget x 30.4 plus the one call that crosses it', () => {
    const { totals, days } = play(busyDays('2026-01-01', '2026-02-01'), { from: '2026-01-01', to: '2026-02-01', dayBudget: 40 });
    const january = totals.spend - days.at(-1).spend;
    expect(january).toBeGreaterThan(40 * 30.4 - 1);
    expect(january).toBeLessThan(40 * 30.4 + PRICE.pest);
    expect(days.at(-2).darkAt).toBe('all day');
    expect(days.at(-1).spend).toBe(PRICE.pest); // a new month starts with new money
  });

  test('lawn callers cost the lawn price', () => {
    const r = play([caller('2026-01-05', 9, { lawn: true })], { from: '2026-01-05', to: '2026-01-05', dayBudget: 100 });
    expect(r.totals.spend).toBe(PRICE.lawn);
  });
});

describe('lsa practice run: how many calls Google sends', () => {
  const twoADay = Array.from({ length: 28 }, (_, i) => addDays('2025-12-08', i)).flatMap((d) => [caller(d, 9), caller(d, 10)]);
  const day = { from: '2026-01-05', to: '2026-01-05', dayBudget: 5000 };
  const ten = Array.from({ length: 10 }, (_, i) => caller('2026-01-05', 9, { minute: i, pick: i / 10 }));
  const picks = (perDay, callers = [...twoADay, ...ten]) => play(callers, { ...day, perDay }).calls.map((c) => c.pick);

  test('1 call a day from 2 callers a day lets half of them through', () => {
    expect(picks(1)).toEqual([0, 0.1, 0.2, 0.3, 0.4]);
  });

  test('fewer calls are a part of more calls, never other callers', () => {
    expect(picks(0.4)).toEqual([0, 0.1]);
    expect(picks(0)).toEqual([]);
    expect(picks(5)).toHaveLength(10);
  });

  test('a finished day never changes when new callers ring later', () => {
    const later = Array.from({ length: 30 }, (_, i) => caller(addDays('2026-01-06', i % 5), 9 + (i % 6)));
    expect(picks(1, [...twoADay, ...ten, ...later])).toEqual(picks(1));
  });
});

describe('lsa practice run: results', () => {
  const callers = [
    caller('2026-01-05', 9, { won: true, firstSale: 100 }),
    caller('2026-01-05', 10, { answered: false, seconds: 40 }),
    caller('2026-01-06', 9),
  ];

  test('adds up the real results of the callers', () => {
    expect(play(callers, { from: '2026-01-05', to: '2026-01-06', dayBudget: 500 }).totals).toEqual({
      calls: 3, spend: 150, missed: 1, customers: 1, firstSales: 100,
    });
  });

  test('the same input always gives the same answer', () => {
    const range = () => pastRange(prepare(callers), { ...everyone, from: '2026-01-01', to: '2026-01-10', length: 3, dayBudget: 60, target: 50 });
    expect(range()).toEqual(range());
    expect(range().stretches).toBe(8);
    expect(range().reachesTarget).toBeGreaterThan(0);
  });

  test('a range plays both ways Google may treat an overspent day', () => {
    const daily = ['2026-01-05', '2026-01-06', '2026-01-07'].map((d) => caller(d, 9));
    // $25 a day, $50 a call: with carry 2 calls in 3 days, without it 3.
    const range = pastRange(prepare(daily), { ...everyone, from: '2026-01-05', to: '2026-01-07', length: 3, dayBudget: 25, lucks: 2 });
    expect(range.calls).toMatchObject({ low: 2, high: 3 });
  });

  test('no full stretch gives null, not a zero result', () => {
    expect(pastRange(prepare(callers), { ...everyone, from: '2026-01-05', to: '2026-01-06', length: 14, dayBudget: 60 })).toBeNull();
  });

  test('the range holds the middle 8 of 10', () => {
    expect(band([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10])).toEqual({ low: 1, mid: 5, high: 9 });
  });
});
