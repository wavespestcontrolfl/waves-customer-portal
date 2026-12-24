import '@testing-library/jest-dom/vitest';
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import FastCompleteProductPicker from './FastCompleteProductPicker';
import ProductsHead from './ProductsHead';

afterEach(cleanup);

const search = (
  <FastCompleteProductPicker variant="inline" products={[{ id: 'taurus', name: 'Taurus SC', category: 'Insecticide' }]} commonProducts={[]} onSheetIds={new Set()} onPick={() => {}} />
);

describe('ProductsHead', () => {
  it('says "Products used" in the search bar, with the section buttons and note inside it', () => {
    const onHide = vi.fn();
    render(<ProductsHead search={search} note="Termite protocol"><button type="button" onClick={onHide}>Hide</button></ProductsHead>);
    const box = screen.getByRole('searchbox', { name: 'Search products' });
    const bar = box.closest('.tech-product-bar');
    expect(box).toHaveAttribute('placeholder', 'Products used');
    expect(bar).toContainElement(screen.getByText('Termite protocol'));
    expect(bar).toContainElement(screen.getByRole('button', { name: 'Hide' }));
    expect(screen.getByRole('heading', { name: 'Products used' })).toHaveClass('sr-only');
    fireEvent.focus(box);
    expect(box).toHaveAttribute('placeholder', 'Search');
    fireEvent.change(box, { target: { value: 'taurus' } });
    expect(screen.getByRole('button', { name: /Taurus SC/ })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Hide' }));
    expect(onHide).toHaveBeenCalledTimes(1);
  });

  it('keeps the visible title and buttons when there is no search bar', () => {
    render(<ProductsHead search={null}><button type="button">Done</button></ProductsHead>);
    expect(screen.getByRole('heading', { name: 'Products used' })).not.toHaveClass('sr-only');
    expect(screen.getByRole('button', { name: 'Done' })).toBeInTheDocument();
  });
});
