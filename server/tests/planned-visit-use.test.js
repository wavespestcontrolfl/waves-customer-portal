'use strict';
// What a booked visit takes from the shelf, for the buy list, by the Job Card's own lines and amounts.
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
const { plannedVisitUse } = require('../services/job-card');

const product = (id, name, unit, epa) => ({ id, name, inventory_unit: unit, epa_reg_number: epa, active: true });
const catalog = [product('wsg', 'Atticus Antapex WSG', 'g', '91234-401'), product('igr', 'Tekko Pro IGR', 'fl_oz', '53883-335'), product('gel', 'Advion Evolution Cockroach Gel Bait', 'g', '100-1484')];
const plan = (serviceType, over = {}, options = {}) => plannedVisitUse({ serviceType, scheduledDate: '2026-12-28', addons: [], ...over }, { catalog, ...options });

describe('planned visit use', () => {
  test('a roach visit takes one 1-gallon tank of each spray; the optional gel is not planned', () => {
    expect(plan('Cockroach Control')).toEqual({ items: [{ productId: 'wsg', need: 10, unit: 'g' }, { productId: 'igr', need: 2, unit: 'fl_oz' }], open: false });
  });
  test('a mosquito visit takes one full 3.7-gallon tank, the only sprayer its card names', () => {
    const poly = product('poly', 'Suspend Polyzone', 'fl_oz', '101563-143');
    const { items } = plannedVisitUse({ serviceType: 'Mosquito Control', scheduledDate: '2026-12-28', addons: [] }, { catalog: [...catalog, poly] });
    expect(items.map((item) => [item.productId, Number(item.need.toFixed(2))])).toEqual([['poly', 4.07], ['igr', 3.7]]);
  });
  test('where the house mix plans the visit, only its add-on is read', () => {
    expect(plan('Quarterly Pest Control', {}, { hostPlanned: true })).toEqual({ items: [], open: false });
    const roach = { name: 'Cockroach Control', category: 'pest_control', serviceKey: null };
    expect(plan('Quarterly Pest Control', { addons: [roach] }, { hostPlanned: true }).items.map((item) => item.productId)).toEqual(['wsg', 'igr']);
  });
  test('trapping uses no product, which is known; a service no protocol claims is not', () => {
    expect(plan('Rodent Trapping')).toEqual({ items: [], open: false });
    expect(plan('Something Odd')).toEqual({ items: [], open: true });
  });
});
