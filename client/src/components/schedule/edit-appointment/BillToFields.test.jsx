// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { BillToFields } from './BillToFields';

afterEach(cleanup);
const payers = [{ id: 7, display_name: 'Sample Builders', requires_po: true }, { id: 8, display_name: 'Gulf Manager', company_name: 'Gulf LLC' }];
const show = (props = {}, form = {}) => render(
  <BillToFields payers={payers} form={{ payerId: '', selfPayOverride: false, poNumber: '', ...form }} onChoose={vi.fn()} onPo={vi.fn()} canAdd {...props} />,
);
const billed = () => screen.getByLabelText('Bill to').selectedOptions[0].textContent;
const PO_WARNING = /usually requires a PO/;

it('no payer anywhere: the customer pays, and there is no PO to ask for', () => {
  show();
  expect(billed()).toBe('Customer pays');
  expect(screen.queryByLabelText('PO')).toBeNull();
});

it('the account default is named as who is billed, with its PO warning until a PO is typed', () => {
  show({ accountPayerId: 7 });
  expect(billed()).toBe('Account default: Sample Builders');
  expect(screen.getByText(PO_WARNING)).toBeInTheDocument();
  cleanup();
  show({ accountPayerId: 7 }, { poNumber: 'PO-1' });
  expect(screen.queryByText(PO_WARNING)).toBeNull();
});

it('a visit pinned to the customer says so and asks for no PO', () => {
  show({ accountPayerId: 7 }, { selfPayOverride: true });
  expect(billed()).toBe('Customer pays, this visit only');
  expect(screen.queryByLabelText('PO')).toBeNull();
});

it('never says the customer pays when the payer list did not load', () => {
  show({ payers: [], accountPayerId: 7 });
  expect(billed()).toBe('Account default payer');
  cleanup();
  show({ payers: [], visitPayer: { id: 8, name: 'Gulf Manager' } }, { payerId: '8' });
  expect(billed()).toBe('Gulf Manager');
});

it('a new payer needs a name, and warns that no email means no invoices', () => {
  const onSave = vi.fn();
  const draft = { displayName: '', companyName: '', apEmail: '', apPhone: '' };
  const newPayer = { draft, setDraft: vi.fn(), saving: false, error: 'Not saved', onSave, onCancel: vi.fn() };
  show({ newPayer });
  expect(screen.getByRole('button', { name: '+ Payer' })).toBeDisabled();
  expect(screen.queryByText(/invoices can’t be delivered/)).toBeNull();
  expect(screen.getByRole('alert')).toHaveTextContent('Not saved');
  cleanup();
  show({ newPayer: { ...newPayer, draft: { ...draft, displayName: 'New Sample', apEmail: 'ap@example.com' } } });
  expect(screen.queryByText(/invoices can’t be delivered/)).toBeNull();
  cleanup();
  show({ newPayer: { ...newPayer, draft: { ...draft, displayName: 'New Sample' } } });
  expect(screen.getByText(/invoices can’t be delivered/)).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '+ Payer' }));
  expect(onSave).toHaveBeenCalledTimes(1);
});
