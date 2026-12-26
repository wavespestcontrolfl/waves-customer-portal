// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import DocumentRecord from './DocumentRecord';
import { request } from './common';

vi.mock('./common', async () => ({ ...await vi.importActual('./common'), request: vi.fn() }));
beforeEach(() => vi.resetAllMocks());
afterEach(cleanup);

const fields = [
  { id: 'vehicle', label: 'Assigned vehicle', type: 'text', required: false },
  { id: 'home-address', label: 'Home address', type: 'text', required: false },
  { id: 'start-date', label: 'Start date', type: 'date', required: false },
  { id: 'agree', label: 'I agree', type: 'checkbox', required: true },
  { id: 'signed-name', label: 'Typed name', type: 'text', required: true },
];
const people = [{ id: 'me', name: 'Sample Admin', role: 'admin' }, { id: 'hire', name: 'Sample Hire', role: 'technician' }];
const detail = (extra = {}) => ({ document: { id: 'doc-1', staff_access: 'staff' }, version: { id: 'ver-1', content_hash: 'h' }, records: [],
  rendered: { kind: 'form', sections: [], metadata: { fields } }, ...extra });
const view = (props = {}) => render(<DocumentRecord detail={detail(props.detail)} people={people} selfId="me" manage canWrite onSaved={() => {}} />);
const prefillCalls = () => request.mock.calls.filter(([path]) => String(path).includes('/prefill'));
const FILLED = { answers: { vehicle: 'Truck 7', 'home-address': '1 Test Lane, Sampleton, FL', 'start-date': '2026-11-02' }, fields: ['vehicle', 'home-address', 'start-date'] };

test('a new record gets the prefilled values and the note', async () => {
  request.mockResolvedValue(FILLED);
  view({ detail: { prefill: true } });
  expect(await screen.findByDisplayValue('Truck 7')).toBeInTheDocument();
  expect(screen.getByDisplayValue('1 Test Lane, Sampleton, FL')).toBeInTheDocument();
  expect(screen.getByDisplayValue('2026-11-02')).toBeInTheDocument();
  expect(screen.getByText('Filled from the staff record: Assigned vehicle, Home address, Start date. Check each before you save.')).toBeInTheDocument();
  expect(request).toHaveBeenCalledWith('/versions/ver-1/prefill?owner_id=me', undefined, expect.anything());
  expect(screen.getByLabelText('Typed name *')).toHaveValue('');
});

test('a value the user typed is not overwritten, and the note leaves it out', async () => {
  let resolve;
  request.mockReturnValue(new Promise(r => { resolve = r; }));
  view({ detail: { prefill: true } });
  fireEvent.change(screen.getByLabelText('Assigned vehicle'), { target: { value: 'My own truck' } });
  resolve(FILLED);
  expect(await screen.findByDisplayValue('1 Test Lane, Sampleton, FL')).toBeInTheDocument();
  expect(screen.getByLabelText('Assigned vehicle')).toHaveValue('My own truck');
  expect(screen.getByText('Filled from the staff record: Home address, Start date. Check each before you save.')).toBeInTheDocument();
});

test('changing the owner replaces only values that still hold the earlier prefill', async () => {
  request.mockResolvedValueOnce(FILLED).mockResolvedValueOnce({ answers: { vehicle: 'Truck 9', 'home-address': '2 Test Lane, Sampleton, FL' }, fields: ['vehicle', 'home-address'] });
  view({ detail: { prefill: true } });
  await screen.findByDisplayValue('Truck 7');
  fireEvent.change(screen.getByLabelText('Home address'), { target: { value: 'Typed address' } });
  fireEvent.change(screen.getByLabelText('Record owner'), { target: { value: 'hire' } });
  expect(await screen.findByDisplayValue('Truck 9')).toBeInTheDocument();
  expect(request).toHaveBeenLastCalledWith('/versions/ver-1/prefill?owner_id=hire', undefined, expect.anything());
  expect(screen.getByLabelText('Home address')).toHaveValue('Typed address');
  await waitFor(() => expect(screen.getByLabelText('Start date')).toHaveValue(''));
});

test('gate off makes no prefill request and shows no note', async () => {
  view();
  await Promise.resolve();
  expect(prefillCalls()).toHaveLength(0);
  expect(screen.queryByText(/Filled from the staff record/)).not.toBeInTheDocument();
});

test('an existing record is never prefilled', async () => {
  const record = { id: 'rec-1', owner_id: 'me', answers: { vehicle: 'Saved truck' }, completed_steps: [], due_at: '2026-11-01T12:00:00Z', updated_at: '2026-10-30T12:00:00Z', created_at: '2026-10-30T12:00:00Z' };
  request.mockResolvedValue(FILLED);
  view({ detail: { prefill: true, records: [record] } });
  await waitFor(() => expect(prefillCalls()).toHaveLength(1));
  fireEvent.change(screen.getByLabelText('Saved records'), { target: { value: 'rec-1' } });
  await waitFor(() => expect(screen.getByDisplayValue('Saved truck')).toBeInTheDocument());
  expect(screen.queryByText(/Filled from the staff record/)).not.toBeInTheDocument();
  expect(prefillCalls()).toHaveLength(1);
});

test('a failed prefill leaves the form empty and shows no error', async () => {
  request.mockRejectedValue(new Error('boom'));
  view({ detail: { prefill: true } });
  await waitFor(() => expect(prefillCalls()).toHaveLength(1));
  expect(screen.getByLabelText('Assigned vehicle')).toHaveValue('');
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
});

test('an owner change clears the earlier prefill at once, before the new request answers', async () => {
  let resolveSecond;
  request.mockResolvedValueOnce(FILLED).mockReturnValueOnce(new Promise(r => { resolveSecond = r; }));
  view({ detail: { prefill: true } });
  await screen.findByDisplayValue('Truck 7');
  fireEvent.change(screen.getByLabelText('Record owner'), { target: { value: 'hire' } });
  await waitFor(() => expect(screen.getByLabelText('Assigned vehicle')).toHaveValue(''));
  expect(screen.getByLabelText('Home address')).toHaveValue('');
  expect(screen.getByLabelText('Start date')).toHaveValue('');
  expect(screen.queryByText(/Filled from the staff record/)).not.toBeInTheDocument();
  resolveSecond({ answers: { vehicle: 'Truck 9' }, fields: ['vehicle'] });
  expect(await screen.findByDisplayValue('Truck 9')).toBeInTheDocument();
});

test('a failed request for the new owner leaves none of the earlier owner\'s details', async () => {
  request.mockResolvedValueOnce(FILLED).mockRejectedValueOnce(new Error('offline'));
  view({ detail: { prefill: true } });
  await screen.findByDisplayValue('Truck 7');
  fireEvent.change(screen.getByLabelText('Record owner'), { target: { value: 'hire' } });
  await waitFor(() => expect(screen.getByLabelText('Home address')).toHaveValue(''));
  expect(screen.getByLabelText('Assigned vehicle')).toHaveValue('');
  expect(screen.queryByText(/Filled from the staff record/)).not.toBeInTheDocument();
});

test('opening a saved record keeps its answers, even ones equal to the prefill', async () => {
  const saved = { id: 'rec-1', owner_id: 'me', answers: { vehicle: 'Truck 7', 'home-address': 'Saved address' }, completed_steps: [],
    created_at: '2026-10-25T12:00:00Z', updated_at: '2026-10-25T12:00:00Z', due_at: '2026-10-26T12:00:00Z', completed_at: null };
  request.mockResolvedValue(FILLED);
  view({ detail: { prefill: true, records: [saved] } });
  await screen.findByDisplayValue('Truck 7');
  fireEvent.change(screen.getByLabelText('Saved records'), { target: { value: 'rec-1' } });
  await waitFor(() => expect(screen.getByLabelText('Home address')).toHaveValue('Saved address'));
  expect(screen.getByLabelText('Assigned vehicle')).toHaveValue('Truck 7');
  expect(screen.queryByText(/Filled from the staff record/)).not.toBeInTheDocument();
});

test('a technician signs an agreement: no owner or due date to pick, the box ticked and a full name typed', async () => {
  request.mockResolvedValue({
    record: {
      id: 'rec-signed', owner_id: 'hire', answers: { vehicle: 'Truck 7', agree: true, 'signed-name': 'Sample Hire' },
      completed_steps: [], created_at: '2026-11-01T12:00:00Z', updated_at: '2026-11-01T12:00:00Z',
      due_at: '2026-11-02T12:00:00Z', completed_at: '2026-11-01T12:05:00Z',
    },
  });
  const onSaved = vi.fn();
  const sigDetail = detail();
  sigDetail.rendered.metadata.fields = sigDetail.rendered.metadata.fields.map(f => ({ ...f, required: true }));
  render(<DocumentRecord detail={sigDetail} people={people} selfId="hire" manage={false} canWrite onSaved={onSaved} />);
  expect(screen.getByRole('heading', { name: 'Sign' })).toBeInTheDocument();
  expect(screen.getByText('Your typed name is your electronic signature under Florida Statutes 668.50.')).toBeInTheDocument();
  expect(screen.queryByLabelText('Record owner')).not.toBeInTheDocument();
  expect(screen.queryByLabelText('Next action due (Eastern)')).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();
  const submit = screen.getByRole('button', { name: 'Sign' });
  expect(submit).toBeDisabled();
  fireEvent.change(screen.getByLabelText('Typed name *'), { target: { value: 'Sample' } });
  fireEvent.click(screen.getByLabelText('I agree *'));
  expect(submit).toBeDisabled();
  fireEvent.change(screen.getByLabelText('Typed name *'), { target: { value: 'Sample Hire' } });
  // Required vehicle/address/start-date fields are still blank, so submit stays disabled.
  expect(submit).toBeDisabled();
  fireEvent.change(screen.getByLabelText('Assigned vehicle *'), { target: { value: 'Truck 7' } });
  fireEvent.change(screen.getByLabelText('Home address *'), { target: { value: '123 Main St' } });
  fireEvent.change(screen.getByLabelText('Start date *'), { target: { value: '2026-11-01' } });
  expect(submit).toBeEnabled();
  fireEvent.click(submit);
  await waitFor(() => expect(onSaved).toHaveBeenCalledWith('Agreement signed and saved.'));
  expect(screen.getByRole('region', { name: 'Signed' })).toHaveTextContent('Sample HireNov 1, 2026, 7:05 AMPDF');
});

test('an optional signed-name field does not activate agreement mode or label a blank record Signed', () => {
  const base = detail();
  base.rendered.metadata.fields = [
    { id: 'vehicle', label: 'Assigned vehicle', type: 'text', required: false },
    { id: 'signed-name', label: 'Typed name', type: 'text', required: false },
  ];
  base.records = [{
    id: 'rec-blank', owner_id: 'hire', answers: { vehicle: 'Truck 7', 'signed-name': '' },
    completed_steps: [], created_at: '2026-11-01T12:00:00Z', updated_at: '2026-11-01T12:00:00Z',
    due_at: '2026-11-02T12:00:00Z', completed_at: '2026-11-01T12:05:00Z',
  }];
  render(<DocumentRecord detail={base} people={people} selfId="hire" manage={false} canWrite onSaved={() => {}} />);
  expect(screen.getByRole('heading', { name: 'Record' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Complete' })).toBeInTheDocument();
  expect(screen.getByRole('option', { name: /Completed/ })).toBeInTheDocument();
  expect(screen.queryByRole('option', { name: /Signed/ })).not.toBeInTheDocument();
});

test('an old agreement completed with a single character for a name is shown as completed, not as signed', () => {
  const legacy = {
    id: 'rec-legacy', owner_id: 'hire', answers: { vehicle: 'Truck 7', agree: true, 'signed-name': 'x' },
    completed_steps: [], created_at: '2026-04-01T12:00:00Z', updated_at: '2026-04-01T12:00:00Z',
    due_at: '2026-04-02T12:00:00Z', completed_at: '2026-04-01T12:05:00Z',
  };
  render(<DocumentRecord detail={detail({ records: [legacy] })} people={people} selfId="hire" manage={false} canWrite onSaved={() => {}} />);
  fireEvent.change(screen.getByLabelText('Saved records'), { target: { value: 'rec-legacy' } });
  expect(screen.getByRole('heading', { name: 'Completed' })).toBeInTheDocument();
  expect(screen.queryByRole('heading', { name: 'Signed' })).not.toBeInTheDocument();
});

test('opening an admin-assigned draft clears prefilled signature and consent fields before the employee can sign', () => {
  const assignedDraft = {
    id: 'rec-assigned', owner_id: 'hire', created_by: 'me',
    answers: { vehicle: 'Truck 7', agree: true, 'signed-name': 'Sample Hire' },
    completed_steps: [], created_at: '2026-11-01T12:00:00Z', updated_at: '2026-11-01T12:00:00Z',
    due_at: '2026-11-02T12:00:00Z', completed_at: null,
  };
  render(<DocumentRecord detail={detail({ records: [assignedDraft] })} people={people} selfId="hire" manage={false} canWrite onSaved={() => {}} />);
  fireEvent.change(screen.getByLabelText('Saved records'), { target: { value: 'rec-assigned' } });
  expect(screen.getByLabelText('Assigned vehicle')).toHaveValue('Truck 7');
  expect(screen.getByLabelText('Typed name *')).toHaveValue('');
  expect(screen.getByLabelText('I agree *')).not.toBeChecked();
  expect(screen.getByRole('button', { name: 'Sign' })).toBeDisabled();
});

test('an admin viewing another employee\'s completed agreement sees the saved signature and consent', () => {
  const signed = {
    id: 'rec-done', owner_id: 'hire', created_by: 'hire',
    answers: { vehicle: 'Truck 7', agree: true, 'signed-name': 'Sample Hire' },
    completed_steps: [], created_at: '2026-11-01T12:00:00Z', updated_at: '2026-11-01T12:05:00Z',
    due_at: '2026-11-02T12:00:00Z', completed_at: '2026-11-01T12:05:00Z',
  };
  render(<DocumentRecord detail={detail({ records: [signed] })} people={people} selfId="me" manage canWrite onSaved={() => {}} />);
  fireEvent.change(screen.getByLabelText('Saved records'), { target: { value: 'rec-done' } });
  expect(screen.getByLabelText('Typed name *')).toHaveValue('Sample Hire');
  expect(screen.getByLabelText('I agree *')).toBeChecked();
  expect(screen.getByRole('region', { name: 'Signed' })).toHaveTextContent('Sample Hire');
});

test('the office reads whose record each one is, the one just saved too; a technician not their own name', async () => {
  const saved = { id: 'rec-new', owner_id: 'hire', answers: {}, completed_steps: [], created_at: '2026-12-02T15:00:00Z', updated_at: '2026-12-02T15:00:00Z', due_at: '2026-12-03T15:00:00Z', completed_at: null };
  request.mockResolvedValue({ record: saved });
  const choices = () => Array.from(screen.getByLabelText('Saved records').options, option => option.textContent);
  view();
  expect(screen.queryByLabelText('Saved records')).not.toBeInTheDocument();
  fireEvent.change(screen.getByLabelText('Record owner'), { target: { value: 'hire' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(choices()).toEqual(['New', 'Sample Hire, Open, Dec 2, 2026, 10:00 AM']));
  cleanup();
  render(<DocumentRecord detail={detail({ records: [{ ...saved, owner_name: 'Sample Hire' }] })} people={people} selfId="hire" manage={false} canWrite onSaved={() => {}} />);
  expect(choices()).toEqual(['New', 'Open, Dec 2, 2026, 10:00 AM']);
});
