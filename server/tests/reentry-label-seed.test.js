jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const { parseProductIds, reentryLabelSeed } = require('../services/reentry-label-seed');

const ID = (n) => `00000000-0000-4000-8000-00000000000${n}`;
const approved = { approved_for_service_report: true, epa_reg_number: '432-1507', category: 'herbicide' };
const SPRAY = { id: ID(1), name: 'Fixture Spray', ...approved, rei_hours: 0, reentry_text: 'Keep people and pets off treated areas until sprays have dried.' };
const GRANULE = {
  id: ID(2), name: 'Fixture Granule', ...approved, category: 'fertilizer', rei_hours: null,
  reentry_summary: 'Stay off treated areas until the product has been watered in and the turf is dry.',
  post_application_watering: { mode: 'water_in', source: 'owner', water_in_inches: 0.25, water_in_by_hours: 24 },
};
const LONG = { id: ID(3), name: 'Fixture Long', ...approved, rei_hours: 12, reentry_text: null };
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
const seed = (...rows) => reentryLabelSeed(rows.map((row) => row.id), knexWith(rows));

describe('the re-entry countdown seed from the picked products', () => {
  test.each([
    ['a spray whose label says until dry', [SPRAY], { minutes: 0, note: 'Label: keep off until dry.' }],
    ['a granule that is watered in is stricter than a spray', [SPRAY, GRANULE], { minutes: 0, note: 'Label: keep off until watered in and dry.' }],
    ['label hours alone', [LONG], { minutes: 720, note: 'Label: 12 hours (Fixture Long).' }],
    ['label hours beside a condition say both', [SPRAY, LONG, GRANULE], { minutes: 720, note: 'Label: 12 hours (Fixture Long). Label: keep off until watered in and dry.' }],
    ['label hours never hide a product that is not confirmed', [LONG, SILENT], { minutes: 720, note: 'Label: 12 hours (Fixture Long). Label re-entry time not confirmed: Fixture Silent.' }],
    ['a product with no label time is named, never guessed', [SPRAY, SILENT], { minutes: 0, note: 'Label re-entry time not confirmed: Fixture Silent.' }],
  ])('%s', async (_name, rows, expected) => {
    expect(await seed(...rows)).toEqual(expected);
  });

  test('no products, or none that resolve: no label seed', async () => {
    expect(await reentryLabelSeed([], knexWith([]))).toBeNull();
    expect(await reentryLabelSeed([ID(9)], knexWith([]))).toBeNull();
  });

  test('product ids are uuids only, each once', () => {
    expect(parseProductIds(`${ID(1)}, ${ID(1)},x' OR 1=1,${ID(2)}`)).toEqual([ID(1), ID(2)]);
    expect(parseProductIds(undefined)).toEqual([]);
  });
});
