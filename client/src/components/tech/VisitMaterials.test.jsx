// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ProductSlides } from './ProductList';
import { useVisitMaterials } from './VisitMaterials';

vi.mock('../../lib/adminFetch', () => ({ adminFetch: async () => ({ ok: true, json: async () => ({ photos: {} }) }) }));
afterEach(cleanup);
const ITEMS = [
  { label: 'Steel wool pads', productIds: ['wool'], step: 1 },
  { label: 'Concrete sealant', productIds: ['dap'], slide: true },
  { label: 'Screws and washers', productIds: ['screws', 'washers'], step: 10 },
];
let sent;
function Sheet({ items = ITEMS, restored, locked = false }) {
  const materials = useVisitMaterials({ items, restored });
  sent = materials.field;
  return <div>{materials.card(locked)}</div>;
}
const tap = (name) => fireEvent.click(screen.getByRole('button', { name }));

it('counts by taps, slides the sealant, and sends only what was used', () => {
  render(<Sheet />);
  expect(sent()).toEqual({});
  tap('1 more: Steel wool pads');
  tap('1 more: Steel wool pads');
  tap('1 less: Steel wool pads');
  fireEvent.change(screen.getByRole('slider', { name: 'Concrete sealant' }), { target: { value: '2' } });
  expect(sent()).toEqual({ materialsUsed: [{ productId: 'wool', amount: 1 }, { productId: 'dap', amount: 0.5 }] });
});

it('takes the size of wire mesh in one tap, and a second tap takes it off', () => {
  const mesh = { label: 'Wire mesh', productIds: ['mesh'], choices: [{ label: '6 × 9', amount: 1 }, { label: '12 × 9', amount: 2 }] };
  render(<Sheet items={[mesh]} />);
  tap('12 × 9');
  expect(sent()).toEqual({ materialsUsed: [{ productId: 'mesh', amount: 2 }] });
  tap('12 × 9');
  expect(sent()).toEqual({});
});

it('takes the same number of screws and washers in one tap', () => {
  render(<Sheet />);
  tap('10 more: Screws and washers');
  expect(sent()).toEqual({ materialsUsed: [{ productId: 'screws', amount: 10 }, { productId: 'washers', amount: 10 }] });
});

it('never goes below zero, and a locked sheet takes no taps', () => {
  const { rerender } = render(<Sheet />);
  expect(screen.getByRole('button', { name: '1 less: Steel wool pads' }).disabled).toBe(true);
  rerender(<Sheet locked />);
  expect(screen.getByRole('button', { name: '1 more: Steel wool pads' }).disabled).toBe(true);
  expect(screen.getByRole('slider').disabled).toBe(true);
});

it('keeps what a visit opened again was sent with', () => {
  render(<Sheet restored={{ materialsUsed: [{ productId: 'dap', amount: 0.75 }] }} />);
  expect(screen.getByRole('slider').getAttribute('aria-valuetext')).toBe('¾');
  expect(sent()).toEqual({ materialsUsed: [{ productId: 'dap', amount: 0.75 }] });
});

it('counts one with the first tap on its tile, more with +1, and a tap on the tile takes it off', () => {
  function Row() {
    const materials = useVisitMaterials({ items: [{ label: 'Glue boards', productIds: ['boards'], step: 1 }] });
    sent = materials.field;
    return <ProductSlides rows={materials.tiles.rows}>{materials.tiles.lines(false)}</ProductSlides>;
  }
  render(<Row />);
  tap('Glue boards — not used');
  expect(sent()).toEqual({ materialsUsed: [{ productId: 'boards', amount: 1 }] });
  tap('1 more: Glue boards');
  tap('1 more: Glue boards');
  expect(sent()).toEqual({ materialsUsed: [{ productId: 'boards', amount: 3 }] });
  tap('Glue boards — 3');
  expect(sent()).toEqual({});
  expect(screen.queryByRole('button', { name: '1 more: Glue boards' })).toBeNull();
});

it('shows nothing on a visit with none', () => {
  const { container } = render(<Sheet items={[]} restored={{ materialsUsed: [{ productId: 'wool', amount: 2 }] }} />);
  expect(container.textContent).toBe('');
  expect(sent()).toEqual({});
});
