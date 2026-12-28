// @vitest-environment jsdom
// A truck's row says when its warranty is about to end by miles, and says nothing before or after.
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import EquipmentList from './EquipmentList';

afterEach(cleanup);
const show = (miles) => render(<EquipmentList vehicles={[]} items={[{ id: 'v1', name: 'Sample van', category: 'vehicle', status: 'active', current_miles: miles, warranty_miles: 36000 }]} />);

it('warns in the last 1,000 miles only', () => {
  for (const miles of [null, 34999, 36000, 41000]) {
    show(miles);
    expect(screen.queryByText(/Warranty/)).not.toBeInTheDocument();
    cleanup();
  }
  show(35000);
  expect(screen.getByText('Warranty ends in 1,000 miles')).toHaveClass('text-alert-fg');
});
