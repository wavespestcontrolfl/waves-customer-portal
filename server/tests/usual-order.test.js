// How many of a product we usually buy are due this week (owner 2026-12-26: "a suggested weekly order").
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
const mockLoad = jest.fn();
jest.mock('../services/price-scan/invoice-check', () => ({ loadItems: (...args) => mockLoad(...args) }));
const { dueCount, byDay, readUsualOrder } = require('../services/procurement/usual-order');
const logger = require('../services/logger');

const monday = '2026-12-21';
const weekly = [['2026-11-30', 2], ['2026-12-07', 2], ['2026-12-14', 2]].map(([on, quantity]) => ({ on, quantity }));

test('a week of the buying pace, less what the last purchase still covers', () => {
  expect(dueCount({ days: weekly, monday })).toBe(2);
  // Six bought a week ago at four a week still cover part of this one.
  expect(dueCount({ days: [...weekly.slice(0, 2), { on: '2026-12-14', quantity: 6 }], monday })).toBe(1);
  expect(dueCount({ days: [...weekly.slice(0, 2), { on: '2026-12-20', quantity: 9 }], monday })).toBe(0);
});
test('booked visits that take more than the pace raise it; what was bought since Monday comes off', () => {
  expect(dueCount({ days: weekly, monday, booked: 5 })).toBe(5);
  expect(dueCount({ days: [...weekly, { on: '2026-12-22', quantity: 1 }], monday })).toBe(1);
  expect(dueCount({ days: [...weekly, { on: '2026-12-22', quantity: 3 }], monday })).toBe(0);
});
test('fewer than three buying days in six weeks is no pace, and one we stopped buying is left out', () => {
  expect(dueCount({ days: weekly.slice(1), monday, booked: 5 })).toBe(0);
  const stopped = [['2026-11-10', 4], ['2026-11-14', 2], ['2026-11-18', 2]].map(([on, quantity]) => ({ on, quantity }));
  expect(dueCount({ days: stopped, monday })).toBe(0);
});
test('two invoices of one day are one buying day', () => {
  expect(byDay([{ paidOn: '2026-12-02', quantity: 1 }, { paidOn: '2026-12-01', quantity: 1 }, { paidOn: '2026-12-02', quantity: 2 }])).toEqual([{ on: '2026-12-01', quantity: 1 }, { on: '2026-12-02', quantity: 3 }]);
});
test('invoices that cannot be read leave the cart without a usual order, never without a cart', async () => {
  mockLoad.mockRejectedValue(new Error('no invoices'));
  expect(await readUsualOrder({ knex: jest.fn() })).toEqual([]);
  expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('no invoices'));
});
