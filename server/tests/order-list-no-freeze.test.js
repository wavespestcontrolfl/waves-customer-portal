/**
 * 2026-12-28: working out the order list held the whole server for 40 seconds, so every open screen stood still. Reading
 * the protocols pauses between visits, and an invoice name is held against the catalog once, not once a line.
 */
const { loadCatalog } = require('../services/job-card');
const mockMatch = jest.fn();
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/job-card', () => ({ loadCatalog: jest.fn(), protocolVisitProductIds: jest.fn(() => new Set(['p1'])) }));
jest.mock('../services/purchase-receipts/product-matcher', () => ({
  ...jest.requireActual('../services/purchase-receipts/product-matcher'),
  loadMatchCatalog: jest.fn(async () => ({ aliasRows: [], products: [{ id: 'p1', name: 'Taurus SC' }] })),
  matchTitleInCatalog: (...args) => mockMatch(...args),
}));
jest.mock('../services/purchase-receipts/siteone-invoices', () => ({
  findSiteOneInvoiceEmails: async () => [1, 2, 3].map((n) => ({ n, from_address: 'orders@siteone.com', received_at: '2026-12-01T17:00:00Z' })),
  isSiteOneInvoiceEmail: () => true,
  emailInvoices: ({ n }) => [{ number: `30000000${n}` }],
  readSiteOneInvoice: async ({ n }) => ({
    number: `30000000${n}`, problem: null, taxed: true, purchasedOn: '2026-12-01',
    lines: ['Taurus SC 78 oz', 'Hose'].map((title, i) => ({ title, quantity: 1, lineNo: i + 1, uom: 'EA', unitPrice: 10, amount: 10 })),
  }),
}));
jest.mock('../services/email/inbox-hygiene', () => ({ hasAlignedAuth: () => true }));

// A query that answers every chain with no rows.
const noRows = () => {
  const query = new Proxy(() => query, { get: (_t, key) => (key === 'then' ? (done) => Promise.resolve([]).then(done) : () => query) });
  return Object.assign(() => query, { raw: (sql) => sql });
};

test('reading the protocols lets waiting requests in between visits', async () => {
  const { protocolVisitProductIds } = require('../services/job-card');
  const { servicesForProducts } = require('../services/product-services');
  loadCatalog.mockResolvedValue([{ id: 'p1', name: 'Taurus SC' }]);
  let served = 0;
  let working = true;
  const serve = () => { served += 1; if (working) setImmediate(serve); };
  setImmediate(serve);
  const found = await servicesForProducts([], { conn: noRows() });
  working = false;
  expect(found.size).toBe(0);
  expect(protocolVisitProductIds.mock.calls.length).toBeGreaterThan(20);
  expect(served).toBeGreaterThanOrEqual(protocolVisitProductIds.mock.calls.length - 1);
});

test('one name on many invoices is matched once, and every line still counts', async () => {
  mockMatch.mockImplementation((title, { products }) => (/taurus/i.test(title) ? { matched: true, product: products[0] } : { matched: false }));
  const { invoiceSpendByProduct } = require('../services/price-scan/invoice-check');
  const spend = await invoiceSpendByProduct(noRows(), { now: new Date('2026-12-28T17:00:00Z') });
  expect(spend).toEqual(new Map([['p1', 30]]));
  expect(mockMatch.mock.calls.map(([title]) => title).sort()).toEqual(['Hose', 'Taurus SC 78 oz']);
});

test('a product renamed after it was matched is matched by its new name', () => {
  const { matchCatalogProduct } = require('../services/waveguard-plan-engine');
  const product = { id: 'p1', name: 'Headway Fungicide' };
  expect(matchCatalogProduct({ raw: 'Headway Fungicide 3 oz' }, [product])).toMatchObject({ id: 'p1' });
  product.name = 'Reliant Fungicide';
  expect(matchCatalogProduct({ raw: 'Headway Fungicide 3 oz' }, [product])).toBeNull();
  expect(matchCatalogProduct({ raw: 'Reliant Fungicide 3 oz' }, [product])).toMatchObject({ id: 'p1' });
});
