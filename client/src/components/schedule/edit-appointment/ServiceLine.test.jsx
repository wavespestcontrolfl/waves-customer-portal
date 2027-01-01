// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { UiSurface } from '../../ui';
import { ServiceLine } from './ServiceLine';
import { VisitTotals } from './VisitTotals';

afterEach(cleanup);

const groups = [
  { category: 'pest_control', items: [{ id: 'p1', name: 'Quarterly Pest', duration: 40, serviceKey: 'pest_q' }, { id: 'p2', name: 'Old Plan', serviceKey: 'old', retiredForSale: true }] },
  { category: 'tree_shrub', items: [{ id: 't1', name: 'Old Trees', serviceKey: 'trees_q', retiredForSale: true }] },
];
const closed = { groups, open: false, category: null, onOpen: vi.fn(), onClose: vi.fn(), onCategory: vi.fn() };
const line = (serviceType) => ({ serviceType, estimatedDuration: '30', price: '117' });
const show = (ui) => render(<UiSurface density="comfortable">{ui}</UiSurface>);

it('no two controls share a name when a visit has several services', () => {
  show(<>
    <ServiceLine label="Primary service" line={line('Quarterly Pest')} onField={vi.fn()} picker={closed} staff={{ technicianId: '', technicians: [] }} />
    {['Mosquito', 'Lawn'].map((name) => (
      <ServiceLine key={name} label="Additional service" line={line(name)} onField={vi.fn()} onRemove={vi.fn()} picker={closed}
        discount={{ options: [], onChange: vi.fn() }} />
    ))}
  </>);
  const names = ['button', 'spinbutton', 'combobox'].flatMap((role) => screen.getAllByRole(role))
    .map((el) => el.getAttribute('aria-label') || el.labels?.[0]?.textContent || el.textContent);
  expect(new Set(names).size).toBe(names.length);
});

it('shows $ beside the price without putting it in the value', () => {
  const onField = vi.fn();
  show(<ServiceLine label="Service" line={line('Quarterly Pest')} onField={onField} picker={closed} />);
  const price = screen.getByLabelText('Price');
  expect(price).toHaveValue(117);
  fireEvent.change(price, { target: { value: '120.5' } });
  expect(onField).toHaveBeenCalledWith('price', '120.5');
});

it('a retired service is offered only on the line already on it, and a pick carries its identity', () => {
  const onField = vi.fn();
  const onClose = vi.fn();
  const picker = { ...closed, open: true, category: 'pest_control', onClose };
  show(<ServiceLine label="Service" line={line('Old Plan')} storedKey="old" onField={onField} picker={picker} />);
  expect(screen.getByRole('button', { name: 'Old Plan' })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /Tree & Shrub/ })).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: /Pest Control/ })).toHaveAttribute('aria-expanded', 'true');
  fireEvent.click(screen.getByRole('button', { name: 'Quarterly Pest' }));
  expect(Object.fromEntries(onField.mock.calls)).toEqual({
    serviceType: 'Quarterly Pest', estimatedDuration: 40, serviceId: 'p1', excludedFromPercentDiscount: false, serviceKey: 'pest_q', serviceCategory: 'pest_control',
  });
  expect(onClose).toHaveBeenCalledOnce();
});

it('never shows a missing total as zero', () => {
  const total = (props) => {
    const view = show(<VisitTotals subtotal={0} discountRows={[]} notDiscounted={[]} total={null} {...props} />);
    const text = within(view.container).getByText('Total').nextElementSibling.textContent;
    view.unmount();
    return text;
  };
  expect(total({})).toBe('Confirming…');
  expect(total({ previewFailed: true })).toBe('—');
  expect(total({ confirmedUnpriced: true })).toBe('Not priced');
  expect(total({ total: 0 })).toBe('$0.00');
});
