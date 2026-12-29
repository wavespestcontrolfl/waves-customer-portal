// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { offeredServices } from '../../lib/estimateServiceCatalog';
import { NumberAnswer, ServiceList, SwipeRow } from './QuickEstimateParts';
import useQuickEstimate from './useQuickEstimate';

afterEach(cleanup);

// jsdom has no PointerEvent, so the position is put on a mouse event.
const pointer = (node, type, clientX) => fireEvent(node, new MouseEvent(type, { bubbles: true, cancelable: true, clientX, buttons: 1 }));
const swipe = (node, by) => { pointer(node, 'pointerdown', 200); pointer(node, 'pointermove', 200 + by); pointer(node, 'pointerup', 200 + by); fireEvent.click(node); };

describe('SwipeRow', () => {
  const setup = () => {
    const calls = { remove: vi.fn(), open: vi.fn() };
    render(<SwipeRow name="Pest control" onRemove={calls.remove}><button type="button" onClick={calls.open}>Row</button></SwipeRow>);
    return { calls, row: screen.getByText('Row') };
  };

  it('shows Remove on a swipe left, and removes only when Remove is tapped', () => {
    const { calls, row } = setup();
    swipe(row, -90);
    expect(calls.open).not.toHaveBeenCalled();
    expect(calls.remove).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Remove Pest control' }));
    expect(calls.remove).toHaveBeenCalledTimes(1);
  });

  it('closes again on a tap, and a short or right swipe does nothing', () => {
    const { calls, row } = setup();
    swipe(row, -90);
    pointer(row, 'pointerdown', 200); pointer(row, 'pointerup', 200); fireEvent.click(row);
    expect(screen.queryByRole('button', { name: 'Remove Pest control' })).toBeNull();
    swipe(row, -30);
    swipe(row, 90);
    expect(screen.queryByRole('button', { name: 'Remove Pest control' })).toBeNull();
    expect(calls.open).not.toHaveBeenCalled();
    pointer(row, 'pointerdown', 200); pointer(row, 'pointerup', 200); fireEvent.click(row);
    expect(calls.open).toHaveBeenCalledTimes(1);
  });
});

it('lists services A to Z in their group, finds services and discounts by name, and says when nothing matches', () => {
  const pick = { service: vi.fn(), discount: vi.fn() };
  const list = (text) => <ServiceList text={text} services={offeredServices({}, {})} onList={new Set(['svcFlea'])} discounts={[{ discount_key: 'senior', name: 'Senior Discount', discount_type: 'percentage', amount: '5.00' }]} onService={pick.service} onDiscount={pick.discount} />;
  const { rerender } = render(list(''));
  expect(screen.getAllByRole('tab').map((tab) => tab.textContent)).toEqual(['Lawn', 'Mosquito', 'Pest', 'Rodent', 'Termite', 'Tree and shrub']);
  expect(screen.getAllByRole('checkbox').map((box) => box.closest('label').textContent)).toEqual(['Bed bugs', 'Bees and wasps', 'Cockroaches', 'Fleas', 'One-time pest control', 'Powderpost beetles', 'Recurring pest control']);
  expect(screen.getByRole('checkbox', { name: 'Fleas' })).toBeChecked();
  fireEvent.click(screen.getByRole('tab', { name: 'Rodent' }));
  expect(screen.getByRole('checkbox', { name: 'Exclusion' })).not.toBeChecked();
  rerender(list('pest'));
  fireEvent.click(screen.getByRole('checkbox', { name: 'Recurring pest control' }));
  expect(pick.service).toHaveBeenCalledWith('svcPest');
  rerender(list('senior'));
  fireEvent.click(screen.getByRole('button', { name: /Senior Discount\s*5% off/ }));
  expect(pick.discount).toHaveBeenCalledWith('senior');
  rerender(list('zzzz'));
  expect(screen.getByText('No service with that name')).toBeInTheDocument();
});

it('saves a whole number, commas allowed, and nothing else', () => {
  const save = vi.fn();
  render(<NumberAnswer label="Square feet" onSave={save} />);
  const type = (value) => fireEvent.change(screen.getByLabelText('Square feet'), { target: { value } });
  for (const bad of ['', '0', '-5', '7.5', 'abc']) { type(bad); expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled(); }
  type('2,150');
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  expect(save).toHaveBeenCalledWith('2150');
});

it('holds the price while words are not understood, then lets go', () => {
  const tool = {
    form: { address: '', svcPest: true, pestFreq: '4', homeSqFt: '2000', lotSqFt: '9000', manualDiscountType: 'NONE', manualDiscountPreset: '' },
    lookupStatus: { type: 'ok' }, hasProfile: true, discounts: [], discountsReady: true, flags: {}, estimate: {},
    set: vi.fn(), toggle: vi.fn(), applyDiscount: vi.fn(), generate: vi.fn(async () => ({})), lookup: vi.fn(),
  };
  const { result } = renderHook(() => useQuickEstimate(tool));
  expect(result.current.held).toBe(false);
  act(() => { result.current.hear('purple elephants'); });
  expect(result.current.held).toBe(true);
  act(() => { result.current.issues.forEach(result.current.settle); });
  expect(result.current.held).toBe(false);
  expect(tool.toggle).not.toHaveBeenCalled();
});
