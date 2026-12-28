// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import Library from './Library';
import DocumentReader from './DocumentReader';
import { request } from './common';

vi.mock('./common', async () => ({ ...await vi.importActual('./common'), request: vi.fn() }));
beforeEach(() => vi.resetAllMocks());
afterEach(cleanup);
const wording = (body = 'Current wording') => ({ title: 'QA policy', kind: 'policy', body, unresolved: [], metadata: { owner_role: 'Office Manager', review_on: '2099-01-01', citations: [], fields: [] }, sections: [{ id: 'scope', number: 1, title: 'Scope', html: `<p>${body}</p>` }] });
const draft = () => ({ document: { id: 'doc', template_key: 'qa', staff_kind: 'policy' }, version: { id: 'v1', version_number: 1 }, rendered: wording(), versions: [{ id: 'v1', number: 1 }], acknowledgments: [], records: [] });
const props = detail => ({ detail, people: [{ id: 'tech', name: 'QA Staff' }], selfId: 'tech', manage: true, onVersion: vi.fn(), onEdit: vi.fn(), onSaved: vi.fn() });

test('a delayed successful list request preserves an inaccessible-document error', async () => {
  let finishList;
  request.mockImplementation(path => {
    if (path === '/people') return Promise.resolve({ self_id: 'tech', people: [], can_manage: false });
    if (path.startsWith('/?')) return new Promise(resolve => { finishList = resolve; });
    return Promise.reject(new Error('Document not found'));
  });
  render(<MemoryRouter initialEntries={['/?document=missing']}><Library /></MemoryRouter>);
  expect(await screen.findByRole('alert')).toHaveTextContent('Document not found');
  await waitFor(() => expect(finishList).toBeTypeOf('function'));
  await act(async () => finishList({ documents: [] }));
  expect(screen.getByRole('alert')).toHaveTextContent('Document not found');
  expect(screen.queryByText('Loading')).not.toBeInTheDocument();
});

test('effective-date changes invalidate approval and ignore stale wording responses', async () => {
  const previews = [];
  request.mockImplementation((path, body) => path.endsWith('/preview') ? new Promise(resolve => previews.push({ body, resolve })) : Promise.resolve({}));
  const { rerender } = render(<DocumentReader {...props(draft())} />);
  const approve = screen.getByLabelText('I reviewed the wording, authority, owner, citations and next-review date.');
  const issue = screen.getByRole('button', { name: 'Issue version 1' });
  expect(screen.getByText('Draft — no issued hash')).toBeInTheDocument();
  await act(async () => previews[0].resolve({ rendered: wording('Reviewed wording'), preview_hash: 'first' }));
  fireEvent.click(approve);
  expect(issue).toBeEnabled();
  const date = screen.getByLabelText('Effective date and time (Eastern)');
  fireEvent.change(date, { target: { value: '2099-01-02T09:00' } });
  expect(approve).not.toBeChecked();
  expect(issue).toBeDisabled();
  fireEvent.change(date, { target: { value: '2099-01-03T09:00' } });
  await act(async () => previews[2].resolve({ rendered: wording('Future approved wording'), preview_hash: 'final' }));
  await act(async () => previews[1].resolve({ rendered: wording('Stale wording'), preview_hash: 'stale' }));
  expect(screen.getByText('Future approved wording')).toBeInTheDocument();
  expect(screen.queryByText('Stale wording')).not.toBeInTheDocument();
  fireEvent.click(approve); fireEvent.click(issue);
  await waitFor(() => expect(request).toHaveBeenCalledWith('/doc/issue', { version_id: 'v1', effective_at: '2099-01-03T09:00', preview_hash: 'final' }));
  // Read again once issued: the page shows the version itself, no longer the preview.
  const issued = draft(); issued.version.content_hash = 'issued'; issued.current_version_id = 'v1'; issued.rendered = wording('Issued wording');
  rerender(<DocumentReader {...props(issued)} />);
  expect(screen.getByText('Issued wording')).toBeInTheDocument();
});

test('the authored procedure uses Field presentation while staff controls remain outside it', () => {
  const detail = draft();
  detail.document.staff_kind = 'procedure'; detail.rendered.kind = 'procedure';
  detail.version.content_hash = 'a'.repeat(64); detail.version.effective_at = '2020-01-01T12:00:00Z'; detail.current_version_id = 'v1';
  const { container } = render(<DocumentReader {...props(detail)} />);
  const authored = container.querySelector('.staff-document-reader-body');
  const clauseNav = screen.getByRole('navigation', { name: 'Sections' });
  expect(clauseNav.querySelector('a').getAttribute('href')).toBe('#scope');
  expect(authored).toHaveTextContent('Waves Pest Control');
  expect(authored).toHaveTextContent('Controlled staff document');
  expect(authored).toHaveTextContent('procedure · v1 · Issued');
  expect(authored).toHaveTextContent(`SHA-256: ${'a'.repeat(64)}`);
  expect(authored).toContainElement(screen.getByRole('heading', { level: 1, name: 'QA policy' }));
  expect(authored).toContainElement(screen.getByText('Current wording'));
  expect(authored.querySelector('details#scope')).toHaveTextContent('1. Scope');
  expect(clauseNav.closest('.staff-document-reader-body')).toBeNull();
  // One version: nothing to choose from.
  expect(screen.queryByLabelText('Version')).not.toBeInTheDocument();
  expect(screen.getByAltText('Waves Pest Control')).toBeInTheDocument();
});

test('the sections of a short document are links at once; a long one lists them behind one row', () => {
  const sections = (count) => Array.from({ length: count }, (_, i) => ({ id: `s${i + 1}`, number: i + 1, title: `Part ${i + 1}`, html: '<p>Text</p>' }));
  const issued = (count) => { const detail = draft(); detail.version.content_hash = 'issued'; detail.current_version_id = 'v1'; detail.rendered.sections = sections(count); return detail; };
  const links = () => screen.getAllByRole('link').map((link) => link.getAttribute('href'));
  const { rerender } = render(<DocumentReader {...props(issued(8))} />);
  expect(links()).toEqual(['#s1', '#s2', '#s3', '#s4', '#s5', '#s6', '#s7', '#s8']);
  expect(screen.queryByRole('button', { name: 'Sections' })).not.toBeInTheDocument();
  rerender(<DocumentReader {...props(issued(9))} />);
  expect(screen.queryByRole('link')).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Sections' }));
  expect(links()).toHaveLength(9);
});

test('historical policies retain acknowledgment exports and cannot accept a new signature', () => {
  const detail = draft(); detail.version.content_hash = 'old'; detail.current_version_id = 'v2';
  detail.acknowledgments = [{ id: 'ack', technician_id: 'tech', signed_name: 'QA Staff', acknowledged_at: '2020-01-01T12:00:00Z' }];
  render(<DocumentReader {...props(detail)} />);
  expect(screen.getByRole('button', { name: 'Signed PDF, QA Staff' })).toBeEnabled();
  expect(screen.queryByRole('button', { name: 'Sign' })).not.toBeInTheDocument();
  expect(screen.getByText('This version is read-only.')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Current version' })).toBeEnabled();
});

test('a policy is signed with a full name and the box ticked, and a failure is said by the button', async () => {
  request.mockRejectedValueOnce(new Error('Check your connection and try again.')).mockResolvedValueOnce({});
  const detail = draft(); detail.version.content_hash = 'issued'; detail.current_version_id = 'v1'; detail.rendered.acknowledgment_statement = 'My typed name is my signature.';
  const onSaved = vi.fn();
  const { container } = render(<DocumentReader {...props(detail)} manage={false} onSaved={onSaved} />);
  expect(screen.getByText('My typed name is my signature.')).toBeInTheDocument();
  const sign = screen.getByRole('button', { name: 'Sign' }); const name = screen.getByLabelText('Full name');
  fireEvent.click(screen.getByLabelText('I acknowledge version 1 shown above.'));
  fireEvent.change(name, { target: { value: 'Sample' } });
  // Not while it is typed: only once the person has left the box.
  expect(screen.queryByText('Enter your first and last name.')).not.toBeInTheDocument();
  fireEvent.blur(name);
  expect(screen.getByText('Enter your first and last name.')).toBeInTheDocument();
  expect(sign).toBeDisabled();
  fireEvent.change(name, { target: { value: ' Sample Person ' } });
  expect(screen.queryByText('Enter your first and last name.')).not.toBeInTheDocument();
  fireEvent.click(sign);
  const failure = await screen.findByRole('alert');
  expect(failure).toHaveTextContent('Check your connection and try again.');
  expect(container.querySelector('.staff-document-reader-body').compareDocumentPosition(failure) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  fireEvent.click(sign);
  await waitFor(() => expect(onSaved).toHaveBeenCalledWith('Your acknowledgment was saved for this version.'));
  expect(request).toHaveBeenLastCalledWith('/versions/v1/acknowledge', { content_hash: 'issued', signed_name: 'Sample Person', accepted: true });
});

test('the office sees every signature, a technician only their own', () => {
  const detail = draft(); detail.version.content_hash = 'issued'; detail.current_version_id = 'v1';
  detail.acknowledgments = [{ id: 'a1', technician_id: 'tech', technician_name: 'QA Staff', signed_name: 'QA Staff', acknowledged_at: '2026-12-01T15:00:00Z' },
    { id: 'a2', technician_id: 'other', technician_name: 'QA Other', signed_name: 'Q. Other', acknowledged_at: '2026-12-02T15:00:00Z' }];
  const { rerender } = render(<DocumentReader {...props(detail)} />);
  const signed = () => rowsIn('Signed');
  expect(signed()).toEqual(['QA StaffDec 1, 2026, 10:00 AMPDF', 'QA OtherSigned as Q. Other, Dec 2, 2026, 10:00 AMPDF']);
  rerender(<DocumentReader {...props(detail)} manage={false} />);
  expect(signed()).toEqual(['QA StaffDec 1, 2026, 10:00 AMPDF']);
  expect(screen.queryByRole('button', { name: 'Revise' })).not.toBeInTheDocument();
});

test('historical form records remain readable and exportable with editing disabled', () => {
  const detail = draft(); detail.document.staff_kind = 'form'; detail.rendered.kind = 'form'; detail.version.content_hash = 'old'; detail.current_version_id = 'v2';
  detail.rendered.metadata.fields = [{ id: 'evidence', label: 'Evidence', type: 'text' }];
  detail.records = [{ id: 'record', owner_id: 'tech', answers: { evidence: 'QA evidence' }, completed_steps: [], created_at: '2020-01-01T12:00:00Z', due_at: '2020-01-02T12:00:00Z' }];
  render(<DocumentReader {...props(detail)} />);
  fireEvent.change(screen.getByLabelText('Saved records'), { target: { value: 'record' } });
  expect(screen.getByLabelText('Evidence')).toHaveValue('QA evidence');
  expect(screen.getByLabelText('Evidence')).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Record PDF' })).toBeEnabled();
  expect(screen.queryByRole('button', { name: 'Complete' })).not.toBeInTheDocument();
});

test('draft PDF export uses the selected effective time and exact reviewed wording', async () => {
  request.mockImplementation(path => path.endsWith('/preview') ? Promise.resolve({ rendered: wording('Future terms'), preview_hash: 'reviewed-hash' }) : Promise.reject(new Error('QA download captured')));
  render(<DocumentReader {...props(draft())} />);
  fireEvent.change(screen.getByLabelText('Effective date and time (Eastern)'), { target: { value: '2099-01-03T09:00' } });
  await screen.findByText('Future terms');
  fireEvent.click(screen.getByRole('button', { name: 'Download' }));
  await screen.findByRole('alert');
  const [path] = request.mock.calls.find(([path]) => path.includes('/pdf?'));
  const query = new URLSearchParams(path.split('?')[1]);
  expect(query.get('effective_at')).toBe('2099-01-03T09:00');
  expect(query.get('preview_hash')).toBe('reviewed-hash');
});

test('admins can save an assigned record but only its owner can complete it', () => {
  const detail = draft(); detail.document.staff_kind = 'form'; detail.rendered.kind = 'form'; detail.version.content_hash = 'issued'; detail.current_version_id = 'v1';
  render(<DocumentReader {...props(detail)} people={[{ id: 'tech', name: 'QA Staff' }, { id: 'other', name: 'QA Other' }]} />);
  fireEvent.change(screen.getByLabelText('Record owner'), { target: { value: 'other' } });
  expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
  expect(screen.getByRole('button', { name: 'Complete' })).toBeDisabled();
  expect(screen.getByText('The assigned owner must complete this record.')).toBeInTheDocument();
});


test('admin-only records offer only administrators as owners', () => {
  const detail = draft(); detail.document.staff_kind = 'form'; detail.document.staff_access = 'admin'; detail.rendered.kind = 'form'; detail.version.content_hash = 'issued'; detail.current_version_id = 'v1';
  render(<DocumentReader {...props(detail)} people={[{ id: 'tech', name: 'QA Admin', role: 'admin' }, { id: 'other', name: 'QA Technician', role: 'technician' }]} />);
  const owners = screen.getByLabelText('Record owner');
  expect(Array.from(owners.options, option => option.value)).toEqual(['tech']);
  expect(screen.getByRole('button', { name: 'Complete' })).toBeEnabled();
});

test('an admin can mark the document required at onboarding, and the page reloads', async () => {
  request.mockResolvedValue({});
  const detail = draft(); detail.version.content_hash = 'issued'; detail.current_version_id = 'v1';
  const onSaved = vi.fn();
  render(<DocumentReader {...props(detail)} onSaved={onSaved} />);
  const toggle = screen.getByLabelText('Required at onboarding');
  expect(toggle).not.toBeChecked();
  fireEvent.click(toggle);
  await waitFor(() => expect(request).toHaveBeenCalledWith('/doc/onboarding-required', { required: true }));
  await waitFor(() => expect(onSaved).toHaveBeenCalledWith('Required at onboarding.'));
});

test('the required toggle is not offered to staff who cannot manage documents', () => {
  const detail = draft(); detail.version.content_hash = 'issued'; detail.current_version_id = 'v1';
  render(<DocumentReader {...props(detail)} manage={false} />);
  expect(screen.queryByLabelText('Required at onboarding')).not.toBeInTheDocument();
});

// The list. Each kind of document under its heading, what this person still has to sign before them.
const item = (id, staff_kind, title, more) => ({ id, version_id: `${id}-v1`, version_number: 1, staff_kind, staff_access: 'staff', title, issued: true, review_on: '2099-01-01', ...more });
const HANDBOOK = item('handbook', 'policy', 'Employee handbook');
const VEHICLE = item('vehicle', 'policy', 'Vehicle policy', { review_on: '2020-01-01' });
const SPILL = item('spill', 'procedure', 'Spill response');
const INCIDENT = item('incident', 'form', 'Incident report');
const PAY = item('pay', 'policy', 'Pay policy', { issued: false, staff_access: 'admin' });
const TO_SIGN = { enabled: true, documents: [{ document_id: 'handbook', version_id: 'handbook-v1', title: 'Employee handbook', kind: 'policy', due_at: null }] };
const opened = id => ({ ...draft(), document: { id, template_key: 'qa', staff_kind: 'policy' }, version: { id: 'v1', version_number: 1, title: 'QA policy', body: '## Purpose', staff_metadata: wording().metadata } });
const paths = () => request.mock.calls.map(([path]) => path);

function openLibrary({ office = false, url = '/', answers = {}, ...rest } = {}) {
  const reply = {
    '/people': { self_id: 'me', people: [], can_manage: office },
    '/onboarding': TO_SIGN,
    '/onboarding/team': { enabled: true, technicians: [{ technician_id: 't1', name: 'Technician A', signed: [{ document_id: 'vehicle', title: 'Vehicle policy', completed_at: '2026-12-01T15:00:00Z' }], outstanding: [{ document_id: 'handbook', title: 'Employee handbook', due_at: null }] }] },
    list: { documents: [HANDBOOK, VEHICLE, SPILL, INCIDENT] },
    ...answers,
  };
  request.mockImplementation(async path => {
    const answer = reply[path] ?? (path.startsWith('/?') ? reply.list : opened(path.split(/[/?]/)[1]));
    if (answer instanceof Error) throw answer;
    return typeof answer === 'function' ? answer(path) : answer;
  });
  render(<MemoryRouter initialEntries={[url]}><Library manage={office} {...rest} /></MemoryRouter>);
  return reply;
}
const rowsIn = name => Array.from(screen.getByRole('region', { name }).querySelectorAll('li'), row => row.textContent);

test('what is still to sign comes first and once, then each kind of document, and a row opens its document', async () => {
  openLibrary();
  expect(await screen.findByRole('region', { name: 'To sign' })).toBeInTheDocument();
  expect(screen.getAllByRole('heading').map(heading => heading.textContent)).toEqual(['To sign', 'Policies', 'Procedures', 'Forms']);
  // The handbook is above, so not here too. A technician sees no office notes, and nothing of the office's.
  expect(rowsIn('Policies')).toEqual(['Vehicle policy']);
  expect(screen.queryByRole('button', { name: 'New document' })).not.toBeInTheDocument();
  expect(paths()).not.toContain('/onboarding/team');

  fireEvent.click(screen.getByRole('button', { name: 'Sign Employee handbook' }));
  await waitFor(() => expect(paths()).toContain('/handbook?version=handbook-v1'));
  expect(await screen.findByRole('navigation', { name: 'Sections' })).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Documents' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Spill response' }));
  await waitFor(() => expect(paths()).toContain('/spill?version=spill-v1'));
});

test('the search looks in the documents on the server, and says when nothing matches', async () => {
  const reply = openLibrary({ answers: { list: path => ({ documents: path.includes('spill') ? [SPILL] : path.includes('none') ? [] : [HANDBOOK, SPILL] }) } });
  await screen.findByRole('region', { name: 'To sign' });
  const search = screen.getByRole('searchbox', { name: 'Search documents' });
  fireEvent.change(search, { target: { value: 'spill' } });
  // What is to be signed is found like any other document.
  await waitFor(() => expect(screen.queryByRole('region', { name: 'To sign' })).not.toBeInTheDocument());
  expect(rowsIn('Procedures')).toEqual(['Spill response']);
  fireEvent.change(search, { target: { value: 'none' } });
  expect(await screen.findByText('No matches.')).toBeInTheDocument();
  // A search that failed did not look: it says that, and nothing about matches.
  reply.list = new Error('Check your connection and try again.');
  fireEvent.change(search, { target: { value: 'handbook' } });
  expect(await screen.findByRole('alert')).toHaveTextContent('Check your connection and try again.');
  expect(screen.queryByText('No matches.')).not.toBeInTheDocument();
});

test('a lost connection is said in plain words', async () => {
  const { request: real } = await vi.importActual('./common');
  vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch'); }));
  await expect(real('/people')).rejects.toThrow('Check your connection and try again.');
  vi.unstubAllGlobals();
});

test('one failure is said once, and one Retry asks again for all of it', async () => {
  const reply = openLibrary({ answers: { list: new Error('Unable to load staff documents.'), '/onboarding': new Error('Unable to load staff documents.') } });
  expect(await screen.findByRole('alert')).toHaveTextContent('Unable to load staff documents.');
  await waitFor(() => expect(paths()).toContain('/?search='));
  Object.assign(reply, { list: { documents: [HANDBOOK] }, '/onboarding': TO_SIGN });
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(await screen.findByRole('button', { name: 'Sign Employee handbook' })).toBeInTheDocument();
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
});

test('the office also sees drafts, overdue reviews and who has signed', async () => {
  openLibrary({ office: true, answers: { list: { documents: [HANDBOOK, PAY, VEHICLE] } } });
  await screen.findByRole('region', { name: 'Policies' });
  await screen.findByRole('region', { name: 'Signatures' });
  expect(rowsIn('Policies')).toEqual(['Pay policyDraft, Admins only', 'Vehicle policyReview overdue']);
  const person = screen.getByRole('button', { name: /Technician A/ });
  expect(person).toHaveTextContent('1 of 2 signed');
  fireEvent.click(person);
  expect(screen.getByText('Employee handbook: not signed')).toBeInTheDocument();
  expect(screen.getByText('Vehicle policy: signed Dec 1, 2026')).toBeInTheDocument();
});

test('the office writes a document, and revises the latest version of one', async () => {
  openLibrary({ office: true });
  fireEvent.click(await screen.findByRole('button', { name: 'New document' }));
  expect(screen.getByRole('heading', { name: 'New document' })).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Documents' }));
  fireEvent.click(await screen.findByRole('button', { name: /Vehicle policy/ }));
  fireEvent.click(await screen.findByRole('button', { name: 'Revise' }));
  expect(screen.getByRole('heading', { name: 'New version' })).toBeInTheDocument();
});

test('the office opens the shared policy values, the uploaded files, and the documents in force on a date', async () => {
  openLibrary({ office: true, uploads: <p>Old files</p>, answers: { '/policy-values': { revisions: [] } } });
  fireEvent.click(await screen.findByRole('button', { name: 'Shared policy values' }));
  expect(await screen.findByLabelText('Pay frequency')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Documents' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Uploaded files' }));
  expect(screen.getByText('Old files')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Documents' }));
  fireEvent.click(await screen.findByRole('button', { name: 'In force on a date' }));
  fireEvent.change(screen.getByLabelText('In force on (Eastern)'), { target: { value: '2026-12-01T09:00' } });
  // The list says so at its top, and leaves out what is to be signed today.
  expect(screen.getByText('In force Dec 1, 2026, 9:00 AM')).toBeInTheDocument();
  expect(screen.queryByRole('region', { name: 'To sign' })).not.toBeInTheDocument();
  await waitFor(() => expect(paths()).toContain('/?search=&at=2026-12-01T09%3A00'));
  fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
  expect(await screen.findByRole('region', { name: 'To sign' })).toBeInTheDocument();
});
