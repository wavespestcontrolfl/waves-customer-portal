// @vitest-environment jsdom
// The product lines on every completion sheet: one open at a time, off and back on, and where the focus goes.
import React, { useState } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import LawnProductLine from './LawnProductLine';
import ProductList, { ProductSlides, useOpenProduct } from './ProductList';
import { dropProduct, isOnVisit, openLine } from './productLinesTestKit';

afterEach(cleanup);

const A = { productId: 'a', name: 'Alpha SC', active: true };
const B = { productId: 'b', name: 'Beta WG', active: true };
const NEW = { productId: 'n', name: 'New Gel', active: true, added: true };

function Sheet({ start = [A, B], suggested = false, notice = null, more = null }) {
  const [rows, setRows] = useState(start);
  const [openId, setOpenId] = useOpenProduct(rows);
  return (
    <>
      <button type="button" onClick={() => setRows((now) => [...now, NEW])}>Add one</button>
      <ProductList
        rows={rows} openId={openId} onOpen={setOpenId} suggested={suggested} notice={notice} more={more}
        detail={(row) => (row.active ? '4 fl oz' : 'Tap if applied')} editor={(row) => <span>{`${row.name} fields`}</span>}
        onActive={(row, active) => setRows((now) => now.map((r) => (r.productId === row.productId ? { ...r, active } : r)))}
      />
    </>
  );
}

describe('ProductList', () => {
  test('starts shut; a tap opens one line at a time and a second tap shuts it', () => {
    render(<Sheet />);
    expect(screen.queryByText(/fields$/)).toBeNull();
    openLine('Alpha SC');
    openLine('Beta WG');
    expect(screen.queryByText('Alpha SC fields')).toBeNull();
    expect(screen.getByText('Beta WG fields')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /^Beta WG/ }));
    expect(screen.queryByText(/fields$/)).toBeNull();
  });

  test('Didn’t use takes it off and hands the focus to its line; a tap puts it back, open', () => {
    render(<Sheet />);
    const line = openLine('Alpha SC');
    screen.getByRole('button', { name: 'Didn’t use' }).focus();
    dropProduct('Alpha SC');
    expect(isOnVisit('Alpha SC')).toBe(false);
    expect(document.activeElement).toBe(within(line).getByRole('button', { name: 'Alpha SC — not used' }));
    fireEvent.click(document.activeElement);
    expect(isOnVisit('Alpha SC')).toBe(true);
    expect(screen.getByText('Alpha SC fields')).toBeTruthy();
  });

  test('a product just added opens itself, with no Didn’t use beside its own Remove', () => {
    render(<Sheet />);
    fireEvent.click(screen.getByRole('button', { name: 'Add one' }));
    expect(screen.getByText('New Gel fields')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Didn’t use' })).toBeNull();
  });

  test('a suggestion waits off the visit until it is tapped', () => {
    render(<Sheet suggested start={[{ ...A, active: false }]} />);
    expect(isOnVisit('Alpha SC')).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Alpha SC — Tap if applied' }));
    expect(isOnVisit('Alpha SC')).toBe(true);
  });

  test('a notice stays in sight with the line shut, and goes when the product comes off', () => {
    render(<Sheet start={[A]} notice={() => <p>Over the yearly limit</p>} />);
    expect(screen.getByText('Over the yearly limit')).toBeTruthy();
    dropProduct('Alpha SC');
    expect(screen.queryByText('Over the yearly limit')).toBeNull();
  });

  test('Different mix opens the exact amount, and is shut again with the line', () => {
    render(<Sheet start={[A]} more={vi.fn(() => <span>exact amount</span>)} />);
    openLine('Alpha SC');
    expect(screen.queryByText('exact amount')).toBeNull();
    openLine('Alpha SC', { mix: true });
    expect(screen.getByText('exact amount')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /^Alpha SC/ }));
    openLine('Alpha SC');
    expect(screen.queryByText('exact amount')).toBeNull();
  });
});

// The sheets whose lines stand open (pest, lawn, mosquito, termite, Bora-Care) slide on a phone (owner 2026-12-27).
describe('ProductSlides', () => {
  const FULL = { ...A, totalAmount: '4', amountUnit: 'fl_oz' };
  const PLAN = { ...B, totalAmount: '2', amountUnit: 'fl_oz', plannedGallons: 2 };

  function Slides({ start }) {
    const [rows, setRows] = useState(start);
    return (
      <>
        <button type="button" onClick={() => setRows((now) => [...now, NEW])}>Add one</button>
        <ProductSlides rows={rows}>
          {rows.map((row) => (
            <LawnProductLine
              key={row.productId} row={row} state={row.active ? 'on' : 'off'} detail="4 fl oz" notes={[`${row.productId} limit`]}
              onTap={() => setRows((now) => now.map((r) => (r === row ? { ...r, active: !r.active } : r)))}
            >
              <span>{`${row.name} fields`}</span>
            </LawnProductLine>
          ))}
        </ProductSlides>
      </>
    );
  }
  const card = (name) => screen.getByRole('button', { name: new RegExp(`^${name}`) });
  const phone = (width) => { window.innerWidth = width; };
  afterEach(() => phone(1024));

  test('on a phone the first tap opens a product, the next takes it off, and one more puts it back, open', () => {
    phone(390);
    render(<Slides start={[FULL, { ...FULL, productId: 'b', name: 'Beta WG' }]} />);
    expect(screen.queryByText(/fields$/)).toBeNull();
    fireEvent.click(card('Alpha SC'));
    expect(isOnVisit('Alpha SC')).toBe(true);
    expect(screen.getByText('Alpha SC fields')).toBeTruthy();
    fireEvent.click(card('Beta WG'));
    expect(screen.queryByText('Alpha SC fields')).toBeNull();
    fireEvent.click(card('Beta WG'));
    expect(isOnVisit('Beta WG')).toBe(false);
    fireEvent.click(card('Beta WG'));
    expect(isOnVisit('Beta WG')).toBe(true);
    expect(screen.getByText('Beta WG fields')).toBeTruthy();
  });

  test('gallons only planned open themselves, so the tap that records them is in sight', () => {
    phone(390);
    render(<Slides start={[FULL, PLAN]} />);
    expect(screen.getByText('Beta WG fields')).toBeTruthy();
    fireEvent.click(card('Alpha SC'));
    expect(card('Beta WG').className).toContain('tech-visit-product--planned');
    expect(card('Alpha SC').className).not.toContain('tech-visit-product--planned');
  });

  test('a product just added opens itself, and a limit stays in sight on a shut one', () => {
    phone(390);
    render(<Slides start={[FULL]} />);
    fireEvent.click(screen.getByRole('button', { name: 'Add one' }));
    expect(screen.getByText('New Gel fields')).toBeTruthy();
    expect(screen.queryByText('Alpha SC fields')).toBeNull();
    expect(screen.getByText('a limit', { exact: false }).textContent).toBe('Alpha SC: a limit');
  });

  test('an offered product opens itself once it is added, though the row already listed it', () => {
    phone(390);
    const offered = { ...NEW, active: false };
    const view = (rows) => (
      <ProductSlides rows={rows}>
        {rows.map((row) => <LawnProductLine key={row.productId} row={row} state={row.active ? 'on' : 'waiting'} detail=""><span>{`${row.name} fields`}</span></LawnProductLine>)}
      </ProductSlides>
    );
    const { rerender } = render(view([FULL, offered]));
    expect(screen.queryByText(/fields$/)).toBeNull();
    rerender(view([FULL, NEW]));
    expect(screen.getByText('New Gel fields')).toBeTruthy();
  });

  test('on a computer every line stands open and a tap takes it off', () => {
    render(<Slides start={[FULL, PLAN]} />);
    expect(screen.getAllByText(/fields$/)).toHaveLength(2);
    fireEvent.click(card('Alpha SC'));
    expect(isOnVisit('Alpha SC')).toBe(false);
  });
});
