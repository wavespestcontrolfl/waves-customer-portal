// What a lawn save on a finished visit still needs. That a picked spot spray opens with its gallons asked for: useProductRows below.
// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { expect, test } from 'vitest';
import { useProductRows, workedRows } from './FastCompleteLawnSheet';
import { missingOf } from './LateLawnProducts';

test('nothing picked, or no amount, does not save; taking off the last recorded product does', () => {
  expect(missingOf([], [])).toBe('Pick a product');
  expect(missingOf([], [{ productId: 'a' }])).toBe('');
  expect(missingOf([{ name: 'LESCO 24-0-11', totalAmount: '', amountUnit: 'lb' }], [])).toMatch(/^How much /);
});

test("a spot spray picked on a finished visit has no gallons until somebody says them; on a visit being completed it opens with the lawn's", () => {
  const celsius = { id: 'celsius', name: 'Celsius WG', category: 'herbicide', default_rate: '0.085', default_unit: 'oz/1000sf', application_method: 'spot_treatment' };
  const planned = { productId: 'celsius', name: 'Celsius WG', applicationMethod: 'spot_treatment', ratePer1000: 0.085, rateUnit: 'oz', carrierGalPer1000: 2 };
  const picked = (finished) => {
    const { result } = renderHook(() => useProductRows({ finished, planned: [], spotRules: true, visit: { id: 'v1' } }, [celsius]));
    const rows = () => workedRows(result.current.rows, { lawnSqft: 5000, wholeLawn: 5000, spotRules: true, weedMix: null });
    act(() => result.current.addProduct(celsius, { planned }));
    return { result, rows };
  };
  expect(Number(picked(false).rows()[0].sprayedGallons)).toBe(10);
  const { result, rows } = picked(true);
  expect(missingOf(rows(), [])).toBe('How many gallons?');
  act(() => result.current.updateRow('celsius', { sprayedGallons: '2' }));
  expect(missingOf(rows(), [])).toBe('');
  expect(Number(rows()[0].sprayedGallons)).toBe(2);
});
