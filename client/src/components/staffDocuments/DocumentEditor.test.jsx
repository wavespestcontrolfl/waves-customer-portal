// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import DocumentEditor from './DocumentEditor';
import { request } from './common';
import { adminFetch } from '../../utils/admin-fetch';

vi.mock('./common', async () => ({ ...await vi.importActual('./common'), request: vi.fn() }));
vi.mock('../../utils/admin-fetch', () => ({ adminFetch: vi.fn() }));

const BODY = '## Purpose {#purpose}\nWhy.\n\n## Paid time off {#pto}\nHow much.';
const source = (metadata = {}) => ({ title: 'Vehicle agreement', body: BODY, metadata: { owner_role: 'Office Manager', review_on: '2027-06-01', citations: [], fields: [], ...metadata } });
const blank = () => ({ key: '', kind: 'procedure', access: 'staff', source: { title: '', body: BODY, metadata: { owner_role: null, review_on: null, citations: [], fields: [] } } });
const version = (kind, metadata) => ({ id: 'doc', base_version_id: 'v2', kind, source: source(metadata) });
const FIELDS = [
  { id: 'vehicle', label: 'Vehicle', type: 'text', required: true },
  { id: 'start-date', label: 'Start date', type: 'date', required: false },
  { id: 'signed-name', label: 'Full name', type: 'text', required: true },
];
const CITATION = { anchor: 'pto', label: 'Florida Statutes 448.07', url: 'https://example.gov/448', verified_on: '2026-12-01', review_on: '2027-02-28' };

let onSaved, onClose;
const openEditor = (initial) => render(<DocumentEditor initial={initial} onSaved={onSaved} onClose={onClose} />);
const save = () => fireEvent.click(screen.getByRole('button', { name: 'Save' }));
const fill = (label, value) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const sent = () => request.mock.calls.at(-1)[1];
const rows = (title) => within(screen.getByRole('region', { name: title })).queryAllByRole('listitem').map((row) => row.textContent);
const sheet = (name) => within(screen.getByRole('dialog', { name }));

beforeEach(() => {
  vi.resetAllMocks();
  onSaved = vi.fn(); onClose = vi.fn();
  request.mockResolvedValue({ document: { id: 'doc' }, version: { id: 'v3' } });
  adminFetch.mockResolvedValue({ documents: [] });
});
afterEach(cleanup);

test('a new document is sent as it was written, under a key taken from its title', async () => {
  adminFetch.mockResolvedValue({ documents: [{ id: 'file', title: 'Old handbook' }] });
  openEditor(blank());
  expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
  fill('Title', '2027 Ladder use!');
  expect(screen.getByLabelText('Document key')).toHaveValue('ladder-use');
  fill('Type', 'policy');
  fill('Who can read it', 'admin');
  fill('Owner role', 'Operations Lead');
  fill('Next review', '2027-06-01');
  fireEvent.change(await screen.findByLabelText('Uploaded original'), { target: { value: 'file' } });
  save();
  await waitFor(() => expect(onSaved).toHaveBeenCalledWith('doc', 'v3'));
  expect(adminFetch).toHaveBeenCalledWith('/admin/timetracking/documents?technicianId=company');
  expect(request).toHaveBeenCalledWith('/drafts', { key: 'ladder-use', kind: 'policy', access: 'admin', legacy_company_document_id: 'file',
    source: { title: '2027 Ladder use!', body: BODY, metadata: { owner_role: 'Operations Lead', review_on: '2027-06-01', citations: [], fields: [] } } });
});

test('a key somebody typed no longer follows the title', () => {
  openEditor(blank());
  fill('Title', 'Offer');
  fill('Document key', 'offer-letter');
  fill('Title', 'Offer letter 2027');
  expect(screen.getByLabelText('Document key')).toHaveValue('offer-letter');
});

test('uploaded files are left out when there are none, and a failed read says so', async () => {
  openEditor(blank());
  await waitFor(() => expect(adminFetch).toHaveBeenCalled());
  expect(screen.queryByLabelText('Uploaded original')).not.toBeInTheDocument();
  cleanup();
  adminFetch.mockRejectedValueOnce(new Error('down')).mockResolvedValue({ documents: [{ id: 'file', title: 'Old handbook' }] });
  openEditor(blank());
  expect(await screen.findByRole('alert')).toHaveTextContent('The uploaded files did not load.');
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(await screen.findByLabelText('Uploaded original')).toBeInTheDocument();
});

test('a new version keeps its document, and is sent against the version it was made from', async () => {
  openEditor(version('policy'));
  expect(screen.getByRole('heading', { name: 'New version' })).toBeInTheDocument();
  for (const label of ['Document key', 'Type', 'Who can read it']) expect(screen.queryByLabelText(label)).not.toBeInTheDocument();
  expect(adminFetch).not.toHaveBeenCalled();
  expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
  fill('Owner role', '');
  save();
  await waitFor(() => expect(onSaved).toHaveBeenCalled());
  expect(sent()).toEqual({ id: 'doc', base_version_id: 'v2', kind: 'policy', source: source({ owner_role: null }) });
});

test('a citation is added to a section of the text, changed, and taken off', async () => {
  openEditor(version('policy', { citations: [CITATION] }));
  expect(rows('Citations')).toEqual(['Florida Statutes 448.072. Paid time off, review Feb 28, 2027']);
  fireEvent.click(screen.getByRole('button', { name: 'Add citation' }));
  let box = sheet('New citation');
  expect([...box.getByLabelText('Section').options].map((option) => option.text)).toEqual(['Choose', '1. Purpose', '2. Paid time off']);
  expect(box.getByRole('button', { name: 'Add' })).toBeDisabled();
  fireEvent.change(box.getByLabelText('Section'), { target: { value: 'purpose' } });
  fireEvent.change(box.getByLabelText('Name'), { target: { value: ' OSHA  1910 ' } });
  fireEvent.change(box.getByLabelText('Link'), { target: { value: 'https://example.gov/1910' } });
  fireEvent.change(box.getByLabelText('Verified'), { target: { value: '2026-12-20' } });
  fireEvent.change(box.getByLabelText('Next review'), { target: { value: '2027-03-01' } });
  fireEvent.click(box.getByRole('button', { name: 'Add' }));
  expect(rows('Citations')).toHaveLength(2);
  // What the pop-up of a citation changes is not sent before Save.
  expect(request).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: /^Florida Statutes 448\.07/ }));
  box = sheet('Florida Statutes 448.07');
  expect(box.getByRole('button', { name: 'Done' })).toBeDisabled();
  fireEvent.change(box.getByLabelText('Next review'), { target: { value: '2027-02-01' } });
  fireEvent.click(box.getByRole('button', { name: 'Done' }));
  save();
  await waitFor(() => expect(onSaved).toHaveBeenCalled());
  const added = { anchor: 'purpose', label: 'OSHA 1910', url: 'https://example.gov/1910', verified_on: '2026-12-20', review_on: '2027-03-01' };
  expect(sent().source.metadata.citations).toEqual([{ ...CITATION, review_on: '2027-02-01' }, added]);
  fireEvent.click(screen.getByRole('button', { name: 'Remove Florida Statutes 448.07' }));
  expect(rows('Citations')).toEqual(['OSHA 19101. Purpose, review Mar 1, 2027']);
});

test('a citation whose section is gone says so, and keeps its section until another is picked', () => {
  openEditor(version('policy', { citations: [CITATION] }));
  fill('Text', '## Purpose {#purpose}\nWhy.');
  expect(rows('Citations')).toEqual(['Florida Statutes 448.07Section missing, review Feb 28, 2027']);
  fireEvent.click(screen.getByRole('button', { name: /^Florida Statutes 448\.07/ }));
  expect(sheet('Florida Statutes 448.07').getByLabelText('Section')).toHaveDisplayValue('pto, not in the text');
});

test('a field keeps its id when its name changes, and moves to the place that is picked', async () => {
  openEditor(version('form', { fields: FIELDS }));
  expect(rows('Fields')).toEqual(['VehicleText, required', 'Start dateDate', 'Full nameSignature, required']);
  fireEvent.click(screen.getByRole('button', { name: /^Vehicle/ }));
  const box = sheet('Vehicle');
  // One signature is enough.
  expect([...box.getByLabelText('Type').options].map((option) => option.text)).toEqual(['Text', 'Long text', 'Date', 'Checkbox']);
  fireEvent.change(box.getByLabelText('Name'), { target: { value: 'Truck\nnumber' } });
  fireEvent.click(box.getByLabelText('Required'));
  fireEvent.change(box.getByLabelText('Place'), { target: { value: 'start-date' } });
  fireEvent.click(box.getByRole('button', { name: 'Done' }));
  save();
  await waitFor(() => expect(onSaved).toHaveBeenCalled());
  expect(sent().source.metadata.fields).toEqual([FIELDS[1], { id: 'vehicle', label: 'Truck number', type: 'text', required: false }, FIELDS[2]]);
});

test('a new field gets an id of its own, and a signature the one that makes a form a signed one', async () => {
  openEditor(version('form', { fields: FIELDS.slice(0, 1) }));
  const add = (name, kind) => {
    fireEvent.click(screen.getByRole('button', { name: 'Add field' }));
    const box = sheet('New field');
    fireEvent.change(box.getByLabelText('Name'), { target: { value: name } });
    fireEvent.change(box.getByLabelText('Type'), { target: { value: kind } });
    if (kind === 'signature') expect(box.queryByLabelText('Required')).not.toBeInTheDocument();
    fireEvent.click(box.getByRole('button', { name: 'Add' }));
  };
  add('Vehicle', 'textarea');
  add('Signed name', 'text');
  add('7', 'checkbox');
  add('Your name', 'signature');
  save();
  await waitFor(() => expect(onSaved).toHaveBeenCalled());
  expect(sent().source.metadata.fields).toEqual([
    FIELDS[0],
    { id: 'vehicle-2', label: 'Vehicle', type: 'textarea', required: true },
    { id: 'signed-name-2', label: 'Signed name', type: 'text', required: true },
    { id: 'field', label: '7', type: 'checkbox', required: true },
    { id: 'signed-name', label: 'Your name', type: 'text', required: true },
  ]);
  fireEvent.click(screen.getByRole('button', { name: 'Remove Your name' }));
  expect(rows('Fields')).toHaveLength(4);
});

test('a signature that becomes a plain field no longer signs the form', async () => {
  openEditor(version('form', { fields: FIELDS.slice(2) }));
  fireEvent.click(screen.getByRole('button', { name: /^Full name/ }));
  const box = sheet('Full name');
  expect(box.queryByLabelText('Place')).not.toBeInTheDocument();
  fireEvent.change(box.getByLabelText('Type'), { target: { value: 'text' } });
  fireEvent.click(box.getByRole('button', { name: 'Done' }));
  save();
  await waitFor(() => expect(onSaved).toHaveBeenCalled());
  expect(sent().source.metadata.fields).toEqual([{ id: 'full-name', label: 'Full name', type: 'text', required: true }]);
});

test('only a form has fields: those of a document whose type was changed are not sent', async () => {
  openEditor(blank());
  expect(screen.queryByRole('region', { name: 'Fields' })).not.toBeInTheDocument();
  fill('Title', 'Truck check');
  fill('Type', 'form');
  fireEvent.click(screen.getByRole('button', { name: 'Add field' }));
  fireEvent.change(sheet('New field').getByLabelText('Name'), { target: { value: 'Mileage' } });
  fireEvent.click(sheet('New field').getByRole('button', { name: 'Add' }));
  fill('Type', 'procedure');
  save();
  await waitFor(() => expect(onSaved).toHaveBeenCalled());
  expect(sent().source.metadata.fields).toEqual([]);
});

test('a refused save says why beside the button and keeps what was written', async () => {
  request.mockRejectedValue(new Error('The document changed. Reload before saving.'));
  openEditor(version('policy'));
  fill('Title', 'Vehicles');
  save();
  expect(await screen.findByRole('alert')).toHaveTextContent('The document changed. Reload before saving.');
  expect(screen.getByLabelText('Title')).toHaveValue('Vehicles');
  expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
  expect(onSaved).not.toHaveBeenCalled();
});

test('leaving asks only when something would be lost, in a pop-up too', async () => {
  openEditor(version('policy', { citations: [CITATION] }));
  fireEvent.click(screen.getByRole('button', { name: 'Documents' }));
  expect(onClose).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button', { name: /^Florida Statutes 448\.07/ }));
  fireEvent.change(sheet('Florida Statutes 448.07').getByLabelText('Next review'), { target: { value: '2027-02-01' } });
  fireEvent.click(sheet('Florida Statutes 448.07').getByRole('button', { name: 'Close' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Leave' }));
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Florida Statutes 448.07' })).not.toBeInTheDocument());
  expect(rows('Citations')).toEqual(['Florida Statutes 448.072. Paid time off, review Feb 28, 2027']);
  fill('Title', 'Vehicles');
  fireEvent.click(screen.getByRole('button', { name: 'Documents' }));
  expect(await screen.findByRole('dialog', { name: 'Confirmation' })).toHaveTextContent('Leave without saving?');
  expect(onClose).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button', { name: 'Leave' }));
  await waitFor(() => expect(onClose).toHaveBeenCalledTimes(2));
});

test('an answer that comes after the form was left opens nothing', async () => {
  let answer;
  request.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
  const { unmount } = openEditor(version('policy'));
  fill('Title', 'Vehicles');
  save();
  expect(screen.getByRole('button', { name: 'Documents' })).toBeDisabled();
  unmount();
  answer({ document: { id: 'doc' }, version: { id: 'v3' } });
  await Promise.resolve();
  expect(onSaved).not.toHaveBeenCalled();
});
