/**
 * Mosquito & misting Florida sales tax (Rule 12A-1.009 / FL §212.05(1)(i)1):
 * residential mosquito barrier visits, one-time treatments, and misting
 * installs/service/refills are non-taxable residential pest control (0%), while
 * commercial accounts remain taxable at the county rate (e.g. Manatee 7%).
 * Invoice service strings vary ("Monthly Mosquito Service",
 * "Standard System Installation", "Mosquito Misting System Refill", etc.), so
 * TaxCalculator.serviceNotTaxable must normalize them to the seeded
 * service_taxability keys.
 */
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const TaxCalculator = require('../services/tax-calculator');
const { MANATEE_ZIPS } = require('../config/county-zips');

const MANATEE_ZIP = MANATEE_ZIPS[0];

const TAXABILITY = [
  { service_key: 'mosquito_recurring', service_label: 'Mosquito Control', is_taxable: true, residential_taxable: false, fl_statute_ref: 'FL §212.05(1)(i)1' },
  { service_key: 'mosquito_onetime', service_label: 'One-Time Mosquito', is_taxable: true, residential_taxable: false, fl_statute_ref: 'FL §212.05(1)(i)1' },
  { service_key: 'mosquito_misting_install', service_label: 'Mosquito Misting System Installation', is_taxable: true, residential_taxable: false, fl_statute_ref: 'FL §212.05(1)(i)1' },
  { service_key: 'mosquito_misting_service', service_label: 'Mosquito Misting Service', is_taxable: true, residential_taxable: false, fl_statute_ref: 'FL §212.05(1)(i)1' },
  { service_key: 'mosquito_misting_refill', service_label: 'Mosquito Misting Refill', is_taxable: true, residential_taxable: false, fl_statute_ref: 'FL §212.05(1)(i)1' },
];

function matchIlike(value, pattern) {
  const escaped = String(pattern || '')
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/%/g, '.*');
  return new RegExp(`^${escaped}$`, 'i').test(String(value || ''));
}

function fakeDb({ propertyType = 'residential', exemption = null } = {}) {
  return (table) => {
    const predicates = [];
    const builder = {
      where(arg, op, value) {
        if (typeof arg === 'function') arg.call(builder, builder);
        else if (op !== undefined && value === undefined) predicates.push({ col: arg, op: '=', val: op });
        else if (op !== undefined) predicates.push({ col: arg, op, val: value });
        return builder;
      },
      orWhere(col, op, value) {
        if (op !== undefined && value === undefined) predicates.push({ col, op: '=', val: op });
        else if (op !== undefined) predicates.push({ col, op, val: value });
        return builder;
      },
      andWhere(arg) { if (typeof arg === 'function') arg.call(builder, builder); return builder; },
      whereNull() { return builder; },
      orWhereNotNull() { return builder; },
      orderBy() { return builder; },
      async first() {
        if (table === 'customers') return { id: 'cust-1', property_type: propertyType, zip: MANATEE_ZIP };
        if (table === 'tax_exemptions') return exemption;
        if (table === 'service_taxability') {
          return TAXABILITY.find((row) => predicates.some((p) => {
            const target = row[p.col];
            if (String(p.op).toLowerCase() === 'ilike') return matchIlike(target, p.val);
            return target === p.val;
          })) || null;
        }
        if (table === 'tax_rates') {
          return { county: 'Manatee', combined_rate: '0.07', state_rate: '0.06', county_surtax: '0.01' };
        }
        return null;
      },
    };
    return builder;
  };
}

const calc = (serviceType, opts) => TaxCalculator.calculateTax('cust-1', serviceType, 100, { database: fakeDb(opts) });

const MOSQUITO_AND_MISTING_STRINGS = [
  'Monthly Mosquito Service',
  'Seasonal Mosquito Program',
  'mosquito_seasonal',
  'One-Time Mosquito Treatment',
  'one_time_mosquito',
  'Mosquito Misting System Refill',
  'Standard System (20-35 nozzles) Installation',
  'Compact System (12-19 nozzles) Installation',
  'Mosquito Misting Service Plan',
];

describe('mosquito & misting FL tax classification', () => {
  test('all residential mosquito and misting invoice strings resolve to 0% exempt', async () => {
    for (const serviceType of MOSQUITO_AND_MISTING_STRINGS) {
      const res = await calc(serviceType, { propertyType: 'residential' });
      expect(res.taxable).toBe(false);
      expect(res.rate).toBe(0);
      expect(res.amount).toBe(0);
    }
  });

  test('commercial mosquito and misting invoices keep the county tax rate (7% Manatee)', async () => {
    for (const serviceType of MOSQUITO_AND_MISTING_STRINGS) {
      const res = await calc(serviceType, { propertyType: 'commercial' });
      expect(res.taxable).toBe(true);
      expect(res.rate).toBe(0.07);
      expect(res.amount).toBe(7);
      expect(res.county).toBe('Manatee');
    }
  });
});
