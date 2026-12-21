// services/equipment-tech-projection.js: what a technician never gets from an
// equipment read (technician visibility audit 2026-11-04, A6 / C10).
const {
  isTechnicianCaller, stripEquipmentRow, stripMixCosts, stripFleetOverview, mapRows, stripMaintenanceRecord, stripAlert,
  stripPricedText,
} = require('../services/equipment-tech-projection');

describe('stripMixCosts', () => {
  const mix = {
    id: 'mix-1', name: 'Synthetic mix', tank_size_gal: 100, coverage_sqft: 10000,
    cost_per_tank: 6.67, cost_per_1000sf: 0.667, cost_incomplete: true,
    products: [{ product_name: 'Synthetic A', oz_per_tank: 8, rate_per_1000sf: 1, rate_unit: 'oz', cost_per_oz: 0.83, cost_in_tank: 6.67, cost_unknown: true }],
  };

  test('drops the totals, the incomplete flag and every per-line cost; keeps the recipe and the rates', () => {
    const out = stripMixCosts(mix);
    for (const key of ['cost_per_tank', 'cost_per_1000sf', 'cost_incomplete']) expect(out).not.toHaveProperty(key);
    expect(out.products[0]).toEqual({ product_name: 'Synthetic A', oz_per_tank: 8, rate_per_1000sf: 1, rate_unit: 'oz' });
    expect(out).toMatchObject({ name: 'Synthetic mix', tank_size_gal: 100, coverage_sqft: 10000 });
  });

  test('keeps the column shape: a JSON string stays a string', () => {
    const out = stripMixCosts({ ...mix, products: JSON.stringify(mix.products) });
    expect(typeof out.products).toBe('string');
    expect(JSON.parse(out.products)[0]).not.toHaveProperty('cost_per_oz');
  });

  test('still drops the totals when the products column is not a list', () => {
    const out = stripMixCosts({ ...mix, products: '{"not":"a list"}' });
    expect(out).not.toHaveProperty('cost_per_tank');
  });

  test('does not change its input', () => {
    stripMixCosts(mix);
    expect(mix.cost_per_tank).toBe(6.67);
    expect(mix.products[0].cost_per_oz).toBe(0.83);
  });
});

describe('row strips', () => {
  test('equipment, record and overview strips drop money and keep the rest', () => {
    expect(stripEquipmentRow({ name: 'A', purchase_price: 1, tax_equipment_id: 't', condition_rating: 7 })).toEqual({ name: 'A', condition_rating: 7 });
    expect(stripMaintenanceRecord({ task_name: 'T', total_cost: 2, receipt_url: 'u' })).toEqual({ task_name: 'T' });
    expect(stripFleetOverview({ total_assets: 2, ytd_fuel_cost: 3, ytd_maintenance_spend: 4, ytd_irs_deduction: 5 })).toEqual({ total_assets: 2 });
  });

  test('a missing row or list passes through', () => {
    expect(stripEquipmentRow(null)).toBeNull();
    expect(mapRows(undefined, stripEquipmentRow)).toBeUndefined();
  });

  test('only an admin is not a technician caller', () => {
    expect(isTechnicianCaller({ techRole: 'admin' })).toBe(false);
    expect(isTechnicianCaller({ techRole: 'technician' })).toBe(true);
    expect(isTechnicianCaller({})).toBe(true);
  });
});

// Owner 2026-10-03 / 2026-11-04: no prices for a technician. An asset's note and
// its specs carry what was paid, the vendor, the order and the price link.
describe('stripEquipmentRow: the asset note and the specs', () => {
  const buildFacts = { tank_capacity_gal: 4, tips: ['XR8004', 'TF-VS5'], variable_pressure: true };
  const row = {
    name: 'Synthetic sprayer',
    notes: 'Bought for $129.99 at Example Supply',
    specs: {
      ...buildFacts,
      paid_price: 129.99, current_price: 139.99, listed_price: 549, order_total: 587.43,
      current_price_url: 'https://shop.example.invalid/item', source: 'Example Marketplace order 000-0000000',
      orders: { example_marketplace: '000-1111111' }, vendor: 'Example Supply', asin: 'B000000000', sku: 'EX-100',
    },
  };

  test('a technician gets no asset note', () => {
    expect(stripEquipmentRow(row)).not.toHaveProperty('notes');
  });

  test('a technician gets the build facts and no price, vendor, order or link key', () => {
    expect(stripEquipmentRow(row).specs).toEqual(buildFacts);
  });

  test('a build fact whose value shows a dollar amount or a link is withheld', () => {
    const specs = {
      ...buildFacts,
      pump: 'Example 5.3 GPM ($219 to replace)',
      hose: { length_ft: 300, page: 'https://shop.example.invalid/hose' },
      regulator: 'see www.shop.example.invalid/regulator',
      valve: 'USD 75 at the counter',
    };
    expect(stripEquipmentRow({ specs }).specs).toEqual(buildFacts);
  });

  test('a nested object under a build key is withheld: it can carry any key', () => {
    const specs = { ...buildFacts, pump: { model: 'P-5', paid_price: 75 }, nozzles: ['TF-VS5', { paid: 4 }], gauge: null };
    expect(stripEquipmentRow({ specs }).specs).toEqual(buildFacts);
  });

  test('a key the list does not know is withheld', () => {
    expect(stripEquipmentRow({ specs: { ...buildFacts, replacement_value: 400, msrp: 450 } }).specs).toEqual(buildFacts);
  });

  test('specs stored as JSON text get the same filter; text that is not JSON gives null', () => {
    expect(stripEquipmentRow({ specs: JSON.stringify(row.specs) }).specs).toEqual(buildFacts);
    expect(stripEquipmentRow({ specs: '{not json' }).specs).toBeNull();
  });

  test('specs with no build fact, a list or a bare value give null; null stays null', () => {
    expect(stripEquipmentRow({ specs: { paid_price: 10 } }).specs).toBeNull();
    expect(stripEquipmentRow({ specs: ['paid 10'] }).specs).toBeNull();
    expect(stripEquipmentRow({ specs: 'paid $10' }).specs).toBeNull();
    expect(stripEquipmentRow({ specs: null }).specs).toBeNull();
  });

  test('does not change its input', () => {
    stripEquipmentRow(row);
    expect(row.notes).toBe('Bought for $129.99 at Example Supply');
    expect(row.specs.paid_price).toBe(129.99);
  });
});

describe('stripAlert', () => {
  test('cuts the estimated cost sentence and keeps the rest of the row', () => {
    const alert = { id: 'a-1', title: 'OVERDUE: Oil change', description: 'Due date: 4/4/2026. Due at 30,000 miles. Est. cost: $1,089.00.' };
    expect(stripAlert(alert)).toEqual({ ...alert, description: 'Due date: 4/4/2026. Due at 30,000 miles.' });
    expect(stripAlert({ description: 'Est. cost: $0.00.' }).description).toBe('');
  });

  test('withholds a description that still shows a dollar amount', () => {
    expect(stripAlert({ description: 'Shop quoted $  250 for the belt. Est. cost: $45.00.' }).description).toBeNull();
  });

  test('leaves a truck check alert, a missing description and a missing row alone', () => {
    const tool = { alert_type: 'tool_missing', description: 'Reported missing on the truck check.' };
    expect(stripAlert(tool)).toEqual(tool);
    expect(stripAlert({ id: 'a-2', description: null })).toEqual({ id: 'a-2', description: null });
    expect(stripAlert(null)).toBeNull();
  });
});

// Text a person typed can say what something cost. A technician gets the row
// without that field; text with no dollar amount stays.
describe('free text that shows a dollar amount', () => {
  test.each([
    ['an asset warranty', stripEquipmentRow, 'warranty_details'],
    ['a maintenance record description', stripMaintenanceRecord, 'description'],
    ['a maintenance record follow-up note', stripMaintenanceRecord, 'follow_up_notes'],
    ['a spray rig note', stripPricedText, 'notes'],
    ['a calibration verification note', stripPricedText, 'verification_notes'],
  ])('%s is withheld when it shows a dollar amount', (_label, strip, key) => {
    expect(strip({ id: 'row-1', [key]: 'Shop quoted $450 for the next service' })).toEqual({ id: 'row-1', [key]: null });
    expect(strip({ id: 'row-1', [key]: 'Replace the belt at 500 hours' })[key]).toBe('Replace the belt at 500 hours');
  });

  test('every strip function works on a list: a row past the first keeps its fields', () => {
    // Array.map also passes the row's index; a strip function must not read it as a field list.
    const rows = [{ id: 'row-1', notes: 'Rebuilt pump, paid $310' }, { id: 'row-2', notes: 'Runs at 40 PSI' }];
    expect(mapRows(rows, stripPricedText)).toEqual([{ id: 'row-1', notes: null }, { id: 'row-2', notes: 'Runs at 40 PSI' }]);
    for (const strip of [stripEquipmentRow, stripMaintenanceRecord, stripAlert]) {
      expect(mapRows([{ id: 'row-1' }, { id: 'row-2', task_name: 'Oil change' }], strip)[1]).toEqual({ id: 'row-2', task_name: 'Oil change' });
    }
  });

  test('a maintenance record goes out without its parts list', () => {
    expect(stripMaintenanceRecord({ id: 'rec-1', task_name: 'Oil change', parts_used: [{ part: 'Filter', cost: 12 }] }))
      .toEqual({ id: 'rec-1', task_name: 'Oil change' });
  });
});
