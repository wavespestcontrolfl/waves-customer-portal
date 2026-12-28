'use strict';
// What the flea card is given for treatment 1 and for day 14: the program's own mix, the equipment, the home's size and the next visit.
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
const mockHints = jest.fn();
jest.mock('../services/closeout-dosage-hints', () => ({ loadCloseoutDosageHints: (...args) => mockHints(...args) }));
const logger = require('../services/logger');
const { attachFleaCards, withFleaCard } = require('../services/flea-card');

// The first read is the visit, the second its follow-up.
const connWith = (nextDay) => Object.assign(() => {
  const q = { where: () => q, whereIn: () => q, orderBy: () => q, first: async (day) => (day ? nextDay && { day: nextDay } : { id: 'v1', customer_id: 'c1', scheduled_date: '2026-06-10' }) };
  return q;
}, { raw: (sql) => sql });
const visit = async (visitNumber, conn = connWith('2026-06-24')) => {
  const procedure = { programKey: 'flea', visitNumber };
  await attachFleaCards([procedure, null], 'v1', conn);
  return procedure.flea;
};
beforeEach(() => { jest.clearAllMocks(); mockHints.mockResolvedValue({ homeSqft: 1850 }); });

test('treatment 1 has both products at the program\'s strength, the size of the home and the day of the next visit', async () => {
  const card = await visit(1);
  expect(card).toMatchObject({ visit: 1, homeSqft: 1850, nextDay: '2026-06-24' });
  expect(card.products.map(({ name, amount, unit }) => [name, amount, unit])).toEqual([['Atticus Antapex WSG', 10, 'g'], ['Tekko Pro IGR', 0.66, 'fl oz']]);
});

test('day 14 has the spot spray only: no growth regulator and no Antapex cup', async () => {
  const card = await visit('2');
  expect(card.products.map(({ name, amount, unit }) => [name, amount, unit])).toEqual([['Onslaught FastCap', 0.5, 'fl oz']]);
  expect(Object.keys(card.gear)).toEqual(['bg_sprayer', 'flashlight', 'gloves', 'respirator', 'safety_glasses']);
});

test('every product and every piece of equipment has its picture, and the sprayer its steps', async () => {
  for (const card of [await visit(1), await visit(2)]) {
    expect([...card.products.map(({ picture }) => picture), ...Object.values(card.gear).map(({ photo }) => photo)].every(Boolean)).toBe(true);
    expect(card.gear.bg_sprayer.steps[0].title).toBe('Safety');
  }
});

test('a visit that cannot be read, or has no size or follow-up, still has its card', async () => {
  expect(await visit(1, () => { throw new Error('down'); })).toMatchObject({ visit: 1, homeSqft: null, nextDay: null });
  expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('[flea-card]'));
  mockHints.mockResolvedValue(null);
  expect(await visit(1, connWith(null))).toMatchObject({ homeSqft: null, nextDay: null });
});

test('only a flea procedure gets the card', async () => {
  const others = [{ programKey: 'cockroach', visitNumber: 1 }, { programKey: 'flea', visitNumber: null }];
  await attachFleaCards(others, 'v1', connWith(null));
  expect(others.map(({ flea }) => flea)).toEqual([undefined, undefined]);
});

test('an SOP shows the card for a flea visit, with no home in the library, and any other SOP stays as it is', async () => {
  const sop = { available: true, service: { programKey: 'flea', visitNumber: 1 } };
  expect((await withFleaCard(sop, connWith(null))).flea).toMatchObject({ homeSqft: null, nextDay: null, parts: ['Bring', 'Check', 'Mix', 'Spray', 'Finish'] });
  expect((await withFleaCard(sop, connWith(null), 'v1')).flea.homeSqft).toBe(1850);
  for (const other of [{ ...sop, service: { programKey: 'pest', visitNumber: 1 } }, { available: false }, null]) expect(await withFleaCard(other, connWith(null), 'v1')).toBe(other);
});
