/**
 * The bell's duplicate check reads every customer's address every half minute. Taking each one apart every time held the
 * server for half a second (2027-01-01), so an address is taken apart once. Synthetic addresses only.
 */
jest.mock('../utils/address-normalizer', () => {
  const actual = jest.requireActual('../utils/address-normalizer');
  return { ...actual, parseRawAddress: jest.fn(actual.parseRawAddress) };
});

const { parseRawAddress } = require('../utils/address-normalizer');
const { pairCustomersAtSameAddress } = require('../services/customer-address-match');

test('an address is taken apart once, however often it is compared', () => {
  const homes = Array.from({ length: 40 }, (_, i) => ({ customerId: `c${i}`, address_line1: `${100 + (i % 20)} Made Up Way`, city: 'Bradenton', zip: '34203' }));
  const first = pairCustomersAtSameAddress(homes);
  expect(first).toHaveLength(20);
  expect(parseRawAddress).toHaveBeenCalledTimes(20);
  expect(pairCustomersAtSameAddress(homes)).toEqual(first);
  expect(parseRawAddress).toHaveBeenCalledTimes(20);
});
