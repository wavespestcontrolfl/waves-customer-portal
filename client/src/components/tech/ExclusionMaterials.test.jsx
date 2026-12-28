// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { useExclusionMaterials } from './ExclusionMaterials';

afterEach(cleanup);
const PRODUCTS = [
  { id: 'seal', name: 'DAP Concrete sealant, gray (tube)', category: 'supplies' },
  { id: 'mesh', name: 'YAGJIA copper mesh for rodent exclusion', category: 'supplies' },
  { id: 'silicone', name: 'ASI 502 silicone sealant (10.2 oz)', category: 'supplies' },
  { id: 'screws', name: 'Self-tapping screw assortment', category: 'supplies' },
  { id: 'spray', name: 'Copper mesh lookalike spray', category: 'insecticide' },
];
let sent;
function Sheet(props) {
  const materials = useExclusionMaterials({ enabled: true, products: PRODUCTS, ...props });
  sent = materials.field;
  return <div>{materials.card(false)}</div>;
}

it('asks for the materials Inventory carries and sends only what was entered', () => {
  render(<Sheet />);
  expect(screen.getAllByRole('spinbutton')).toHaveLength(2);
  expect(sent()).toEqual({});
  fireEvent.change(screen.getByLabelText('Copper mesh, rolls'), { target: { value: '0.5' } });
  fireEvent.change(screen.getByLabelText('Concrete sealant, tubes'), { target: { value: '0' } });
  expect(sent()).toEqual({ materialsUsed: [{ productId: 'mesh', amount: 0.5 }] });
});

it('keeps what a visit opened again was sent with', () => {
  render(<Sheet restored={{ materialsUsed: [{ productId: 'seal', amount: 2 }] }} />);
  expect(screen.getByLabelText('Concrete sealant, tubes').value).toBe('2');
  expect(sent()).toEqual({ materialsUsed: [{ productId: 'seal', amount: 2 }] });
});

it('shows nothing on another service', () => {
  const { container } = render(<Sheet enabled={false} restored={{ materialsUsed: [{ productId: 'seal', amount: 2 }] }} />);
  expect(container.textContent).toBe('');
  expect(sent()).toEqual({});
});

it('leaves out a material Inventory lists more than once', () => {
  render(<Sheet products={[...PRODUCTS, { id: 'seal2', name: 'DAP Concrete sealant, tan (tube)', category: 'supplies' }]} />);
  expect(screen.queryByLabelText('Concrete sealant, tubes')).toBeNull();
  expect(screen.getByLabelText('Copper mesh, rolls')).toBeTruthy();
});
