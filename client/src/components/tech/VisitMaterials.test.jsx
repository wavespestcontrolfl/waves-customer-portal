// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { useVisitMaterials } from './VisitMaterials';

afterEach(cleanup);
const ITEMS = [{ label: 'Steel wool, bags', productId: 'wool' }, { label: 'Copper mesh, rolls', productId: 'mesh' }];
let sent;
function Sheet({ items = ITEMS, restored }) {
  const materials = useVisitMaterials({ items, restored });
  sent = materials.field;
  return <div>{materials.card(false)}</div>;
}

it('asks for the materials the visit lists and sends only what was entered', () => {
  render(<Sheet />);
  expect(sent()).toEqual({});
  fireEvent.change(screen.getByLabelText('Copper mesh, rolls'), { target: { value: '0.5' } });
  fireEvent.change(screen.getByLabelText('Steel wool, bags'), { target: { value: '0' } });
  expect(sent()).toEqual({ materialsUsed: [{ productId: 'mesh', amount: 0.5 }] });
});

it('keeps what a visit opened again was sent with', () => {
  render(<Sheet restored={{ materialsUsed: [{ productId: 'wool', amount: 2 }] }} />);
  expect(screen.getByLabelText('Steel wool, bags').value).toBe('2');
  expect(sent()).toEqual({ materialsUsed: [{ productId: 'wool', amount: 2 }] });
});

it('shows nothing on a visit with none', () => {
  const { container } = render(<Sheet items={[]} restored={{ materialsUsed: [{ productId: 'wool', amount: 2 }] }} />);
  expect(container.textContent).toBe('');
  expect(sent()).toEqual({});
});
