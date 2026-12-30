jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const { parseReentryProducts, reentryLabelSeed, withOnceDry } = require('../services/reentry-label-seed');

const ID = (n) => `00000000-0000-4000-8000-00000000000${n}`;
const approved = { approved_for_service_report: true, epa_reg_number: '432-1507', category: 'herbicide' };
const SPRAY = { id: ID(1), name: 'Fixture Spray', ...approved, rei_hours: 0, reentry_text: 'Keep people and pets off treated areas until sprays have dried.' };
const GRANULE = {
  id: ID(2), name: 'Fixture Granule', ...approved, category: 'fertilizer', rei_hours: null,
  reentry_summary: 'Stay off treated areas until the product has been watered in and the turf is dry.',
  post_application_watering: { mode: 'water_in', source: 'owner', water_in_inches: 0.25, water_in_by_hours: 24 },
};
const LONG = { id: ID(3), name: 'Fixture Long', ...approved, rei_hours: 12, reentry_text: null };
const GEL = { id: ID(5), name: 'Fixture Gel', ...approved, category: 'bait', reentry_summary: 'No re-entry wait for living spaces; leave placements undisturbed.' };
const TRAP = { id: ID(6), name: 'Fixture Glue Board', category: 'rodent_trap', approved_for_service_report: false };
const AIR_OUT = { ...SPRAY, id: ID(7), name: 'Fixture Air Out', epa_reg_number: '53883-335' };
const SILENT = { id: ID(4), name: 'Fixture Silent', ...approved, rei_hours: null, reentry_text: null };

// Both reads: the floor's (select) and the note's (orderBy).
function knexWith(rows) {
  const knex = () => ({ whereIn: (_c, ids) => {
    const found = rows.filter((row) => ids.includes(row.id));
    return { select: async () => found, orderBy: async () => found };
  } });
  knex.transaction = (fn) => fn(knex);
  return knex;
}
const seed = (...rows) => reentryLabelSeed(rows.map((row) => ({ productId: row.id, applicationMethod: row.method })), 30, knexWith(rows));

describe('the re-entry time from the picked products', () => {
  test.each([
    ['a spray whose label says until dry', [SPRAY], { minutes: 30, time: 'Once dry' }],
    ['a granule that is watered in is stricter than a spray', [SPRAY, GRANULE], { minutes: 30, time: 'Once watered in and dry' }],
    ['label hours alone', [LONG], { minutes: 720, time: '12 hours' }],
    ['label hours beside a condition say both', [SPRAY, LONG, GRANULE], { minutes: 720, time: '12 hours and once watered in and dry' }],
    ['a product with no confirmed label leaves the minutes the report counts down', [SPRAY, SILENT], { minutes: 30, time: '30 minutes' }],
    ['the longest known hours still stand beside it', [LONG, SILENT], { minutes: 720, time: '12 hours' }],
  ])('%s', async (_name, rows, expected) => {
    expect(await seed(...rows)).toEqual(expected);
  });

  test('no products, or none that resolve: no label seed', async () => {
    expect(await reentryLabelSeed([], 30, knexWith([]))).toBeNull();
    expect(await reentryLabelSeed([{ productId: ID(9) }], 30, knexWith([]))).toBeNull();
  });

  // The report does not call a granule "once dry" when nothing says whether it is watered in; neither does the line.
  test('a granule with no watering rule is not "once dry"; the same label sprayed is', async () => {
    const granule = { ...SPRAY, formulation: 'granular', irrigation_required: false };
    expect((await seed({ ...granule, method: 'granular_broadcast' })).time).toBe('30 minutes');
    expect((await seed({ ...SPRAY, method: 'spot_treatment' })).time).toBe('Once dry');
  });

  test('products are uuids with their method, each pair once', () => {
    expect(parseReentryProducts(`${ID(1)}:spot_treatment, ${ID(1)}:spot_treatment,x' OR 1=1,${ID(2)}`))
      .toEqual([{ productId: ID(1), applicationMethod: 'spot_treatment' }, { productId: ID(2) }]);
    expect(parseReentryProducts(undefined)).toEqual([]);
  });
});

// Every service but lawn (owner 2026-12-30): the completion marks the advisory it saves.
describe('a visit is "once dry" only when no product\'s label asks for more', () => {
  const advisory = { exterior_reentry_min: 30, interior_reentry_min: 120 };
  const mark = (rows, over = {}, serviceLine = 'pest', knex = knexWith(rows)) => withOnceDry(knex, {
    advisory: { ...advisory, ...over }, serviceLine, products: rows.map((row) => ({ productId: row.id, applicationMethod: 'perimeter_spray' })),
  });

  // A gel, a station, a glue board: nothing dries, so none of them holds a visit back.
  test.each([[[SPRAY, GEL]], [[SPRAY, TRAP]], [[GEL, TRAP]]])('products with no wait are passed over: %#', async (rows) => {
    expect(await mark(rows)).toHaveProperty('reentry_until_dry', true);
  });

  test('a label that says to air out rooms asks only for dry when nothing inside is treated', async () => {
    expect(await mark([AIR_OUT], { interior_reentry_min: 0 })).toHaveProperty('reentry_until_dry', true);
    const time = async (inside) => (await reentryLabelSeed([{ productId: AIR_OUT.id }], 30, knexWith([AIR_OUT]), { serviceLine: 'pest', inside })).time;
    expect(await time(true)).toBe('30 minutes');
    expect(await time(false)).toBe('Once dry');
  });

  test('marked, with both minutes left as they were', async () => {
    expect(await mark([SPRAY])).toEqual({ ...advisory, reentry_until_dry: true });
  });

  test.each([
    ['one product with no confirmed label', [SPRAY, SILENT]],
    ['a label that states hours', [SPRAY, LONG]],
    ['a label that says watered in and dry', [SPRAY, GRANULE]],
    ['no products', []],
    ['no wait on this service', [SPRAY], { exterior_reentry_min: 0, interior_reentry_min: 0 }],
    ['a bait whose label is not confirmed', [SPRAY, { ...GEL, approved_for_service_report: false }]],
    ['a lawn visit, which has its own rule', [SPRAY], {}, 'lawn'],
    ['a label that says to air out treated rooms for two hours', [SPRAY, AIR_OUT]],
    ['a product the catalog no longer holds', [SPRAY, LONG], {}, 'pest', knexWith([SPRAY])],
  ])('not marked: %s', async (_name, ...visit) => {
    expect(await mark(...visit)).not.toHaveProperty('reentry_until_dry');
  });

  test('not marked, and the completion goes on, when the label read fails or a product has no id', async () => {
    const broken = knexWith([]);
    broken.transaction = async () => { throw new Error('read failed'); };
    expect(await mark([SPRAY], {}, 'pest', broken)).toEqual(advisory);
    expect(await mark([SPRAY, { id: undefined }], {}, 'pest', knexWith([SPRAY]))).toEqual(advisory);
  });
});
