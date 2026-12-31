// What joins the cart's low list later: advice to wait for a sale and the usual SiteOne order (owner 2026-12-26).
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
const { withExtras } = require('../services/procurement/order-cart');

const waitFor = { name: 'New Year', from: '2026-12-30', to: '2027-01-02' };
const low = (productId, over = {}) => ({ productId, name: productId, onHand: 0, buyQty: 50, visitShort: 0, ...over });
const due = (productId, buyQty) => ({ productId, name: productId, usual: true, buyQty, note: 'Bought on 9 days in the past year, last Dec 21' });
const base = { mark: 'now', items: [low('visit', { visitShort: 5 }), low('bag'), low('wait', { onHand: 30 }), low('other')] };

test('before the extras are in, the low list is shown as it is', () => {
  expect(withExtras(base, null)).toEqual(base.items);
});
test('one row a product: visits first, then advice to wait, then the usual order at the larger amount', () => {
  const extras = { mark: 'now', waits: new Map([['wait', waitFor]]), usual: [due('visit', 10), due('bag', 200), due('wait', 10), due('plenty', 78)] };
  const rows = withExtras(base, extras);
  expect(rows.map((row) => [row.productId, Boolean(row.usual), row.buyQty, Boolean(row.waitFor)])).toEqual([
    ['visit', false, 50, false], ['bag', true, 200, false], ['wait', false, 50, true], ['other', false, 50, false], ['plenty', true, 78, false],
  ]);
});
test('advice worked out before the stock changed is not shown', () => {
  const rows = withExtras(base, { mark: 'before', waits: new Map([['wait', waitFor]]), usual: [] });
  expect(rows.some((row) => row.waitFor)).toBe(false);
});
