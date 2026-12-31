jest.mock('../models/db', () => jest.fn());

const { withWrittenOff, activeEquipment } = require('../services/tax-equipment');
const { prorateDepreciation } = require('../services/pnl-report');

const van = {
  name: 'Example van', asset_category: 'vehicle', irs_class: '5-year', purchase_date: '2025-12-17',
  placed_in_service_date: '2026-02-12', purchase_cost: '40000.00', depreciation_method: 'MACRS',
  business_use_pct: '100', business_use_confirmed: true, luxury_auto_exempt: true, active: true,
  accumulated_depreciation: '0.00', current_book_value: '40000.00',
};
const sprayer = {
  name: 'Example sprayer', asset_category: 'equipment', irs_class: '7-year', purchase_date: '2026-08-29',
  purchase_cost: '1800.00', depreciation_method: 'bonus_100', active: true, accumulated_depreciation: '0.00', current_book_value: '1800.00',
};
const figures = (asset, through) => {
  const [row] = withWrittenOff([asset], through);
  return [row.accumulated_depreciation, row.current_book_value];
};

describe('what is written off on equipment', () => {
  test('a van on the five-year schedule adds up year by year and stops at its cost', () => {
    expect(figures(van, '2026-02-11')).toEqual([0, 40000]);
    expect(figures(van, '2026-12-31')).toEqual([8000, 32000]); // 20%
    expect(figures(van, '2027-12-31')).toEqual([20800, 19200]); // and 32%
    expect(figures(van, '2040-12-31')).toEqual([40000, 0]);
  });

  test('the first year matches the profit and loss report', () => {
    const items = withWrittenOff([van, sprayer], '2026-12-30');
    const total = items.reduce((sum, item) => sum + item.accumulated_depreciation, 0);
    expect(total).toBeCloseTo(prorateDepreciation([van, sprayer], '2026-01-01', '2026-12-30'), 1);
  });

  test('a saved figure larger than the schedule stays, and an unconfirmed van stays at nothing', () => {
    expect(figures({ ...van, accumulated_depreciation: '9000.00' }, '2026-12-31')).toEqual([9000, 31000]);
    expect(figures({ ...van, business_use_confirmed: false }, '2026-12-31')).toEqual([0, 40000]);
  });

  test('an archived item that was not sold keeps its figures and does not change the others, as in the report', () => {
    const archived = { ...van, name: 'Example archived van', purchase_cost: '80000.00', placed_in_service_date: '2026-11-10', active: false };
    const rows = withWrittenOff([archived, van], '2026-12-31');
    expect(rows.map((row) => [row.name, Number(row.accumulated_depreciation)])).toEqual([['Example archived van', 0], ['Example van', 8000]]);
    const sold = { ...archived, disposed: true, disposal_date: '2027-03-01' };
    expect(withWrittenOff([sold, van], '2026-12-31')[1].accumulated_depreciation).toBe(0); // still counts toward the mid-quarter check
  });

  test('the totals leave out what is no longer active', async () => {
    const conn = () => Promise.resolve([sprayer, { ...sprayer, name: 'Example sold sprayer', active: false }]);
    expect(await activeEquipment(conn)).toMatchObject({ totalCost: 1800, writtenOff: 1800, bookValue: 0, fullyWrittenOff: 1 });
  });
});
