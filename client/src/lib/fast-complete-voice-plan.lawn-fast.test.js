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

  test('updates an untouched planned row (fromPlan: true, no active flag)', () => {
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
    expect(plan.patches['p-fert']).toMatchObject({ totalAmount: '20', amountUnit: 'lb', fromLast: false });
    expect(plan.checks).toEqual([]);
  });

  test('keeps a tech-edited Regular Lawn row (fromPlan: false) and asks nothing', () => {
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
    expect(plan.checks).toEqual([]);
  });

  test('newer words correct what an earlier read set; a way the tech picked stays', () => {
    const read = (row, product) => planLawnVoiceFill({ fill: { products: [{ productId: 'p-fert', heard: '', ...product }], unclear: [] }, rows: [row], catalog, methods: ['granular_broadcast', 'spot_treatment'], makeRow }).patches['p-fert'];
    const row = { productId: 'p-fert', name: '24-0-11 Fertilizer', dimension: 'weight', totalAmount: '15', amountUnit: 'lb', method: 'granular_broadcast', fromPlan: true };
    const filled = { ...row, fromPlan: false, ...read(row, { amount: 20, unit: 'lb', method: 'spot_treatment' }) };
    expect(filled).toMatchObject({ totalAmount: '20', method: 'spot_treatment' });
    expect(read(filled, { amount: 22, unit: 'lb', method: 'granular_broadcast' })).toMatchObject({ totalAmount: '22', method: 'granular_broadcast' });
    expect(read({ ...filled, methodPicked: true }, { amount: 20, unit: 'lb', method: 'granular_broadcast' })).toBeUndefined();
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
