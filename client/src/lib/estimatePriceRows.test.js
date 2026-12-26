import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { discountLines, priceRows } from './estimatePriceRows';
import { ESTIMATE_SERVICES, serviceAt, serviceByKey } from './estimateServiceCatalog';

const estimate = {
  recurring: {
    tier: 'Silver', waveGuardTier: 'Silver', discount: 0.1, savings: 104, serviceCount: 2, palmInjectionAnn: 220,
    services: [
      { service: 'lawn_care', name: 'Lawn Care', perTreatment: 65.33, visitsPerYear: 9, annualAfterDiscount: 529.2 },
      { service: 'termite_bait', name: 'Termite Bait', visitsPerYear: 4, annualAfterDiscount: 288 },
    ],
  },
  oneTime: {
    membershipFee: 99,
    items: [{ service: 'termite_bait_installation', name: 'Trelona Installation', price: 522 }],
    specItems: [{ service: 'wdo_inspection', name: 'WDO Inspection', price: 175 }, { service: 'plugging', name: 'Plugging', price: null, quoteRequired: true }],
  },
  results: { injection: { appsPerYear: 1 } },
  manualDiscount: { type: 'PERCENT', value: 5, label: 'Senior Discount', amount: 50, recurringAmount: 40, oneTimeAmount: 10 },
};
const pick = (...keys) => keys.map(serviceByKey);

describe('the price rows', () => {
  it('says the largest area we price for plugging, in the server’s own number', () => {
    const line = { service: 'plugging', name: 'Lawn Plugging Service', price: null, quoteRequired: true, pricingKnobs: { maxAutoQuoteTrays: 4, plugsPerTray: 64 } };
    expect(priceRows({ oneTime: { specItems: [line] } }, pick('svcPlugging')).rows[0]).toMatchObject({ quote: true, limit: 'Over 256 sq ft' });
  });

  it('looks for each price under a name the pricing engine really uses', () => {
    const engine = path.resolve(import.meta.dirname, '../../../server/services/pricing-engine');
    const source = fs.readdirSync(engine).filter((file) => file.endsWith('.js')).map((file) => fs.readFileSync(path.join(engine, file), 'utf8')).join('\n');
    const names = ESTIMATE_SERVICES.flatMap((service) => [...service.lines, ...serviceAt(service, true).lines]);
    expect([...new Set(names)].filter((name) => !source.includes(`service: '${name}'`))).toEqual([]);
  });
  it('shows a plan per application after WaveGuard, a job at its price, and never drops a line nobody picked', () => {
    const { rows, extras } = priceRows(estimate, pick('svcLawn', 'svcTermiteBait', 'svcWdo', 'svcPlugging', 'svcInjection'));
    expect(rows.map((row) => row.price)).toEqual([58.8, 72, 175, null, 220]);
    expect(rows[3].quote).toBe(true);
    expect(extras.map((row) => [row.name, row.price])).toEqual([['Trelona Installation', 522], ['Setup fee', 99]]);
  });
  it('says so when a picked service has no price', () => {
    expect(priceRows(estimate, pick('svcPest')).rows[0]).toMatchObject({ price: null, missing: true });
  });
  it('shows every WaveGuard level, and none for one-time or commercial work', () => {
    const level = (recurring) => discountLines({ recurring })[0];
    expect(level({ tier: 'Bronze', discount: 0, savings: 0, serviceCount: 1 })).toMatchObject({ name: 'WaveGuard Bronze', facts: 'No discount', amount: 0 });
    expect(level({ tier: 'Gold', discount: 0.15, savings: 61.8, serviceCount: 3 })).toMatchObject({ name: 'WaveGuard Gold', facts: '15% off for the year', amount: 61.8 });
    expect(level({ tier: 'Silver', discount: 0.1, savings: 0, serviceCount: 2 })).toMatchObject({ facts: 'Does not apply to these services' });
    expect(level({ tier: 'Bronze', discount: 0, savings: 0, serviceCount: 0 })).toBeUndefined();
  });
  it('keeps a discount that takes nothing off, so it can be removed', () => {
    expect(discountLines({ manualDiscount: { type: 'PERCENT', value: 5, label: 'Senior Discount', amount: 0 } })).toEqual([
      { key: 'given', name: 'Senior Discount', facts: 'Does not apply to these services', amount: 0 },
    ]);
  });
  it('shows the WaveGuard and given discounts with what they cover', () => {
    expect(discountLines(estimate)).toEqual([
      { key: 'waveguard', name: 'WaveGuard Silver', facts: '10% off for the year', amount: 104 },
      { key: 'given', name: 'Senior Discount', facts: '5% off for the first year', amount: 50 },
    ]);
  });
});
