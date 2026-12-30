/**
 * A visit covered by an annual prepay and closed out as part of a grouped stop: the group's own bill carries the visit's
 * add-ons, so the covered-visit closeout must leave them to the office and never cut a second bill beside it.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/notification-service', () => ({ notifyAdmin: jest.fn(async () => ({ id: 'bell-1' })) }));
jest.mock('../services/scheduled-invoice-mint', () => ({ mintScheduledServiceInvoiceWithDeposit: jest.fn() }));
jest.mock('../services/short-url', () => ({ shortenOrPassthrough: jest.fn(async (url) => url), invoiceShortCodePrefix: jest.fn(() => 'i') }));

const db = require('../models/db');
const { notifyAdmin } = require('../services/notification-service');
const { mintScheduledServiceInvoiceWithDeposit: mint } = require('../services/scheduled-invoice-mint');
const { reconcileCoveredVisitInvoice } = require('../services/annual-prepay-addon-billing');

const VISIT = { id: 'visit-1', customer_id: 'cust-1', service_type: 'Quarterly Pest Control', estimated_price: 140, primary_line_price: 100 };
const ADDON = { id: 'addon-1', scheduled_service_id: 'visit-1', service_name: 'Wasp nest removal', base_price: 40, estimated_price: 40 };

const closeOut = (packetEffects) => reconcileCoveredVisitInvoice({
  svc: VISIT, record: { id: 'record-1', structured_notes: null }, invoice: null, payUrl: null, alreadyPaid: false, invoiceCreated: false,
  visitPerformed: true, recapReviewOnly: false, packetEffects, quietBackfill: false, serviceDate: '2026-12-01',
  portalUrl: 'https://portal.invalid', mergeRecordNotesKeys: jest.fn(async () => {}),
});

let gateBefore;
beforeEach(() => {
  gateBefore = process.env.GATE_ANNUAL_PREPAY_ADDON_BILLING;
  process.env.GATE_ANNUAL_PREPAY_ADDON_BILLING = 'true';
  jest.clearAllMocks();
  // A connection scripted for the reads this closeout makes; any other table throws so a stray read is a failure.
  const tables = { scheduled_services: [VISIT], scheduled_service_addons: [ADDON], invoices: [] };
  db.mockImplementation((table) => {
    if (!(table in tables)) throw new Error(`unexpected read of ${table}`);
    const rows = tables[table];
    const q = { where: () => q, first: async () => rows[0], select: async () => rows,
      orderBy: () => Object.assign(Promise.resolve(rows), { select: async () => rows }) };
    return q;
  });
  mint.mockResolvedValue({ invoice: { id: 'inv-addons', customer_id: 'cust-1', status: 'draft', token: 'synthetic', total: 40 } });
});
afterEach(() => {
  if (gateBefore === undefined) delete process.env.GATE_ANNUAL_PREPAY_ADDON_BILLING;
  else process.env.GATE_ANNUAL_PREPAY_ADDON_BILLING = gateBefore;
});

test('on a grouped closeout the add-ons go to the office and no second bill is made', async () => {
  const out = await closeOut(true);
  expect(mint).not.toHaveBeenCalled();
  expect(out).toMatchObject({ invoice: null, extrasCollectible: false, owedUnbilled: true, hold: null });
  expect(notifyAdmin).toHaveBeenCalledTimes(1);
  expect(notifyAdmin.mock.calls[0][2]).toMatch(/billed on its grouped closeout/);
});

test('the same visit closed out on its own bills its add-ons once', async () => {
  const out = await closeOut(false);
  expect(mint).toHaveBeenCalledTimes(1);
  expect(out).toMatchObject({ invoice: { id: 'inv-addons' }, extrasCollectible: true, owedUnbilled: false });
  expect(notifyAdmin).not.toHaveBeenCalled();
});
