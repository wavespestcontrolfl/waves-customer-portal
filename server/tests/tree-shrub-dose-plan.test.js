const { addressKey } = require('../services/customer-properties');
jest.mock('../services/tree-shrub-completion-defaults', () => ({ ...jest.requireActual('../services/tree-shrub-completion-defaults'), filterTreeShrubDefaults: jest.fn() }));
const { filterTreeShrubDefaults } = require('../services/tree-shrub-completion-defaults');
const { dosePlanForCard } = require('../services/tree-shrub-dose-plan');

const CARDS = [
  { id: 'snap', name: 'Snapshot 2.5TG' }, { id: 'palm', name: 'LESCO 8-0-12 Palm & Tropical Ornamental Fertilizer (#511542)' },
  { id: 'orn', name: 'LESCO 13-0-13 60% PolyPlus Landscape' }, { id: 'dipel', name: 'DiPel PRO DF' },
  { id: 'snap', name: 'Snapshot 2.5TG', addOnKey: 'area_addon_bed_pre_emergent' },
];
const FACTS = { serviceId: 'visit-1', serviceLine: 'tree_shrub' };
const VISIT = { id: 'visit-1', customer_id: 'c1', property_id: 'p1', scheduled_date: '2026-12-22' };
const home = (extra = {}) => ({ id: 'p1', customer_id: 'c1', active: true, address_line1: '100 Fixture St', city: 'Sarasota', zip: '34231', ...extra });
const measured = (property, saved) => ({ ...property, service_area_measurements: { addressKey: addressKey(property), ...saved } });

// Every read answers from one table of fixtures; a chain method returns the chain.
function makeDb(property) {
  const rows = { scheduled_services: [VISIT], customer_properties: property ? [property] : [] };
  return Object.assign((table) => {
    const result = rows[String(table).split(' ')[0]] || [];
    const chain = new Proxy(() => chain, { get: (_t, key) => {
      if (key === 'then') return (ok, no) => Promise.resolve(result).then(ok, no);
      if (key === 'first') return async () => result[0];
      return () => chain;
    } });
    return chain;
  }, { raw: (sql) => sql });
}
const planFor = async (property, facts = FACTS) => (await dosePlanForCard(facts, CARDS, makeDb(property))).treeShrubPlan;
const dose = (plan, id) => plan.doses.find((row) => row.productId === id);

beforeEach(() => filterTreeShrubDefaults.mockReset().mockResolvedValue({ entries: [], holds: [] }));

test('works out the pounds and level scoops for the beds and palms, never rounding up', async () => {
  const plan = await planFor(measured(home({ bed_sqft: 1200 }), { palms: { small: 1, medium: 2, large: 1 } }));
  expect(dose(plan, 'snap')).toEqual({ productId: 'snap', ifNeeded: false, basis: 'beds', cups: '1 cup per 100 sq ft', lb: 4, scoops: 4, skip: null });
  expect(dose(plan, 'orn')).toMatchObject({ ifNeeded: true, lb: 9, scoops: 9 });
  expect(dose(plan, 'palm')).toMatchObject({ basis: 'palms', lb: 4.5, scoops: 4.5 });
  expect(plan.doses).toHaveLength(3);
  expect(plan.beds).toEqual({ sqft: 1200, confirmed: false });
});

test('a reviewed bed size is confirmed', async () => {
  const saved = { areas: { beds: { sqft: 800, source: 'field', reviewedAt: '2026-12-01', reviewedBy: 't1' } } };
  expect((await planFor(measured(home({ bed_sqft: 800 }), saved))).beds).toEqual({ sqft: 800, confirmed: true });
});

test('a small or zero bed staff measured stands over an older, larger estimate', async () => {
  const saved = (sqft) => measured(home({ bed_sqft: sqft }), { estimateSizing: { bedSqFt: 1000 }, areas: { beds: { sqft, source: 'field', reviewedAt: '2026-12-01', reviewedBy: 't1' } } });
  const small = await planFor(saved(20));
  expect(small.beds).toEqual({ sqft: 20, confirmed: true });
  expect(dose(small, 'snap')).toMatchObject({ lb: 0.06, scoops: 0, skip: null });
  const none = await planFor(saved(0));
  expect(none.beds).toEqual({ sqft: 0, confirmed: true });
  expect(dose(none, 'snap')).toEqual({ productId: 'snap', ifNeeded: false, basis: 'beds', cups: '1 cup per 100 sq ft', skip: 'This property has no beds.' });
  expect(dose(none, 'palm').skip).toBeNull();
});

test('uses the size recorded for the address, then its estimate\'s, the same one the Complete sheet opens on', async () => {
  const { bedSizeOf } = require('../services/tree-shrub-fast-context');
  const priced = measured(home(), { estimateSizing: { bedSqFt: 800 } });
  for (const [property, sqft] of [[priced, 800], [{ ...priced, bed_sqft: 1200 }, 1200]]) {
    expect((await planFor(property)).beds).toEqual({ sqft, confirmed: false });
    expect(await bedSizeOf(property, makeDb(property))).toEqual({ sqft, confirmed: false });
  }
});

test('gives no amount without a bed size or palm sizes, and passes the count on file', async () => {
  const plan = await planFor(measured(home(), { estimateSizing: { palmCount: 6 } }));
  expect(dose(plan, 'snap')).toEqual({ productId: 'snap', ifNeeded: false, basis: 'beds', cups: '1 cup per 100 sq ft', skip: null });
  expect(dose(plan, 'palm')).toEqual({ productId: 'palm', ifNeeded: false, basis: 'palms', skip: null });
  expect(plan).toMatchObject({ palms: null, palmsOnFile: 6, beds: { sqft: null, confirmed: false } });
});

test('a product that is not due says why, judged at the visit property', async () => {
  filterTreeShrubDefaults.mockResolvedValue({ entries: [], holds: [{ name: CARDS[1].name, reason: 'The last palm feeding was less than three months ago.' }] });
  const plan = await planFor(home());
  expect(dose(plan, 'palm').skip).toBe('The last palm feeding was less than three months ago.');
  expect(dose(plan, 'snap').skip).toBeNull();
  expect(filterTreeShrubDefaults.mock.calls[0][0]).toMatchObject({ scheduled: { property_id: 'p1' }, zone: 'sarasota_venice' });
});

test('an unreadable history says to check, never that a product is due', async () => {
  filterTreeShrubDefaults.mockRejectedValue(new Error('down'));
  expect((await planFor(home())).doses.every((row) => /check before applying/.test(row.skip))).toBe(true);
});

test('adds nothing to another service, or without a property', async () => {
  expect(await planFor(home(), { ...FACTS, serviceLine: 'lawn' })).toBeUndefined();
  expect(await planFor(null)).toBeUndefined();
});
