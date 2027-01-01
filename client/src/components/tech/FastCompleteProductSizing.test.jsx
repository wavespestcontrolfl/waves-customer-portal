// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { SprayGallons } from './FastCompleteProductSizing';

afterEach(cleanup);

// A spray the technician added, mixed at 0.5 fl oz per gallon.
const spray = (extra) => ({ productId: 'p1', name: 'Sample SC', active: true, dimension: 'liquid', amountUnit: 'fl_oz', totalAmount: '', product: { id: 'p1', name: 'Sample SC', category: 'insecticide', formulation: 'SC', default_rate_per_1000: 0.5, default_unit: 'fl oz/gal', rate_unit: 'fl oz/gal' }, ...extra });

function tapTwo(row) {
  let after = row;
  render(<SprayGallons row={row} method="spot_treatment" onChange={(patch) => { after = { ...row, ...patch }; }} />);
  fireEvent.click(screen.getByRole('button', { name: '2' }));
  return after;
}

test('an amount typed on an added spray stays when gallons are tapped after it, and both are recorded as entered', () => {
  expect(tapTwo(spray({ totalAmount: '3', amountByHand: true }))).toMatchObject({ totalAmount: '3', sprayedGallons: 2, ownMix: true, amountTyped: true });
});

test('with no amount typed, the gallons fill it in', () => {
  const after = tapTwo(spray());
  expect([Number(after.totalAmount), after.sprayedGallons]).toEqual([1, 2]);
});
