const {
  SiteOneProductUseError,
  scoreDeviation,
  evaluateProductUse,
  readSiteOneProductUse,
} = require('../services/tech-scorecard-siteone-use');

const TECH_ID = '11111111-1111-4111-8111-111111111111';

describe('tech-scorecard-siteone-use', () => {
  describe('scoreDeviation', () => {
    test('gives 100 within +/-15%, 0 at >=40% off, and exact half-up linear scores between', () => {
      expect(scoreDeviation(100, 0)).toBeNull();
      expect(scoreDeviation(100, 100)).toBe(100);
      expect(scoreDeviation(85, 100)).toBe(100);
      expect(scoreDeviation(115, 100)).toBe(100);
      expect(scoreDeviation(127.5, 100)).toBe(50);
      expect(scoreDeviation(72.5, 100)).toBe(50);
      expect(scoreDeviation(140, 100)).toBe(0);
      expect(scoreDeviation(60, 100)).toBe(0);
      // Symmetry check around 160 (both deviate by 44.01 -> exact 49.975 -> 49.98)
      expect(scoreDeviation(115.99, 160)).toBe(49.98);
      expect(scoreDeviation(204.01, 160)).toBe(49.98);
    });

    test('rejects invalid inputs', () => {
      expect(() => scoreDeviation(-1, 100)).toThrow(SiteOneProductUseError);
      expect(() => scoreDeviation(100, 100, { fullBandPct: 40, zeroBandPct: 40 })).toThrow(SiteOneProductUseError);
    });
  });

  describe('evaluateProductUse', () => {
    test('returns low_volume when no expected use or no attributed SiteOne buys exist', () => {
      const noExpected = evaluateProductUse([]);
      expect(noExpected.status).toBe('low_volume');
      expect(noExpected.reason).toBe('no_expected_use');
      expect(noExpected.score).toBeNull();

      const noBuys = evaluateProductUse([
        {
          productId: 'p1',
          name: 'Taurus SC',
          unit: 'fl_oz',
          costPerUnit: 1.5,
          costUnit: 'fl_oz',
          expectedQty: 100,
          actualQty: 0,
          serviceCount: 50,
          buyCount: 0,
        },
      ]);
      expect(noBuys.status).toBe('low_volume');
      expect(noBuys.reason).toBe('no_attributed_buys');
      expect(noBuys.score).toBeNull();
    });

    test('scores cost-weighted aggregate across multiple products with unit conversion on cost', () => {
      const res = evaluateProductUse([
        {
          productId: 'p1',
          name: 'Taurus SC',
          unit: 'fl_oz',
          costPerUnit: 1.0,
          costUnit: 'fl_oz',
          expectedQty: 1000, // $1000 expected
          actualQty: 1050,   // $1050 actual (+5%)
          serviceCount: 200,
          buyCount: 10,
        },
        {
          productId: 'p2',
          name: 'Gentrol Complete',
          unit: 'fl_oz',
          costPerUnit: 2.0,
          costUnit: 'fl_oz',
          expectedQty: 50, // $100 expected
          actualQty: 55,   // $110 actual (+10%)
          serviceCount: 30,
          buyCount: 2,
        },
      ]);
      // Total expected = $1100, actual = $1160 (+5.45% -> within 15% -> 100)
      expect(res.status).toBe('scored');
      expect(res.basis).toBe('cost_weighted');
      expect(res.score).toBe(100);
      expect(res.totals.expectedCost).toBe(1100);
      expect(res.totals.actualCost).toBe(1160);
    });

    test('prices a product from its vendor package when no unit cost is stored, as job costing does', () => {
      const res = evaluateProductUse([
        {
          productId: 'p1', name: 'Boxed trap', unit: 'each', costPerUnit: 2, costUnit: 'each',
          expectedQty: 10, actualQty: 0, serviceCount: 5, buyCount: 0,
        },
        {
          productId: 'p2', name: 'Bottled spray', unit: 'fl_oz', costPerUnit: null, costUnit: null,
          bestPrice: '78.00', unitSizeOz: '78', containerSize: '78 oz', // $1 a fl oz
          expectedQty: 100, actualQty: 100, serviceCount: 50, buyCount: 2,
        },
      ]);
      // $20 of traps not bought and $100 of spray bought in line: $100 of $120. Without the vendor price only
      // the $20 of traps would count, and the score would be 0.
      expect(res.totals).toMatchObject({ expectedCost: 120, actualCost: 100 });
      expect(res.score).toBe(93.33);
    });

    test('penalizes under-spraying (splash-and-dash) when SiteOne buys fall well below protocol', () => {
      const res = evaluateProductUse([
        {
          productId: 'p1',
          name: 'Taurus SC',
          unit: 'fl_oz',
          costPerUnit: 1.0,
          costUnit: 'fl_oz',
          expectedQty: 1000,
          actualQty: 725, // -27.5% -> halfway between 15% and 40% -> 50
          serviceCount: 200,
          buyCount: 6,
        },
      ]);
      expect(res.status).toBe('scored');
      expect(res.score).toBe(50);
      expect(res.deviationPct).toBe(-27.5);
    });

    test('fallback scoring uses unrounded quantities when unit costs are absent', () => {
      const res = evaluateProductUse([
        {
          productId: 'p1',
          name: 'Small-dose product',
          unit: 'gal',
          costPerUnit: null,
          costUnit: null,
          expectedQty: 0.014,
          actualQty: 0.007, // -50% -> score 0, even though both display-round to 0.01
          serviceCount: 10,
          buyCount: 1,
        },
      ]);
      expect(res.status).toBe('scored');
      expect(res.basis).toBe('unweighted_average');
      expect(res.score).toBe(0);
    });
  });

  describe('readSiteOneProductUse', () => {
    test('resolves catalog labels, service-specific areas, excludes lawn visits, and applies once-per-package only on initial visits', async () => {
      const mockConn = {
        raw: jest.fn()
          .mockResolvedValueOnce({
            rows: [
              {
                visit_key: 'visit-1',
                service_type: 'Bora-Care Treatment Service',
                service_key_snapshot: 'bora_care',
                home_sqft: 2000,
                lot_sqft: 10000,
                bed_sqft: 500,
              },
              {
                visit_key: 'visit-2',
                service_type: 'Mosquito Treatment',
                service_key_snapshot: 'mosquito',
                home_sqft: 2000,
                lot_sqft: 10000, // Mosquito uses lotSqFt (10,000), not home_sqft (2,000)
                bed_sqft: 500,
              },
              {
                visit_key: 'visit-3-lawn',
                service_type: 'Lawn Care',
                service_key_snapshot: 'lawn_care',
                home_sqft: 2000,
                lot_sqft: 10000,
                bed_sqft: 500,
              },
              {
                visit_key: 'visit-4-initial',
                service_type: 'Flea & Tick Treatment',
                service_key_snapshot: 'flea_tick',
                followup_source_service_id: null,
                home_sqft: 1000,
                lot_sqft: 5000,
                bed_sqft: 200,
              },
              {
                visit_key: 'visit-5-followup',
                service_type: 'Flea & Tick Treatment',
                service_key_snapshot: 'flea_tick',
                followup_source_service_id: 'visit-4-initial',
                home_sqft: 1000,
                lot_sqft: 5000,
                bed_sqft: 200,
              },
              {
                visit_key: 'visit-6-termite',
                service_type: 'Termite Bait',
                service_key_snapshot: 'termite_bait',
                home_sqft: 0,
                lot_sqft: 5000,
                bed_sqft: 200,
              },
            ],
          })
          .mockResolvedValueOnce({
            rows: [
              {
                service_type: 'Bora-Care Treatment',
                product_id: 'prod-1',
                product_name: 'Bora-Care',
                inventory_unit: 'fl_oz',
                cost_per_unit: '1.00',
                cost_unit: 'fl_oz',
                usage_amount: '1',
                usage_unit: 'gal',
                usage_per_1000sf: '3.64',
                notes: null,
              },
              {
                service_type: 'Mosquito Treatment - Essential Barrier',
                product_id: 'prod-2',
                product_name: 'Talak 7.9 F',
                inventory_unit: 'fl_oz',
                cost_per_unit: '2.00',
                cost_unit: 'fl_oz',
                usage_amount: '1',
                usage_unit: 'fl_oz',
                usage_per_1000sf: '0.5', // 0.5 * 10 = 5 fl_oz on 10,000 sq ft lot
                notes: null,
              },
              {
                service_type: 'Mosquito Treatment - IGR',
                product_id: 'prod-igr',
                product_name: 'Tekko Pro',
                inventory_unit: 'fl_oz',
                cost_per_unit: '3.00',
                cost_unit: 'fl_oz',
                usage_amount: '1',
                usage_unit: 'fl_oz',
                usage_per_1000sf: '0.2', // 0.2 * 10 = 2 fl_oz on 10,000 sq ft lot
                notes: null,
              },
              {
                service_type: 'Flea & Tick Treatment',
                product_id: 'prod-antapex',
                product_name: 'Antapex WSG',
                inventory_unit: 'g',
                cost_per_unit: '1.00',
                cost_unit: 'g',
                usage_amount: '10',
                usage_unit: 'g',
                usage_per_1000sf: null,
                notes: '[usage:once_per_package]',
              },
              {
                service_type: 'Termite Bait',
                product_id: 'prod-trelona',
                product_name: 'Trelona ATBS',
                inventory_unit: 'each',
                cost_per_unit: '12.00',
                cost_unit: 'each',
                usage_amount: '16',
                usage_unit: 'station',
                usage_per_1000sf: null,
                notes: null,
              },
              {
                // Flat Lawn Care seasonal mapping must NOT be applied to lawn visits
                service_type: 'Lawn Care',
                product_id: 'prod-seasonal',
                product_name: 'April-Only Acelepryn',
                inventory_unit: 'fl_oz',
                cost_per_unit: '10.00',
                cost_unit: 'fl_oz',
                usage_amount: '4',
                usage_unit: 'fl_oz',
                usage_per_1000sf: null,
                notes: null,
              },
            ],
          })
          .mockResolvedValueOnce({
            rows: [
              { product_id: 'prod-1', unit: 'gal', bought_qty: '7.28', buy_count: 2 },
              { product_id: 'prod-2', unit: 'fl_oz', bought_qty: '5', buy_count: 1 },
              { product_id: 'prod-igr', unit: 'fl_oz', bought_qty: '2', buy_count: 1 },
              { product_id: 'prod-antapex', unit: 'g', bought_qty: '10', buy_count: 1 },
              { product_id: 'prod-trelona', unit: 'each', bought_qty: '16', buy_count: 1 },
            ],
          }),
      };

      const res = await readSiteOneProductUse(TECH_ID, { from: '2027-01-01', to: '2027-03-31' }, {}, mockConn);
      expect(res.status).toBe('scored');
      expect(res.score).toBe(100);
      expect(res.totals.serviceCount).toBe(4);
      expect(res.products.find((p) => p.productId === 'prod-seasonal')).toBeUndefined();
      expect(res.products.find((p) => p.productId === 'prod-1').expectedQty).toBe(931.84);
      expect(res.products.find((p) => p.productId === 'prod-2').expectedQty).toBe(5);
      // Composite mosquito program includes both barrier and IGR components
      expect(res.products.find((p) => p.productId === 'prod-igr').expectedQty).toBe(2);
      // Only initial flea visit counts once-per-package Antapex (10 g, not 20 g)
      expect(res.products.find((p) => p.productId === 'prod-antapex').expectedQty).toBe(10);
      // Station item-count unit converts cleanly to catalog 'each'
      expect(res.products.find((p) => p.productId === 'prod-trelona').expectedQty).toBe(16);

      // Verify canonical visit CTE, safe home_sqft (no lawn-mirror alias), and undo exclusion
      const visitSql = mockConn.raw.mock.calls[0][0];
      const buySql = mockConn.raw.mock.calls[2][0];
      expect(visitSql).toContain('WITH canonical_records AS');
      expect(visitSql).toContain('0 AS home_sqft');
      expect(visitSql).not.toContain('property_sqft');
      expect(buySql).toContain('undoOfMovementId');
    });

    test('preserves Precision Barrier mosquito program instead of substituting Essential Barrier', async () => {
      const mockConn = {
        raw: jest.fn()
          .mockResolvedValueOnce({
            rows: [
              {
                visit_key: 'visit-precision',
                service_type: 'Mosquito Treatment - Precision Barrier',
                service_key_snapshot: 'mosquito',
                home_sqft: 0,
                lot_sqft: 10000,
                bed_sqft: 0,
              },
            ],
          })
          .mockResolvedValueOnce({
            rows: [
              {
                service_type: 'Mosquito Treatment - Essential Barrier',
                product_id: 'prod-bif',
                product_name: 'Talak 7.9 F',
                inventory_unit: 'fl_oz',
                cost_per_unit: '2.00',
                cost_unit: 'fl_oz',
                usage_amount: '1',
                usage_unit: 'fl_oz',
                usage_per_1000sf: '0.5',
                notes: null,
              },
              {
                service_type: 'Mosquito Treatment - Precision Barrier',
                product_id: 'prod-scion',
                product_name: 'Scion',
                inventory_unit: 'fl_oz',
                cost_per_unit: '4.00',
                cost_unit: 'fl_oz',
                usage_amount: '0.5',
                usage_unit: 'fl_oz',
                usage_per_1000sf: '0.3', // 3 fl_oz on 10,000 sq ft lot
                notes: null,
              },
              {
                service_type: 'Mosquito Treatment - IGR',
                product_id: 'prod-igr',
                product_name: 'Tekko Pro',
                inventory_unit: 'fl_oz',
                cost_per_unit: null, // no stored unit cost: priced from the vendor package, $3 a fl oz
                cost_unit: null,
                best_price: '96.00',
                unit_size_oz: '32',
                container_size: '32 oz',
                usage_amount: '1',
                usage_unit: 'fl_oz',
                usage_per_1000sf: '0.2', // 2 fl_oz on 10,000 sq ft lot
                notes: null,
              },
            ],
          })
          .mockResolvedValueOnce({
            rows: [
              { product_id: 'prod-scion', unit: 'fl_oz', bought_qty: '3', buy_count: 1 },
              { product_id: 'prod-igr', unit: 'fl_oz', bought_qty: '2', buy_count: 1 },
            ],
          }),
      };

      const res = await readSiteOneProductUse(TECH_ID, { from: '2027-01-01', to: '2027-03-31' }, {}, mockConn);
      expect(res.status).toBe('scored');
      expect(res.score).toBe(100);
      expect(res.products.find((p) => p.productId === 'prod-bif')).toBeUndefined();
      expect(res.products.find((p) => p.productId === 'prod-scion').expectedQty).toBe(3);
      expect(res.products.find((p) => p.productId === 'prod-igr')).toMatchObject({ expectedQty: 2, expectedCost: 6 });
      expect(mockConn.raw.mock.calls[1][0]).toMatch(/pc\.best_price,\s+pc\.unit_size_oz,\s+pc\.unit_weight_oz,\s+pc\.container_size/);
    });

    test('rejects invalid technicianId or inverted window', async () => {
      await expect(readSiteOneProductUse('not-a-uuid', { from: '2027-01-01', to: '2027-03-31' }))
        .rejects.toThrow(SiteOneProductUseError);
      await expect(readSiteOneProductUse(TECH_ID, { from: '2027-04-01', to: '2027-03-31' }))
        .rejects.toThrow(SiteOneProductUseError);
    });
  });

  test('visits that share the name Mosquito Control Service read the list of their saved catalog key', () => {
    const { resolveUsageRowsForVisit } = require('../services/tech-scorecard-siteone-use');
    const usage = new Map(Object.entries({
      'mosquito treatment - monthly plan': [{ product_id: 'monthly' }],
      'mosquito treatment - seasonal plan': [{ product_id: 'seasonal' }],
      'mosquito treatment - essential barrier': [{ product_id: 'barrier' }],
      'mosquito treatment - igr': [{ product_id: 'igr' }],
    }));
    const products = (key) => resolveUsageRowsForVisit({ service_type: 'Mosquito Control Service', service_key_snapshot: key }, usage).map((row) => row.product_id);
    expect(products('mosquito_monthly')).toEqual(['monthly']);
    expect(products('mosquito_seasonal')).toEqual(['seasonal']);
    for (const key of ['mosquito_one_time', 'mosquito_event', 'mosquito_misting_service', null]) expect(products(key)).toEqual(['barrier', 'igr']);
  });
});
