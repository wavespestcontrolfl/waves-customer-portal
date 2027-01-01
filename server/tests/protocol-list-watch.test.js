// The staff alert for a product list that names other products than its protocol. No database: the list rows are made up.
const mockRaise = jest.fn();
const mockClose = jest.fn();
let mockUsage = [];
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/tech-scorecard-siteone-use', () => ({ ...jest.requireActual('../services/tech-scorecard-siteone-use'), readUsageRows: async () => mockUsage }));
jest.mock('../services/admin-alert-compose', () => ({ ...jest.requireActual('../services/admin-alert-compose'), raiseAdminAlert: (...args) => mockRaise(...args) }));
jest.mock('../services/admin-alert-episodes', () => ({ closeAdminAlertKeys: (...args) => mockClose(...args) }));

const { composeAdminAlert } = jest.requireActual('../services/admin-alert-compose');
const { differenceOf, protocolListDifferences, watchProtocolLists } = require('../services/protocol-list-watch');

const list = (service_type, ...names) => names.map((product_name) => ({ service_type, product_name }));
const ROACH = ['Atticus Antapex WSG', 'Gentrol IGR', 'Advion Evolution Cockroach Gel Bait', 'JT Eaton Double Jeopardy Glue Board (72-pack)'];
const SAME = [
  ...list('Quarterly Pest Control', 'LESCO Crosscheck Plus', 'Atticus Antapex WSG', 'LESCO 90/10 Nonionic Surfactant', 'Navigator SC'),
  ...['Bi-Monthly', 'Monthly'].flatMap((plan) => list(`${plan} Pest Control`, 'LESCO Crosscheck Plus', 'Atticus Antapex WSG', 'LESCO 90/10 Nonionic Surfactant')),
  ...['Monthly', 'Seasonal'].flatMap((plan) => list(`Mosquito Treatment - ${plan} Plan`, 'Adjourn SC', 'Tekko Pro IGR', 'LESCO Crosscheck Plus')),
  ...list('Cockroach Treatment', ...ROACH),
  ...list('German Roach Cleanout', ...ROACH),
  ...list('Flea Treatment', 'Atticus Antapex WSG', 'Tekko Pro IGR'),
  ...list('Rodent Bait', 'Tomcat Bait Chunx with Bromethalin'),
];
const differing = async () => Object.fromEntries((await protocolListDifferences({})).filter(({ difference }) => difference).map(({ key, difference }) => [key, difference]));

const GATE = process.env.GATE_LAWN_V13;
afterAll(() => { if (GATE === undefined) delete process.env.GATE_LAWN_V13; else process.env.GATE_LAWN_V13 = GATE; });
beforeEach(() => { process.env.GATE_LAWN_V13 = 'true'; mockRaise.mockReset(); mockClose.mockReset(); mockUsage = SAME; });

it('finds nothing where every list has its protocol\'s products', async () => {
  expect(await differing()).toEqual({});
});

it('names the product the protocol uses and the list does not, and the one it no longer uses', async () => {
  mockUsage = [...SAME.filter((row) => row.service_type !== 'Cockroach Treatment'), ...list('Cockroach Treatment', 'Atticus Antapex WSG', 'Tekko Pro IGR')];
  expect(await differing()).toEqual({ cockroach: { missing: 'Gentrol IGR', extra: undefined } });
  mockUsage = [...SAME.filter((row) => row.service_type !== 'Rodent Bait'), ...list('Rodent Bait', 'Contrac Blox')];
  expect(await differing()).toEqual({ rodent: { missing: 'Tomcat Bait Chunx with Bromethalin', extra: 'Contrac Blox' } });
});

it('wants every mix of the pest visit on its list, Navigator on the quarterly one only', async () => {
  const without = (name) => SAME.filter((row) => row.service_type !== 'Quarterly Pest Control' || row.product_name !== name);
  mockUsage = without('LESCO 90/10 Nonionic Surfactant');
  expect(await differing()).toEqual({ pest: { missing: 'LESCO 90/10 Nonionic Surfactant', extra: undefined } });
  mockUsage = without('Navigator SC');
  expect(await differing()).toEqual({ pest: { missing: 'Navigator SC', extra: undefined } });
  mockUsage = [...without('Navigator SC'), ...list('Quarterly Pest Control', 'Taurus SC')]; // the brand of the same spray
  expect(await differing()).toEqual({});
  mockUsage = [...SAME.filter((row) => row.service_type !== 'Monthly Pest Control'), ...list('Monthly Pest Control', 'LESCO Crosscheck Plus', 'Atticus Antapex WSG', 'LESCO 90/10 Nonionic Surfactant')];
  expect(await differing()).toEqual({});
});

it('sees a product swapped only in the protocol', () => {
  const card = (product) => ({ primary: 'Spray', mixRates: [{ product, where: 'Outside' }], lineMeta: { Spray: { catalogProductHints: [product] } } });
  expect(differenceOf([card('Old spray')], ['Old spray'])).toBeNull();
  expect(differenceOf([card('New spray')], ['Old spray'])).toEqual({ missing: 'New spray', extra: 'Old spray' });
});

it('raises one alert for each service that differs, within the notification rule, and closes the others', async () => {
  mockUsage = [...SAME.filter((row) => row.service_type !== 'Rodent Bait'), ...list('Rodent Bait', 'Contrac Blox')];
  await watchProtocolLists({ db: {} });
  expect(mockRaise).toHaveBeenCalledTimes(1);
  const [, spec, options] = mockRaise.mock.calls[0];
  expect(composeAdminAlert(spec)).toMatchObject({ headline: 'Inventory — match the rodent bait products to the protocol', why: 'The protocol uses Tomcat Bait Chunx with Bromethalin, the list has Contrac Blox.' });
  expect(options).toMatchObject({ dedupeKey: 'protocol-list:rodent', dedupeOpenOnly: true });
  expect(mockClose.mock.calls[0][1]).toEqual(['protocol-list:pest', 'protocol-list:mosquito', 'protocol-list:cockroach', 'protocol-list:flea', 'protocol-list:lawn_spots']);
});

it('neither raises nor closes an alert for a list that lost its rows', async () => {
  mockUsage = SAME.filter((row) => row.service_type !== 'Rodent Bait');
  await watchProtocolLists({ db: {} });
  expect(mockRaise).not.toHaveBeenCalled();
  expect(mockClose.mock.calls[0][1]).not.toContain('protocol-list:rodent');
  process.env.GATE_LAWN_V13 = 'false';
  await watchProtocolLists({ db: {} });
  expect(mockClose.mock.calls[1][1]).not.toContain('protocol-list:lawn_spots');
});
