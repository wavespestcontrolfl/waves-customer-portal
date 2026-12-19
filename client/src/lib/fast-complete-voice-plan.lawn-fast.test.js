import { describe, expect, test } from 'vitest';
import { planLawnVoiceFill } from './fast-complete-voice-plan';

describe('planLawnVoiceFill for Regular Lawn Fast Complete rows', () => {
  const catalog = [
    { id: 'p-fert', name: '24-0-11 Fertilizer', dimension: 'weight', units: ['lb', 'oz'] },
    { id: 'p-dismiss', name: 'Dismiss Turf Herbicide', dimension: 'liquid', units: ['fl_oz', 'gal'] },
  ];
  const makeRow = (product) => ({
    productId: product.id,
    name: product.name,
    dimension: product.dimension,
    units: product.units,
    totalAmount: '',
    amountUnit: product.units[0],
    method: '',
    fromPlan: false,
  });

  test('updates an untouched planned row (fromPlan: true, no active flag) with confirm', () => {
    const rows = [
      { productId: 'p-fert', name: '24-0-11 Fertilizer', dimension: 'weight', units: ['lb', 'oz'], totalAmount: '15', amountUnit: 'lb', method: 'granular_broadcast', fromPlan: true },
    ];
    const plan = planLawnVoiceFill({
      fill: {
        products: [{ productId: 'p-fert', amount: 20, unit: 'lb', method: 'granular_broadcast', heard: '20 lb of 24-0-11' }],
        unclear: [],
      },
      rows,
      catalog,
      methods: ['granular_broadcast', 'spot_treatment'],
      makeRow,
    });
    expect(plan.patches['p-fert']).toEqual({ totalAmount: '20', amountUnit: 'lb', fromLast: false });
    expect(plan.confirms).toHaveLength(1);
    expect(plan.checks).toEqual([]);
  });

  test('raises a Check instead of overwriting a tech-edited Regular Lawn row (fromPlan: false)', () => {
    const rows = [
      { productId: 'p-fert', name: '24-0-11 Fertilizer', dimension: 'weight', units: ['lb', 'oz'], totalAmount: '18', amountUnit: 'lb', method: 'granular_broadcast', fromPlan: false },
    ];
    const plan = planLawnVoiceFill({
      fill: {
        products: [{ productId: 'p-fert', amount: 20, unit: 'lb', method: 'granular_broadcast', heard: '20 lb of 24-0-11' }],
        unclear: [],
      },
      rows,
      catalog,
      methods: ['granular_broadcast', 'spot_treatment'],
      makeRow,
    });
    expect(plan.patches).toEqual({});
    expect(plan.checks).toHaveLength(1);
    expect(plan.checks[0].text).toContain('You entered');
  });

  test('adds a newly dictated catalog product onto Regular Lawn without setting active:false', () => {
    const plan = planLawnVoiceFill({
      fill: {
        products: [{ productId: 'p-dismiss', amount: 2, unit: 'fl_oz', method: 'spot_treatment', heard: '2 fl oz Dismiss' }],
        unclear: [],
      },
      rows: [],
      catalog,
      methods: ['granular_broadcast', 'spot_treatment'],
      makeRow,
    });
    expect(plan.added).toHaveLength(1);
    expect(plan.added[0]).toEqual(expect.objectContaining({
      productId: 'p-dismiss',
      totalAmount: '2',
      amountUnit: 'fl_oz',
      method: 'spot_treatment',
    }));
  });
});
