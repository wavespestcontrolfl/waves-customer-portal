// What a product's job card says about its yearly limit and label (services/product-card-facts.js). The counts themselves are
// proven against PostgreSQL in lawn-v13-count-caps.db.test.js.
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/waveguard-plan-engine', () => ({ loadVisitForPlan: jest.fn(), v13VisitLimits: jest.fn(), v13ProtocolRows: jest.fn(() => new Map()) }));
const engine = require('../services/waveguard-plan-engine');
const { attachProductFacts, yearUseOf, labelFactsOf } = require('../services/product-card-facts');

const visitDay = '2026-12-23';
const count = (current, max = 2, when = 'this year') => ({ type: 'annual_max_apps', limit: max, current, max, violated: current >= max, when });
const amount = (current, violated = current >= 100) => ({ type: 'annual_max_rate', limit: 1, current, max: 100, violated, when: 'this year' });
const interval = (current, violated) => ({ type: 'min_interval_days', limit: 28, current, max: violated == null ? undefined : 28, violated: violated === true, when: 'this year' });

describe('yearUseOf', () => {
  test.each([
    ['none used', [count(0)], '0 of 2 used this year', null],
    ['one used', [count(1)], '1 of 2 used this year', null],
    ['one used in a rolling year', [count(1, 2, 'in the last 365 days')], '1 of 2 used in the last 365 days', null],
    ['at the limit', [count(2, 2, 'in the last 365 days')], '2 of 2 used', 'Yearly limit reached.'],
    ['amount only, some used', [amount(65)], '65% of the yearly amount used', null],
    ['amount only, the next one goes over', [amount(65, true)], '65% of the yearly amount used', 'One more goes over the yearly limit.'],
    ['amount only, none used', [amount(0)], undefined, undefined],
    ['the count and the amount agree: said once', [count(2), amount(100)], '2 of 2 used', 'Yearly limit reached.'],
    ['two counts: the one with less left', [count(0), count(1, 1)], '1 of 1 used', 'Yearly limit reached.'],
    ['too soon, across the new year', [count(1), interval(10, true)], '1 of 2 used', 'Next allowed January 10.'],
    ['the year is used up: no next date', [count(2), interval(10, true)], '2 of 2 used', 'Yearly limit reached.'],
  ])('%s', (_name, uses, text, alert) => {
    const found = yearUseOf({ uses, visitDay });
    expect(found?.text).toBe(text);
    expect(found?.alert).toBe(alert);
  });

  test('a failed read says so; a ban speaks for itself; no limit says nothing', () => {
    expect(yearUseOf({ blocks: [{ message: 'Celsius WG: application limits could not be read.' }], visitDay }).alert).toBe('Yearly limit could not be checked.');
    expect(yearUseOf({ blocks: [{ type: 'lawn_prohibited', message: 'Not for home lawns.' }], visitDay }).alert).toBe('Not for home lawns.');
    expect(yearUseOf({ visitDay })).toBeNull();
  });

  test('the sheet also gets the amount beside a count, and the days between treatments even before the first one', () => {
    expect(yearUseOf({ uses: [count(1), amount(50), interval()], visitDay }).details).toEqual(['50% of the yearly amount used', 'At least 28 days between treatments']);
  });
});

describe('labelFactsOf', () => {
  test('the wind printed is the lower of the one on file and the label\'s line for every use', () => {
    const wind = (epa, onFile) => labelFactsOf({ id: 'p', epa_reg_number: epa, label_verified_at: '2026-07-12' }, undefined, () => ({ maxWindMph: onFile })).find((line) => /^Wind/.test(line));
    expect(wind('101563-141', 15)).toBe('Wind up to 10 mph');
    expect(wind('101563-141', null)).toBe('Wind up to 10 mph');
    expect(wind('100-1066', 12)).toBe('Wind up to 12 mph');
    // A line for one use (termite, near water) is not the product's limit.
    expect(wind('53883-92', 15)).toBe('Wind up to 15 mph');
    expect(wind('432-1217', null)).toBeUndefined();
  });

  const product = { id: 'p', epa_reg_number: '1-2' };
  const limitsOf = () => ({ minTempF: 50, maxTempF: 90, maxWindMph: 10, rainFreeHours: 1 });
  test('a verified label gives its limits; an unverified one only its number', () => {
    expect(labelFactsOf({ ...product, label_verified_at: '2026-07-12' }, undefined, limitsOf)).toEqual(['No rain for 1 hour', 'Wind up to 10 mph', '50 to 90°F', 'EPA 1-2']);
    expect(labelFactsOf(product, undefined, limitsOf)).toEqual(['EPA 1-2']);
    // The wind limit the card's warning already gives is not said twice (owner 2026-12-26).
    expect(labelFactsOf({ ...product, label_verified_at: '2026-07-12' }, undefined, limitsOf, '12 mph wind at 1 PM. No spraying above 10 mph.')).toEqual(['No rain for 1 hour', '50 to 90°F', 'EPA 1-2']);
    expect(labelFactsOf({ ...product, label_verified_at: '2026-07-12' }, undefined, limitsOf, '110 mph wind at 1 PM. No spraying above 15 mph.')).toContain('Wind up to 10 mph');
  });
  test('no limit on file is not a limit of zero', () => {
    expect(labelFactsOf({ id: 'p', label_verified_at: '2026-07-12' }, undefined, () => ({ minTempF: null, maxTempF: null, maxWindMph: null, rainFreeHours: null }))).toEqual([]);
  });
});

describe('attachProductFacts', () => {
  const card = (id, extra = {}) => ({ id, name: id, conditional: true, lawnDose: {}, ...extra });
  const cards = [card('spot'), card('ticked', { conditional: false, planOption: true }), card('step', { bermudaStep: true }), card('base', { conditional: false }), { id: 'addon', conditional: true }];
  const catalog = cards.map(({ id }) => ({ id, name: id }));
  const attach = () => attachProductFacts(cards, { catalog, labelSources: {}, limitsOf: () => ({}), serviceId: 'svc', dbh: () => {} });

  test('reads the plan\'s own limits for the products a technician picks, ticked or not, the Bermuda step apart', async () => {
    engine.loadVisitForPlan.mockResolvedValue({ id: 'svc', scheduled_date: visitDay });
    engine.v13VisitLimits.mockImplementation(async (_db, _visit, items) => ({ capped: new Map(), uses: new Map(items.map((item) => [item.product.id, [count(1)]])) }));
    const out = await attach();
    expect(out.filter((c) => c.yearUse).map((c) => c.id)).toEqual(['spot', 'ticked', 'step']);
    expect(engine.v13VisitLimits.mock.calls.map(([, , items]) => items.map((item) => [item.product.id, item.bermudaStep]))).toEqual([[['spot', undefined], ['ticked', undefined]], [['step', true]]]);
  });

  test('a failed read marks every one of them and keeps the card', async () => {
    engine.loadVisitForPlan.mockRejectedValue(new Error('down'));
    const out = await attach();
    expect(out).toHaveLength(5);
    expect(out.filter((c) => c.yearUse?.alert === 'Yearly limit could not be checked.').map((c) => c.id)).toEqual(['spot', 'ticked', 'step']);
  });
});
