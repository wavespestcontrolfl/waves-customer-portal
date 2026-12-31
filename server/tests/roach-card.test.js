'use strict';
// What the cockroach card is given for a German roach treatment, a vehicle and the second visit: the program's own mix, the gel bait, the
// equipment and the next visit.
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
const logger = require('../services/logger');
const { attachRoachCards, withRoachCard } = require('../services/roach-card');

// The first read is the visit, the second its follow-up.
const connWith = (nextDay) => Object.assign(() => {
  const q = { where: () => q, whereIn: () => q, orderBy: () => q, first: async (day) => (day ? nextDay && { day: nextDay } : { id: 'v1', scheduled_date: '2026-06-10' }) };
  return q;
}, { raw: (sql) => sql });
const visit = async (visitNumber, conn = connWith('2026-06-24')) => {
  const procedure = { programKey: 'cockroach', visitNumber };
  await attachRoachCards([procedure, null], 'v1', conn);
  return procedure.roachCard;
};
const regulators = ({ regulators: rows }) => rows.map(({ name, amount, unit, backup }) => [name, amount, unit, backup]);

test('a German roach treatment has Antapex at the cup\'s three marks and Gentrol, with Tekko Pro as the backup', async () => {
  const card = await visit(1);
  expect(card).toMatchObject({ kind: 'german', nextDay: '2026-06-24', sprayVolume: '1 gal per 1,000 sq ft' });
  expect(card.antapex).toMatchObject({ name: 'Atticus Antapex WSG', unit: 'g', strengths: [{ name: 'Low', amount: 10 }, { name: 'Moderate', amount: 20 }, { name: 'High', amount: 30 }] });
  expect(regulators(card)).toEqual([['Gentrol IGR', 1, 'fl oz', false], ['Tekko Pro IGR', 2, 'fl oz', true]]);
  // Each growth regulator at its own label's area for a gallon (owner 2026-12-30).
  expect(card.regulators.map(({ sprayVolume }) => sprayVolume)).toEqual(['1 gal per 1,500 sq ft', '1 gal per 1,000 sq ft']);
  expect(card.gel).toMatchObject({ each: '0.5 g', spots: '1 to 3 spots per 10 linear ft, 3 to 5 when heavy' });
});

test('a vehicle, on its own or added to a home job, takes Tekko Pro and never Gentrol', async () => {
  for (const visitNumber of [4, '5']) {
    const card = await visit(visitNumber);
    expect(card.kind).toBe('vehicle');
    expect(regulators(card)).toEqual([['Tekko Pro IGR', 2, 'fl oz', false]]);
  }
});

test('the second visit has the first one\'s Antapex and no growth regulator', async () => {
  const card = await visit('3');
  expect(card).toMatchObject({ kind: 'followup', regulators: [], antapex: { name: 'Atticus Antapex WSG' } });
});

test('every product and every piece of equipment has its picture, and the sprayer its steps', async () => {
  for (const card of [await visit(1), await visit(3), await visit(4)]) {
    expect([card.antapex, card.gel, ...card.regulators].every(({ picture }) => picture)).toBe(true);
    expect(Object.values(card.gear).every(({ photo }) => photo)).toBe(true);
    expect(card.gear.bg_sprayer.steps[0].title).toBe('Safety');
  }
});

test('a visit that cannot be read still has its card', async () => {
  expect(await visit(1, () => { throw new Error('down'); })).toMatchObject({ kind: 'german', nextDay: null });
  expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('[roach-card]'));
});

test('a native roach visit and any other program keep their written steps', async () => {
  const others = [{ programKey: 'cockroach', visitNumber: 2 }, { programKey: 'flea', visitNumber: 1 }, { programKey: 'cockroach', visitNumber: null }];
  await attachRoachCards(others, 'v1', connWith(null));
  expect(others.map(({ roachCard }) => roachCard)).toEqual([undefined, undefined, undefined]);
});

test('an SOP shows the card for a roach visit, and any other SOP stays as it is', async () => {
  const sop = { available: true, service: { programKey: 'cockroach', visitNumber: 1 } };
  expect((await withRoachCard(sop, connWith(null))).roachCard).toMatchObject({ nextDay: null, parts: ['Bring', 'Check', 'Mix', 'Treat', 'Finish'] });
  expect((await withRoachCard(sop, connWith('2026-06-24'), 'v1')).roachCard.nextDay).toBe('2026-06-24');
  for (const other of [{ ...sop, service: { programKey: 'cockroach', visitNumber: 2 } }, { available: false }, null]) expect(await withRoachCard(other, connWith(null), 'v1')).toBe(other);
});
