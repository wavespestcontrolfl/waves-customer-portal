'use strict';
// What the bed bug card is given for each visit: the program's own mix and dust, the equipment, and the day of the next visit.
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
const logger = require('../services/logger');
const { attachBedBugCards, withBedBugCard } = require('../services/bed-bug-card');

// The first read is the visit; each one after it looks for a later visit booked from `source`.
const connWith = (days = {}, visit = {}) => Object.assign(() => {
  let source = null;
  const q = {
    where: (by) => { if (typeof by === 'function') by({ where: (link) => { source = link.parent_service_id; return { orWhere: () => {} }; } }); return q; },
    whereIn: () => q, orderBy: () => q,
    first: async (day) => (day ? days[source] && { day: days[source] } : { id: 'v1', scheduled_date: '2026-06-10', ...visit }),
  };
  return q;
}, { raw: (sql) => sql });
const cardOf = async (visitNumber, conn = connWith()) => {
  const procedure = { programKey: 'bed_bug', visitNumber };
  await attachBedBugCards([procedure, null], 'v1', conn);
  return procedure.bedBug;
};
beforeEach(() => jest.clearAllMocks());

test('a treatment has Crossfire at the program\'s strength and the dust, and the inspection has neither', async () => {
  for (const visit of [2, '3']) {
    expect(await cardOf(visit)).toMatchObject({ mix: { name: 'MGK Crossfire Bed Bug Concentrate', amount: 13, unit: 'fl oz' }, dust: { name: 'CimeXa Insecticide Dust', dose: '2 oz per 100 sq ft' }, parts: ['Bring', 'Check', 'Mix', 'Treat', 'Finish'] });
  }
  expect(await cardOf(1)).toMatchObject({ mix: null, dust: null, parts: ['Bring', 'Check', 'Grade', 'Finish'] });
});

test('every product and every piece of equipment has its picture, and the sprayer its steps', async () => {
  for (const card of [await cardOf(1), await cardOf(2), await cardOf(3)]) {
    expect([card.mix, card.dust].filter(Boolean).every(({ picture }) => picture)).toBe(true);
    expect(Object.values(card.gear).every(({ photo }) => photo)).toBe(true);
  }
  expect((await cardOf(2)).gear.bg_sprayer.steps[0].title).toBe('Safety');
});

test('the next visit is the one booked from this visit, else the one booked beside it from treatment 1', async () => {
  expect((await cardOf(2, connWith({ v1: '2026-06-24' }))).nextDay).toBe('2026-06-24');
  expect((await cardOf(3, connWith({ first: '2026-07-08' }, { parent_service_id: 'first' }))).nextDay).toBe('2026-07-08');
  expect((await cardOf(3)).nextDay).toBeNull();
});

test('a visit that cannot be read still has its card', async () => {
  expect(await cardOf(2, () => { throw new Error('down'); })).toMatchObject({ visit: 2, nextDay: null });
  expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('[bed-bug-card]'));
});

test('only a bed bug visit gets the card, on a stop and as an SOP', async () => {
  const others = [{ programKey: 'flea', visitNumber: 1 }, { programKey: 'bed_bug', visitNumber: null }];
  await attachBedBugCards(others, 'v1', connWith());
  expect(others.map(({ bedBug }) => bedBug)).toEqual([undefined, undefined]);
  const sop = { available: true, service: { programKey: 'bed_bug', visitNumber: 2 } };
  expect((await withBedBugCard(sop, connWith({ v1: '2026-06-24' }))).bedBug.nextDay).toBeNull();
  expect((await withBedBugCard(sop, connWith({ v1: '2026-06-24' }), 'v1')).bedBug.nextDay).toBe('2026-06-24');
  for (const other of [{ ...sop, service: { programKey: 'pest', visitNumber: 1 } }, { available: false }, null]) expect(await withBedBugCard(other, connWith(), 'v1')).toBe(other);
});
