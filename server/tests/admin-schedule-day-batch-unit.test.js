const {
  customerOnAutopayFromMethods,
  loadBatchStripePaymentMethods,
  selectChargeableAutopayMethodsFromRows,
} = require('../services/autopay-eligibility');
const { loadBatchLastServices, _test: { PAGE_SIZE } } = require('../utils/last-line-service');
const { loadBatchHasCompletedVisit } = require('../utils/service-normalizer');
const { zeroOpenInvoiceFacts, loadOpenSelfPayCandidateCustomerIds } = require('../services/visit-context/balance');

describe('Step 3 PR 1 — schedule day-view batch loaders (unit & fail-safe contracts)', () => {
  describe('autopay-eligibility batched walk parity', () => {
    const now = new Date('2026-12-18T15:00:00Z');

    test('honors non-default enrollment pointer first, respects expiry, ACH verification, and customer ach_status', () => {
      const expiredDefaultCard = {
        id: 'pm-expired', processor: 'stripe', method_type: 'card',
        stripe_payment_method_id: 'pm_exp', is_default: true, autopay_enabled: true,
        exp_month: 1, exp_year: 2020, ach_status: null,
      };
      const pendingBank = {
        id: 'pm-bank-pending', processor: 'stripe', method_type: 'us_bank_account',
        stripe_payment_method_id: 'pm_bank1', is_default: true, autopay_enabled: true,
        exp_month: null, exp_year: null, ach_status: 'pending_verification',
      };
      const validLegacy2DigitCard = {
        id: 'pm-legacy-2d', processor: 'stripe', method_type: 'card',
        stripe_payment_method_id: 'pm_card2d', is_default: false, autopay_enabled: true,
        exp_month: '12', exp_year: '32', ach_status: null,
      };
      const validBank = {
        id: 'pm-bank-ok', processor: 'stripe', method_type: 'us_bank_account',
        stripe_payment_method_id: 'pm_bank_ok', is_default: true, autopay_enabled: true,
        exp_month: null, exp_year: null, ach_status: 'verified',
      };

      // Non-default pointer is honored and normalized to is_default: true.
      const custPointer = {
        id: 'cust-1', autopay_enabled: true, autopay_paused_until: null,
        autopay_payment_method_id: 'pm-legacy-2d', ach_status: 'active',
      };
      const walk = selectChargeableAutopayMethodsFromRows(
        custPointer,
        [expiredDefaultCard, pendingBank, validLegacy2DigitCard],
        { now },
      );
      expect(walk).toHaveLength(1);
      expect(walk[0].id).toBe('pm-legacy-2d');
      expect(walk[0].is_default).toBe(true);
      expect(customerOnAutopayFromMethods(custPointer, [expiredDefaultCard, pendingBank, validLegacy2DigitCard], { now })).toBe(true);

      // Customer-level blocked ach_status refuses bank methods, but falls through
      // to an eligible card in the walk when one exists (mirrors Stripe charge()).
      const custAchBlocked = {
        id: 'cust-2', autopay_enabled: true, autopay_paused_until: null,
        autopay_payment_method_id: 'pm-bank-ok', ach_status: 'suspended',
      };
      const validDefaultCard = {
        id: 'pm-card-fallback', processor: 'stripe', method_type: 'card',
        stripe_payment_method_id: 'pm_card_ok', is_default: true, autopay_enabled: true,
        exp_month: 12, exp_year: 2032, ach_status: null,
      };
      expect(customerOnAutopayFromMethods(custAchBlocked, [validBank], { now })).toBe(false);
      expect(selectChargeableAutopayMethodsFromRows(custAchBlocked, [validBank, validDefaultCard], { now })
        .map((m) => m.id)).toEqual(['pm-card-fallback']);
      expect(customerOnAutopayFromMethods(custAchBlocked, [validBank, validDefaultCard], { now })).toBe(true);

      // Customer-level paused autopay refuses even valid methods.
      const custPaused = {
        id: 'cust-3', autopay_enabled: true, autopay_paused_until: '2026-12-25',
        autopay_payment_method_id: 'pm-bank-ok', ach_status: 'active',
      };
      expect(customerOnAutopayFromMethods(custPaused, [validBank], { now })).toBe(false);

      // Customer with autopay_enabled === false is off autopay.
      expect(customerOnAutopayFromMethods({ ...custPointer, autopay_enabled: false }, [validLegacy2DigitCard], { now })).toBe(false);

      // Pending verification bank row is never chargeable.
      expect(customerOnAutopayFromMethods({ ...custPointer, autopay_payment_method_id: null }, [pendingBank], { now })).toBe(false);
    });

    test('loadBatchStripePaymentMethods propagates DB errors instead of masquerading as empty wallet', async () => {
      const failingDb = () => ({
        whereIn: () => ({
          where: () => ({
            whereNotNull: () => ({
              orderBy: () => ({
                select: async () => { throw new Error('db down'); },
              }),
            }),
          }),
        }),
      });
      await expect(loadBatchStripePaymentMethods(failingDb, ['cust-1'])).rejects.toThrow('db down');
      expect(await loadBatchStripePaymentMethods(failingDb, [])).toEqual(new Map());
    });
  });

  describe('loadBatchLastServices', () => {
    test('strips rn and customer_id, picks latest any-line + matching line, and falls back only past PAGE_SIZE', async () => {
      const rawCalls = [];
      const fallbackCalls = [];
      const fakeDb = (table) => {
        const chain = {
          where: () => chain,
          orderBy: () => chain,
          offset: (o) => { chain._offset = o; return chain; },
          limit: () => chain,
          select: async () => {
            fallbackCalls.push({ table, offset: chain._offset });
            if (chain._offset === 0) {
              return Array.from({ length: PAGE_SIZE }, () => ({
                service_type: 'Lawn Care', service_line: 'lawn',
                service_date: '2026-12-01', technician_notes: 'mowed',
              }));
            }
            return [{
              service_type: 'Termite Inspection', service_line: 'termite',
              service_date: '2025-11-01', technician_notes: 'stations clear',
            }];
          },
        };
        return chain;
      };
      fakeDb.raw = async (sql, bindings) => {
        rawCalls.push({ sql, bindings });
        const deepRows = Array.from({ length: PAGE_SIZE }, (_, idx) => ({
          customer_id: 'cust-deep',
          service_type: 'Lawn Care',
          service_line: 'lawn',
          service_date: `2026-12-${String(1 + (idx % 28)).padStart(2, '0')}`,
          technician_notes: 'lawn note',
        }));
        return {
          rows: [
            {
              customer_id: 'cust-a',
              service_type: 'Lawn Fertilization',
              service_line: 'lawn',
              service_date: '2026-12-10',
              technician_notes: 'applied fertilizer',
            },
            {
              customer_id: 'cust-a',
              service_type: 'Quarterly Pest Control',
              service_line: null,
              service_date: '2026-11-15',
              technician_notes: 'treated perimeter',
            },
            ...deepRows,
          ],
        };
      };

      const batch = await loadBatchLastServices(fakeDb, [
        { customer_id: 'cust-a', service_type: 'Quarterly Pest Control' },
        { customer_id: 'cust-deep', service_type: 'Termite Inspection' },
        { customer_id: 'cust-empty', service_type: 'Quarterly Pest Control' },
      ]);
      expect(rawCalls).toHaveLength(1);
      expect(batch.customersWithCompletedRecord.has('cust-a')).toBe(true);
      expect(batch.customersWithCompletedRecord.has('cust-empty')).toBe(false);

      const resA = await batch.resolve('cust-a', 'Quarterly Pest Control');
      expect(Object.keys(resA.lastService).sort()).toEqual([
        'service_date', 'service_line', 'service_type', 'technician_notes',
      ]);
      expect(resA.lastService.service_type).toBe('Lawn Fertilization');
      expect(resA.lastLineService.service_type).toBe('Quarterly Pest Control');
      expect(fallbackCalls).toHaveLength(0);

      // Deep customer hit PAGE_SIZE without matching termite -> triggers paged fallback.
      const resDeep = await batch.resolve('cust-deep', 'Termite Inspection');
      expect(resDeep.lastLineService.service_type).toBe('Termite Inspection');
      expect(fallbackCalls.length).toBeGreaterThanOrEqual(2);

      // Customer with 0 records needs no fallback.
      const resEmpty = await batch.resolve('cust-empty', 'Quarterly Pest Control');
      expect(resEmpty.lastService).toBeNull();
      expect(resEmpty.lastLineService).toBeNull();
    });
  });

  describe('loadBatchHasCompletedVisit & open-invoice candidate pre-filter', () => {
    test('loadBatchHasCompletedVisit normalizes IDs as strings and skips query when empty', async () => {
      let called = 0;
      const fakeDb = () => {
        called += 1;
        return {
          whereIn: () => ({
            where: () => ({
              distinct: async () => [{ customer_id: 42 }, { customer_id: 'cust-uuid' }],
            }),
          }),
        };
      };
      expect(await loadBatchHasCompletedVisit(fakeDb, [])).toEqual(new Set());
      expect(called).toBe(0);
      const set = await loadBatchHasCompletedVisit(fakeDb, ['42', 'cust-uuid', 'cust-uuid']);
      expect(called).toBe(1);
      expect(set.has('42')).toBe(true);
      expect(set.has('cust-uuid')).toBe(true);
    });

    test('loadOpenSelfPayCandidateCustomerIds throws on DB error and zeroOpenInvoiceFacts keeps exact key shape', async () => {
      expect(zeroOpenInvoiceFacts()).toEqual({ balance: 0, count: 0, overdue: false, complete: true });
      const failingDb = () => {
        const chain = {
          whereIn: () => chain,
          whereNull: () => chain,
          whereRaw: () => chain,
          distinct: async () => { throw new Error('invoices unreachable'); },
        };
        return chain;
      };
      await expect(loadOpenSelfPayCandidateCustomerIds(['cust-1'], { db: failingDb }))
        .rejects.toThrow('invoices unreachable');
    });
  });
});
