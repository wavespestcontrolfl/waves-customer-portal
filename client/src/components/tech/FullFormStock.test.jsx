// @vitest-environment jsdom
import React, { useState } from 'react';
import { afterEach, expect, test } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { FullFormStock, NO_STOCK_USED, anyStockUsed, restoredStockUsed, stockUsedFields } from './FullFormStock';

afterEach(cleanup);
const items = [{ label: 'Victor traps', traps: true, step: 1, productIds: ['victor'] }, { label: 'Screws and washers', productIds: ['screw', 'washer'], step: 10 }];
const check = [{ type: 'rodent_trapping', values: { trap_visit_type: 'Follow-up check' } }];
let used;
function Form(props) {
  const [value, setValue] = useState(NO_STOCK_USED);
  used = value;
  return <FullFormStock items={items} sections={check} worked value={value} onChange={setValue} {...props} />;
}

test('what is tapped is what the completion sends, and what a draft gives back', () => {
  render(<Form />);
  expect(anyStockUsed(used)).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: '10 more: Screws and washers' }));
  fireEvent.click(screen.getByRole('button', { name: '1 less: Victor traps' }));
  expect(anyStockUsed(used)).toBe(true);
  const saved = restoredStockUsed(JSON.parse(JSON.stringify(used)));
  expect(stockUsedFields(saved, { items, sections: check, worked: true })).toEqual({
    materialsUsed: [{ productId: 'screw', amount: 10 }, { productId: 'washer', amount: 10 }], trapsUsed: -1,
  });
  expect(stockUsedFields(saved, { items, sections: [], worked: true })).not.toHaveProperty('trapsUsed');
  expect(stockUsedFields(saved, { items, sections: check, worked: false })).toEqual({});
  expect(restoredStockUsed(undefined)).toEqual(NO_STOCK_USED);
});

test('nothing shows on a visit that did no work, or has nothing to count', () => {
  const { container, rerender } = render(<Form worked={false} />);
  expect(container.innerHTML).toBe('');
  rerender(<Form items={undefined} sections={[]} />);
  expect(container.innerHTML).toBe('');
  rerender(<Form items={items.slice(0, 1)} sections={[]} />);
  expect(container.innerHTML).toBe('');
});
