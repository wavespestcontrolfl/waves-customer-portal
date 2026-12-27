// @vitest-environment jsdom
import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { keepVisitPick, keepVisitRates, visitPicks, visitRate } from '../../lib/visit-rates';
import useVisitPicks from './useVisitPicks';

const GEL = { id: 'GEL', name: 'Gel' };
beforeEach(() => localStorage.clear());
afterEach(cleanup);

it('adds each picked product once, when the product list has loaded', () => {
  keepVisitPick('v1', 'GEL');
  keepVisitPick('v2', 'OTHER');
  const add = vi.fn();
  const { rerender } = renderHook(({ products }) => useVisitPicks('v1', products, add, vi.fn()), { initialProps: { products: [] } });
  expect(add).not.toHaveBeenCalled();
  rerender({ products: [GEL, { id: 'OTHER' }] });
  rerender({ products: [GEL, { id: 'OTHER' }] });
  expect(add.mock.calls).toEqual([[GEL]]);
});

it('a product taken off is forgotten, and a pick and a rate keep each other', () => {
  keepVisitPick('v1', 'GEL');
  keepVisitRates('v1', { GEL: { amount: 1, unit: 'oz', per: 'gallon' } }, true);
  expect(visitPicks('v1')).toEqual(['gel']);
  const remove = vi.fn();
  const { result } = renderHook(() => useVisitPicks('v1', [GEL], vi.fn(), remove));
  result.current('GEL');
  expect(remove).toHaveBeenCalledWith('GEL');
  expect(visitPicks('v1')).toEqual([]);
  expect(visitRate('v1', 'GEL')).toMatchObject({ amount: 1 });
});
