// @vitest-environment jsdom
import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { keepVisitPick, keepVisitRates, visitPicks, visitRate } from '../../lib/visit-rates';
import useVisitPicks from './useVisitPicks';

const GEL = { id: 'GEL', name: 'Gel' };
const ON = { productId: 'GEL', added: true };
beforeEach(() => localStorage.clear());
afterEach(cleanup);

function open(rows, products = [GEL, { id: 'OTHER' }]) {
  const add = vi.fn();
  const remove = vi.fn();
  const view = renderHook((props) => useVisitPicks('v1', 'pest', props.products, props.rows, add, remove), { initialProps: { products, rows } });
  return { add, remove, show: (next) => view.rerender({ products: [GEL, { id: 'OTHER' }], rows: next }), close: view.unmount };
}

it('adds each picked product once, when the product list has loaded', () => {
  keepVisitPick('v1', 'pest', 'GEL');
  keepVisitPick('v2', 'pest', 'OTHER');
  const sheet = open([], []);
  expect(sheet.add).not.toHaveBeenCalled();
  sheet.show([]);
  sheet.show([ON]);
  expect(sheet.add.mock.calls).toEqual([[GEL]]);
});

it('switches on one that is there and off, and leaves one that is on', () => {
  keepVisitPick('v1', 'pest', 'GEL');
  expect(open([{ ...ON, active: false }]).add).toHaveBeenCalledWith(GEL);
  expect(open([ON]).add).not.toHaveBeenCalled();
});

it.each([['removed', []], ['switched off', [{ ...ON, active: false }]]])('a pick %s on the sheet is forgotten, and its rate stays', (_how, after) => {
  keepVisitPick('v1', 'pest', 'GEL');
  keepVisitRates('v1', { GEL: { amount: 1, unit: 'oz', per: 'gallon' } }, true);
  const sheet = open([]);
  sheet.show([ON]);
  expect(visitPicks('v1', 'pest')).toEqual(['gel']);
  sheet.show(after);
  expect(visitPicks('v1', 'pest')).toEqual([]);
  expect(visitRate('v1', 'GEL')).toMatchObject({ amount: 1 });
});

it('one a pick added and Diagnose took back comes off a saved draft; the technician’s own stays', () => {
  keepVisitPick('v1', 'pest', 'GEL');
  const first = open([]);
  first.show([ON]);
  first.close();
  keepVisitPick('v1', 'pest', 'GEL', false);
  const again = open([ON]);
  expect(again.remove).toHaveBeenCalledWith('GEL');
  again.close();
  expect(open([ON]).remove).not.toHaveBeenCalled(); // added by hand since

  keepVisitPick('v1', 'pest', 'GEL');
  open([ON]).close(); // already on the sheet when it was picked
  keepVisitPick('v1', 'pest', 'GEL', false);
  expect(open([ON]).remove).not.toHaveBeenCalled();
});

it('a visit since changed to other work starts with none of its old picks', () => {
  keepVisitPick('v1', 'lawn', 'GEL');
  expect(open([]).add).not.toHaveBeenCalled();
});
