// The technician's general pest card: whose visits get it, and that its rates, steps and facts are the protocol's and the visit's own.
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
const mockSizing = jest.fn();
jest.mock('../services/pest-tank-sizing', () => ({ ...jest.requireActual('../services/pest-tank-sizing'), pestSizingForCard: (...args) => mockSizing(...args) }));
const { attachPestCards, withPestCard, pestCard } = require('../services/pest-card');
const protocols = require('../config/protocols.json');

const CATALOG = [{ id: 'cross', name: 'LESCO Crosscheck Plus', epa_reg_number: '10404-120' }, { id: 'navigator', name: 'Navigator SC', epa_reg_number: '93182-23' }];
const connWith = (station) => (table) => ({
  scheduled_services: { where: () => ({ first: async () => ({ customer_id: 'c1' }) }) },
  termite_stations: { where: (by) => ({ first: async () => { expect(by).toEqual({ customer_id: 'c1', is_active: true, program: 'termite' }); return station; } }) },
  products_catalog: { where: () => ({ select: async () => CATALOG }) },
}[table]);
const SIZING = { linearFtPerimeter: 240, taurusYearly: { count: 2, eligible: true }, pestBand: null };
const sop = (visitNumber, programKey = 'pest') => ({ available: true, service: { programKey, visitNumber } });

test('only a general pest procedure gets the card, with the job card\'s own size and mix rows', async () => {
  const pest = { programKey: 'pest', visitNumber: 1, mixRates: [{ product: 'Navigator SC', productId: 'p1', perGallon: { amount: 0.4, unit: 'fl oz' } }] };
  const others = [{ programKey: 'pest', visitNumber: 3 }, { programKey: 'cockroach', visitNumber: 1 }, null];
  await attachPestCards([pest, ...others], { visitId: 'v1', sizing: SIZING }, connWith({ id: 's1' }));
  expect(pest.pestCard).toMatchObject({ visitId: 'v1', sizing: SIZING, stations: true, mixRates: [{ product: 'Navigator SC', productId: 'p1' }] });
  expect(others.filter(Boolean).some((each) => each.pestCard)).toBe(false);
});

test('stations say none, or that they were not read', async () => {
  const cardWith = async (conn) => { const visit = { programKey: 'pest', visitNumber: 1, mixRates: [] }; await attachPestCards([visit], { visitId: 'v1' }, conn); return visit.pestCard; };
  expect((await cardWith(connWith(undefined))).stations).toBe(false);
  const unread = await cardWith(() => { throw new Error('down'); });
  expect(unread).toMatchObject({ stations: null, sizing: {} });
});

test('a visit\'s SOP mixes at the tested sprayer\'s strength; the library has rates and no home', async () => {
  mockSizing.mockResolvedValue({ pestSizing: { ...SIZING, pestBand: { status: 'tested', crosscheckPerGal: 0.5, galPer1000: 2, lowered: true, note: 'Mixed weaker here' } } });
  const { pestCard: card } = await withPestCard(sop(1), connWith(undefined), 'v1');
  expect(card.mixRates[0]).toMatchObject({ product: 'LESCO Crosscheck Plus', productId: 'cross', perGallon: { amount: 0.5 } });
  expect(card.mixRates[1]).toMatchObject({ productId: 'navigator' });
  const crosscheck = ({ finds }) => finds[1].parts.find(({ title }) => title === 'Native roaches').rows[0];
  expect(crosscheck(card)).toMatchObject({ name: 'LESCO Crosscheck Plus', value: '0.5 fl oz', note: expect.stringContaining('Mixed weaker here') });
  expect(card.mixRates[0].note).toBe('Mixed weaker here');
  expect(crosscheck(pestCard()).value).toBe('0.625 fl oz');
  expect((await withPestCard(sop(1), null)).pestCard).toMatchObject({ visitId: null, sizing: null });
  for (const other of [sop(3), sop(1, 'cockroach'), { available: false }, null]) expect(await withPestCard(other, null, 'v1')).toBe(other);
});

test('every find carries the rates, steps and safety of our own protocols, and every picture is there', () => {
  const { finds, insideTank, pictures, steps } = pestCard();
  expect(Object.entries(pictures).filter(([, url]) => !url)).toEqual([]);
  expect(Object.values(steps).every((page) => page.length)).toBe(true);
  const [ants, roaches, spiders] = finds;
  const rows = (find, title) => find.parts.find((part) => part.title === title).rows.map(({ name, value }) => [name, value]);
  expect(rows(ants, 'Ants')).toEqual([['Atticus Antapex WSG', '10 g'], ['Water', '1 gal'], ['Advion Ant Bait Gel', '0.1 to 1 g']]);
  expect(insideTank.map(({ name, value }) => [name, value])).toEqual([['Atticus Antapex WSG', '10 g'], ['Gentrol IGR', '1 fl oz'], ['Water', '1 gal']]);
  expect(insideTank[1].note).toContain('Do not keep the mix overnight');
  expect(rows(roaches, 'German roaches').slice(0, 2)).toEqual([['Atticus Antapex WSG', '10 to 30 g'], ['Gentrol IGR', '1 fl oz']]);
  expect(rows(spiders, 'Spiders')[1]).toEqual(['Demand CS', '0.2 to 0.8 fl oz']);
  const linesIn = (find) => find.parts.flatMap(({ lines = [] }) => lines);
  expect(linesIn(roaches)).toEqual(expect.arrayContaining(protocols.cockroach.safety_rules));
  expect(linesIn(spiders)).toEqual(expect.arrayContaining(protocols.pest.visits.find(({ visit }) => visit === 7).safety));
  expect(linesIn(roaches)).not.toContain('German Roach Cleanout');
  expect(linesIn(spiders).join()).not.toContain('customer reported');
});
