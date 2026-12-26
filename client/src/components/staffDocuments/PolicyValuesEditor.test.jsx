// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import PolicyValuesEditor from './PolicyValuesEditor';
import { request } from './common';

vi.mock('./common', async () => ({ ...await vi.importActual('./common'), request: vi.fn() }));

const values = (some) => ({ pay_frequency: 'biweekly', pay_schedule: 'Every other Friday.', pto_accrual: [{ after_years: 1, hours_per_year: 40 }, { after_years: 3, hours_per_year: 80 }],
  paid_holidays: ['New Year', 'Christmas'], unpaid_holidays: ['Easter'], equipment_deduction_terms: 'Sample terms.', ...some });
const REVISIONS = [
  { id: 'r2', revision: 2, effective_at: '2026-11-01T14:00:00Z', content_hash: 'b'.repeat(64), values: values() },
  { id: 'r1', revision: 1, effective_at: '2026-06-01T13:00:00Z', content_hash: 'a'.repeat(64), values: values({ pay_frequency: 'weekly' }) },
];
let onSaved, onClose, answers;
const APPROVE = 'I approve these terms and their application to all bound documents.';
const openEditor = () => render(<PolicyValuesEditor onSaved={onSaved} onClose={onClose} />);
const fill = (label, value) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const sent = () => request.mock.calls.filter(([, body]) => body).map(([path, body]) => ({ path, body }));

beforeEach(() => {
  vi.resetAllMocks();
  onSaved = vi.fn(); onClose = vi.fn();
  answers = { revisions: REVISIONS };
  request.mockImplementation(async (path, body) => (body ? { policy: { revision: 3 }, revised_version_ids: ['a', 'b'] } : answers));
});
afterEach(cleanup);

test('the office issues the terms of the last revision with its changes', async () => {
  openEditor();
  expect(await screen.findByLabelText('Pay frequency')).toHaveValue('biweekly');
  fill('Pay dates and processing rules', 'Every second Friday.');
  fill('Hours per year, row 2', '96');
  fill('Paid holidays, one per line', 'New Year\n\n Christmas \n');
  fill('Unpaid holidays, one per line', '');
  fill('Effective date and time (Eastern)', '2099-01-02T09:00');
  const issue = screen.getByRole('button', { name: 'Issue' });
  expect(issue).toBeDisabled();
  expect(screen.getByText(/^Issuing creates a new published version of every document bound to these values/)).toBeInTheDocument();
  fireEvent.click(screen.getByLabelText(APPROVE));
  fireEvent.click(issue);
  await waitFor(() => expect(onSaved).toHaveBeenCalledWith('Policy revision 3 issued; 2 document versions created.'));
  expect(sent()).toEqual([{ path: '/policy-values', body: { base_revision_id: 'r2', effective_at: '2099-01-02T09:00',
    values: values({ pay_schedule: 'Every second Friday.', pto_accrual: [{ after_years: 1, hours_per_year: 40 }, { after_years: 3, hours_per_year: 96 }], unpaid_holidays: [] }) } }]);
});

test('an approval is for the terms on the screen: a change takes it back', async () => {
  openEditor();
  const approve = await screen.findByLabelText(APPROVE);
  const steps = [
    () => fill('Pay frequency', 'monthly'), () => fill('After years of service, row 1', '2'), () => fill('Paid holidays, one per line', 'New Year'),
    () => fill('Approved equipment deduction terms', 'Other terms.'), () => fill('Effective date and time (Eastern)', '2099-01-02T09:00'),
  ];
  for (const step of steps) {
    fireEvent.click(approve);
    expect(approve).toBeChecked();
    step();
    expect(approve).not.toBeChecked();
    expect(screen.getByRole('button', { name: 'Issue' })).toBeDisabled();
  }
});

test('the first revision starts with one empty PTO row, and nothing goes out while a box is empty', async () => {
  answers = { revisions: [] };
  openEditor();
  expect(await screen.findByLabelText('Pay frequency')).toHaveDisplayValue('Choose');
  expect(screen.queryByRole('region', { name: 'History' })).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Remove row 1' })).not.toBeInTheDocument();
  fill('Pay frequency', 'weekly');
  fill('Pay dates and processing rules', 'Fridays.');
  fill('Approved equipment deduction terms', 'None.');
  fill('After years of service, row 1', '1');
  fireEvent.click(screen.getByLabelText(APPROVE));
  fireEvent.click(screen.getByRole('button', { name: 'Issue' }));
  expect(sent()).toEqual([]);
  fill('Hours per year, row 1', '40');
  fireEvent.click(screen.getByLabelText(APPROVE));
  fireEvent.click(screen.getByRole('button', { name: 'Issue' }));
  await waitFor(() => expect(onSaved).toHaveBeenCalled());
  expect(sent()[0].body).toMatchObject({ base_revision_id: null, values: { pay_frequency: 'weekly', pto_accrual: [{ after_years: 1, hours_per_year: 40 }], paid_holidays: [], unpaid_holidays: [] } });
});

test('a PTO row is added and taken off, down to the last one', async () => {
  openEditor();
  fireEvent.click(await screen.findByRole('button', { name: 'Add PTO row' }));
  fill('After years of service, row 3', '5');
  fireEvent.click(screen.getByRole('button', { name: 'Remove row 1' }));
  expect(screen.getByLabelText('After years of service, row 1')).toHaveValue(3);
  expect(screen.getByLabelText('After years of service, row 2')).toHaveValue(5);
  fireEvent.click(screen.getByRole('button', { name: 'Remove row 2' }));
  expect(screen.queryByRole('button', { name: /^Remove row/ })).not.toBeInTheDocument();
});

test('an earlier revision opens with its own terms', async () => {
  openEditor();
  const history = within(await screen.findByRole('region', { name: 'History' }));
  expect(history.getAllByRole('listitem').map((row) => row.textContent)).toEqual(['Revision 2Nov 1, 2026, 9:00 AM', 'Revision 1Jun 1, 2026, 9:00 AM']);
  fireEvent.click(history.getByRole('button', { name: /^Revision 1/ }));
  const box = screen.getByRole('dialog', { name: 'Revision 1' });
  for (const text of ['weekly', 'Every other Friday.', '1 year of service: 40 hours per year', '3 years of service: 80 hours per year', 'Christmas', 'Easter', 'Sample terms.', `SHA-256: ${'a'.repeat(64)}`]) expect(box).toHaveTextContent(text);
  fireEvent.click(within(box).getByRole('button', { name: 'Close' }));
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Revision 1' })).not.toBeInTheDocument());
});

test('a refusal is said beside Issue, and leaving asks about what was typed', async () => {
  request.mockImplementation(async (path, body) => { if (body) throw new Error('Issue the pending draft of Employee handbook before changing shared policy values.'); return answers; });
  openEditor();
  fireEvent.click(await screen.findByLabelText(APPROVE));
  fireEvent.click(screen.getByRole('button', { name: 'Issue' }));
  expect(await within(screen.getByRole('region', { name: 'Issue' })).findByRole('alert')).toHaveTextContent('Issue the pending draft of Employee handbook');
  fireEvent.click(screen.getByRole('button', { name: 'Documents' }));
  expect(onClose).toHaveBeenCalledTimes(1);
  fill('Pay frequency', 'monthly');
  fireEvent.click(screen.getByRole('button', { name: 'Documents' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Leave' }));
  await waitFor(() => expect(onClose).toHaveBeenCalledTimes(2));
});

test('terms that did not load say so, with Retry', async () => {
  request.mockRejectedValueOnce(new Error('Check your connection and try again.'));
  openEditor();
  expect(await screen.findByRole('alert')).toHaveTextContent('Check your connection and try again.');
  expect(screen.queryByRole('button', { name: 'Issue' })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(await screen.findByLabelText('Pay frequency')).toHaveValue('biweekly');
});
