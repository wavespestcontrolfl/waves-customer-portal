/**
 * Pricing audit — rodent bait rows (codex #3591 r11).
 *
 * (P2) The one-time bait-station setup is not separately COGS-applicable —
 * hardware is costed under the recurring rodent program — so a standalone
 * non-member rodent quote must not read as missing_cogs.
 * (P2) A pinned pre-realignment rodent row carries the legacy no-discount
 * posture; the audit must honor it rather than apply the plan-wide %.
 */
const {
  buildEstimatePricingAudit,
  keyFromName,
  normalizeOneTimeLines,
  normalizeRecurringLines,
} = require('../services/estimate-pricing-audit');

describe('estimate pricing audit — rodent bait (codex #3591 r11)', () => {
  test('the bait-station setup keys to rodent_bait_setup (never termite) and is COGS not-applicable', () => {
    expect(keyFromName('Bait Station Setup')).toBe('rodent_bait_setup');
    expect(keyFromName('Rodent Bait Stations')).toBe('rodent_bait');
    expect(keyFromName('Termite Bait Station Monitoring')).toBe('termite_bait');
    const lines = normalizeOneTimeLines({
      oneTime: { items: [{ service: 'rodent_bait_setup', name: 'Bait Station Setup', price: 99 }] },
    });
    expect(lines).toEqual([expect.objectContaining({ serviceKey: 'rodent_bait_setup', price: 99, skipCogs: true })]);
    // Legacy shape without a service key resolves by name the same way.
    expect(normalizeOneTimeLines({ oneTime: { items: [{ name: 'Bait Station Setup', price: 99 }] } })[0])
      .toMatchObject({ serviceKey: 'rodent_bait_setup', skipCogs: true });
    // The MAPPED (server-generated) shape places the setup in specItems.
    expect(normalizeOneTimeLines({ oneTime: { items: [], specItems: [{ service: 'rodent_bait_setup', name: 'Bait Station Setup', price: 99 }] } })[0])
      .toMatchObject({ serviceKey: 'rodent_bait_setup', skipCogs: true, priceSource: 'saved_estimate.result.oneTime.specItems' });
  });

  test('a pinned legacy rodent row keeps its disclosed rate under a plan-wide tier discount; a new-model row takes it', () => {
    const result = {
      recurring: {
        discount: 0.1,
        services: [
          { service: 'pest_control', name: 'Pest Control', mo: 100 },
          {
            service: 'rodent_bait', name: 'Rodent Bait Stations', mo: 49,
            legacyPinnedReplay: true, discountable: false, waveGuardDiscountEligible: false, excludeFromPctDiscount: true,
          },
        ],
      },
    };
    const lines = normalizeRecurringLines(result);
    expect(lines.find((l) => l.serviceKey === 'pest_control')).toMatchObject({ monthly: 90, price: 1080, discount: 0.1 });
    expect(lines.find((l) => l.serviceKey === 'rodent_bait')).toMatchObject({ monthly: 49, price: 588, discount: 0 });
    // A 2026-08-29+ row (marker, no exclusion flags) is discounted like any plan row.
    const fresh = normalizeRecurringLines({
      recurring: { discount: 0.1, services: [{ service: 'rodent_bait', name: 'Rodent Bait Stations', mo: 29.67, perApplicationBilled: true, stations: 5 }] },
    });
    expect(fresh[0]).toMatchObject({ discount: 0.1, monthly: 26.7 });
  });
});

describe('estimate pricing audit: rodent bait is costed for every station', () => {
  const pail = { usage_unit: 'blocks', usage_per_1000sf: null, notes: null, cost_per_unit: null, unit_weight_oz: '1.0000', inventory_unit: 'lb' };
  const inventory = {
    available: true,
    rows: [
      { ...pail, service_type: 'Rodent Bait', product_name: 'Tomcat', usage_amount: '6.0000', best_price: '43.09', unit_size_oz: '68.00' },
      { ...pail, service_type: 'Commercial Rodent Bait', product_name: 'Contrac', usage_amount: '8.0000', best_price: '107.09', unit_size_oz: '288.00' },
    ],
  };
  const row = { service: 'rodent_bait', name: 'Rodent Bait Stations', mo: 29.67, visitsPerYear: 4 };
  const audit = async (data) => {
    const { lines } = await buildEstimatePricingAudit({ estimate_data: data }, { inventory });
    return lines.filter((l) => l.serviceKey === 'rodent_bait');
  };

  test('the quoted station count multiplies the per-station bait on every saved shape', async () => {
    const expected = { totalPerVisit: 19.01, fixedCost: 0, estimatedCost: 76.04 };
    const [mapped] = await audit({ result: { recurring: { services: [{ ...row, stations: 5 }] } } });
    const [beside] = await audit({ result: { recurring: { services: [row] }, results: { rodBait: { stations: 5 } } } });
    const [raw] = await audit({ engineResult: { lineItems: [{ ...row, annual: 356, monthly: 29.67, stations: 5 }] } });
    const merged = await audit({ result: { recurring: { services: [{ ...row, annual: 356 }] }, lineItems: [{ ...row, annual: 356, stations: 5 }] } });
    expect(merged).toHaveLength(1);
    for (const line of [mapped, beside, raw, merged[0]]) {
      expect(line.cogs).toMatchObject(expected);
      expect(line.warnings.join()).not.toMatch(/station count|normalized/);
    }
  });

  test('a business uses the commercial bait list', async () => {
    const [line] = await audit({ result: { recurring: { services: [{ ...row, service: 'commercial_rodent_bait', name: 'Commercial Rodent Bait Stations', stations: 10, visitsPerYear: 12 }] } } });
    expect(line.cogs.lines).toEqual([expect.objectContaining({ productName: 'Contrac', cost: 29.75 })]);
    expect(line.cogs.visitsPerYear).toBe(12);
  });

  test('with no saved count the cost covers one station and says so', async () => {
    const [line] = await audit({ result: { recurring: { services: [row] } } });
    expect(line.cogs.totalPerVisit).toBe(3.8);
    expect(line.warnings).toContain('Tomcat: station count not saved, so the cost covers one station');
  });
});
