// Independent look-ups overlap on the pool and run one by one on a transaction (one connection; overlapping savepoints undo each other).
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/application-limits', () => ({ checkLimits: jest.fn() }));
const limits = require('../services/application-limits');
const featureGates = require('../config/feature-gates');
const { v13VisitLimits } = require('../services/waveguard-plan-engine');
const { readsTogether } = require('../services/reads-together');

const tick = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// Reads that say how many were under way at once; the first ones answer last.
function reads(count) {
  const seen = { now: 0, most: 0 };
  const run = async (i) => {
    seen.now += 1;
    seen.most = Math.max(seen.most, seen.now);
    await tick((count - i) * 3);
    seen.now -= 1;
    return i;
  };
  return { seen, run, list: Array.from({ length: count }, (_, i) => () => run(i)) };
}

test.each([
  ['on the pool, all at once', {}, undefined, 5],
  ['on the pool, no more than the width', {}, 2, 2],
  ['on a transaction, one by one whatever the width', { isTransaction: true }, 4, 1],
])('%s, answered in the order given', async (_label, database, width, most) => {
  const { seen, list } = reads(5);
  await expect(readsTogether(database, list, width)).resolves.toEqual([0, 1, 2, 3, 4]);
  expect(seen.most).toBe(most);
});

describe('a lawn plan\'s application limits', () => {
  const product = (n) => ({ selected: true, product: { id: `p${n}`, name: `Product ${n}` } });
  const items = [product(1), product(2), product(1), product(3), { selected: false, product: { id: 'p9', name: 'Not chosen' } }];
  const service = { id: 'v1', customer_id: 'c1', scheduled_date: '2026-10-05' };
  const check = async (options, database = {}) => {
    const { seen, run } = reads(4);
    limits.checkLimits.mockImplementation(async (_customer, id) => {
      const n = Number(id.slice(1));
      await run(n);
      if (n === 2) throw new Error('read failed');
      return { uses: [{ n }], blocks: n === 3 ? [{ message: 'Limit reached' }] : [], warnings: [{ type: 'annual_max_apps', message: `last one ${n}` }] };
    });
    const found = await v13VisitLimits(database, service, items, new Map(), {}, options);
    return { most: seen.most, capped: [...found.capped], uses: [...found.uses], warnings: found.warnings.map(({ message }) => message) };
  };
  beforeEach(() => { limits.checkLimits.mockReset(); jest.spyOn(featureGates, 'lawnV13Live').mockReturnValue(true); });
  afterEach(() => jest.restoreAllMocks());

  test('say the same in the same order, one at a time or several, and check each product once', async () => {
    const { most, ...alone } = await check();
    expect(most).toBe(1);
    expect(limits.checkLimits).toHaveBeenCalledTimes(3);
    const { most: several, ...overlapped } = await check({ readWidth: 3 });
    expect(several).toBe(3);
    expect(overlapped).toEqual(alone);
    expect(alone.capped.map(([id]) => id)).toEqual(['p2', 'p3']);
    expect(alone.warnings).toEqual(['last one 1', 'last one 3']);
  });
});
