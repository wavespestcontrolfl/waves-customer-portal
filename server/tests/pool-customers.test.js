jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
const { matchHomes } = require('../services/prospects/pool-customers');
const { addressKey } = require('../services/customer-properties');

const home = (line1, over = {}) => ({ id: line1, address_line1: line1, address_line2: null, zip: '34219', address_key: addressKey({ address_line1: line1, zip: '34219', ...over }), ...over });
const permit = (line1, over = {}) => ({ record_id: line1, address_line1: line1, zip: '34219', address_key: addressKey({ address_line1: line1, zip: '34219' }), ...over });
const match = (homes, permits) => matchHomes(homes, permits).map((m) => [m.home.id, m.permit.record_id, m.sure]);

test('the same address is sure, and the newest permit is the one shown', () => {
  expect(match([home('200 Sample Trail')], [permit('200 SAMPLE TRL', { record_id: 'new' }), permit('200 SAMPLE TRL', { record_id: 'old' })])).toEqual([['200 Sample Trail', 'new', true]]);
});

test('an address that differs only in its last word is shown to check', () => {
  expect(match([home('658 Sample Bay Cove')], [permit('658 SAMPLE BAY XCV')])).toEqual([['658 Sample Bay Cove', '658 SAMPLE BAY XCV', false]]);
});

test('an exact match wins over a near one', () => {
  expect(match([home('101 Main Ave')], [permit('101 MAIN ST'), permit('101 MAIN AVE')])).toEqual([['101 Main Ave', '101 MAIN AVE', true]]);
});

test.each([
  ['another house number', home('201 Sample Trail'), permit('200 SAMPLE TRL')],
  ['another ZIP', home('200 Sample Trail'), permit('200 SAMPLE TRL', { zip: '34221', address_key: 'x' })],
  ['another street', home('200 Sample Oak Trail'), permit('200 SAMPLE PINE TRL')],
  ['a unit', home('200 Sample Trail', { address_line2: 'Unit 4' }), permit('200 SAMPLE XTRL')],
  ['a one-word street', home('200 Broadway'), permit('200 BAYSHORE')],
])('%s never matches', (_, one, other) => {
  expect(match([one], [other])).toEqual([]);
});
