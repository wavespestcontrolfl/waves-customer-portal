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
  expect(screen.queryByText('Loading document…')).not.toBeInTheDocument();
});

test('effective-date changes invalidate approval and ignore stale wording responses', async () => {
  const previews = [];
  request.mockImplementation((path, body) => path.endsWith('/preview') ? new Promise(resolve => previews.push({ body, resolve })) : Promise.resolve({}));
  render(<DocumentReader {...props(draft())} />);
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
});

test('the authored procedure uses Field presentation while staff controls remain outside it', () => {
  const detail = draft();
  detail.document.staff_kind = 'procedure'; detail.rendered.kind = 'procedure';
  detail.version.content_hash = 'a'.repeat(64); detail.version.effective_at = '2020-01-01T12:00:00Z'; detail.current_version_id = 'v1';
  const { container } = render(<DocumentReader {...props(detail)} />);
  const authored = container.querySelector('.staff-document-reader-body');
  const clauseNav = screen.getByRole('navigation', { name: 'Document clauses' });
  expect(authored).toHaveTextContent('Waves Pest Control');
  expect(authored).toHaveTextContent('Controlled staff document');
  expect(authored).toHaveTextContent('procedure · v1 · Issued');
  expect(authored).toHaveTextContent(`SHA-256: ${'a'.repeat(64)}`);
  expect(authored).toContainElement(screen.getByRole('heading', { level: 1, name: 'QA policy' }));
  expect(authored).toContainElement(screen.getByText('Current wording'));
  expect(authored.querySelector('details#scope')).toHaveTextContent('1. Scope');
  expect(clauseNav.closest('.staff-document-reader-body')).toBeNull();
  expect(screen.getByLabelText('Version history').closest('.staff-document-reader-body')).toBeNull();
  expect(screen.getByAltText('Waves Pest Control')).toBeInTheDocument();
});

test('historical policies retain acknowledgment exports and cannot accept a new signature', () => {
  const detail = draft(); detail.version.content_hash = 'old'; detail.current_version_id = 'v2';
  detail.acknowledgments = [{ id: 'ack', technician_id: 'tech', signed_name: 'QA Staff', acknowledged_at: '2020-01-01T12:00:00Z' }];
  render(<DocumentReader {...props(detail)} />);
  expect(screen.getByRole('button', { name: 'Export signed acknowledgment' })).toBeEnabled();
  expect(screen.queryByRole('button', { name: 'Sign acknowledgment' })).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Open current version' })).toBeEnabled();
});

test('historical form records remain readable and exportable with editing disabled', () => {
  const detail = draft(); detail.document.staff_kind = 'form'; detail.rendered.kind = 'form'; detail.version.content_hash = 'old'; detail.current_version_id = 'v2';
  detail.rendered.metadata.fields = [{ id: 'evidence', label: 'Evidence', type: 'text' }];
  detail.records = [{ id: 'record', owner_id: 'tech', answers: { evidence: 'QA evidence' }, completed_steps: [], created_at: '2020-01-01T12:00:00Z', due_at: '2020-01-02T12:00:00Z' }];
  render(<DocumentReader {...props(detail)} />);
  fireEvent.change(screen.getByLabelText('Saved records'), { target: { value: 'record' } });
  expect(screen.getByLabelText('Evidence')).toHaveValue('QA evidence');
  expect(screen.getByLabelText('Evidence')).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Export record PDF' })).toBeEnabled();
  expect(screen.queryByRole('button', { name: 'Complete record' })).not.toBeInTheDocument();
});

test('draft PDF export uses the selected effective time and exact reviewed wording', async () => {
  request.mockImplementation(path => path.endsWith('/preview') ? Promise.resolve({ rendered: wording('Future terms'), preview_hash: 'reviewed-hash' }) : Promise.reject(new Error('QA download captured')));
  render(<DocumentReader {...props(draft())} />);
  fireEvent.change(screen.getByLabelText('Effective date and time (Eastern)'), { target: { value: '2099-01-03T09:00' } });
  await screen.findByText('Future terms');
  fireEvent.click(screen.getByRole('button', { name: 'Export PDF', exact: true }));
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
  expect(screen.getByRole('button', { name: 'Save open record' })).toBeEnabled();
  expect(screen.getByRole('button', { name: 'Complete record' })).toBeDisabled();
  expect(screen.getByText('The assigned owner must complete this record.')).toBeInTheDocument();
});


test('admin-only records offer only administrators as owners', () => {
  const detail = draft(); detail.document.staff_kind = 'form'; detail.document.staff_access = 'admin'; detail.rendered.kind = 'form'; detail.version.content_hash = 'issued'; detail.current_version_id = 'v1';
  render(<DocumentReader {...props(detail)} people={[{ id: 'tech', name: 'QA Admin', role: 'admin' }, { id: 'other', name: 'QA Technician', role: 'technician' }]} />);
  const owners = screen.getByLabelText('Record owner');
  expect(Array.from(owners.options, option => option.value)).toEqual(['tech']);
  expect(screen.getByRole('button', { name: 'Complete record' })).toBeEnabled();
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

test('retrying a failed starters load re-fetches /starters and populates the draft picker', async () => {
  let startersCalls = 0;
  request.mockImplementation(path => {
    if (path === '/people') return Promise.resolve({ self_id: 'admin-1', people: [], can_manage: true });
    if (path === '/onboarding-status') return Promise.resolve({ people: [] });
    if (path === '/starters') {
      startersCalls += 1;
      if (startersCalls === 1) return Promise.reject(new Error('Starters unavailable'));
      return Promise.resolve({ starters: [{ key: 'pto', source: { title: 'PTO Policy' } }] });
    }
    return Promise.resolve({ documents: [] });
  });
  render(<MemoryRouter initialEntries={['/']}><Library manage /></MemoryRouter>);
  expect(await screen.findByRole('alert')).toHaveTextContent('Starters unavailable');
  expect(startersCalls).toBe(1);
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(await screen.findByRole('option', { name: 'PTO Policy' })).toBeInTheDocument();
  expect(startersCalls).toBe(2);
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
});

test('field staff view uses compact Staff documents header and hides the admin history date filter', async () => {
  request.mockImplementation(path => {
    if (path === '/people') return Promise.resolve({ self_id: 'tech-1', people: [], can_manage: false });
    return Promise.resolve({ documents: [{ id: 'doc-1', version_id: 'v1', version_number: 1, title: 'Vehicle Policy', staff_kind: 'policy', issued: true, owner_role: 'Office' }] });
  });
  render(<MemoryRouter initialEntries={['/']}><Library /></MemoryRouter>);
  expect(await screen.findByRole('heading', { name: 'Staff documents' })).toBeInTheDocument();
  expect(screen.queryByText(/Controlled documents/i)).not.toBeInTheDocument();
  expect(screen.queryByText(/Waves Pest Control policies, working procedures/i)).not.toBeInTheDocument();
  expect(screen.queryByLabelText(/In force at/i)).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /History filter/i })).not.toBeInTheDocument();
  expect(await screen.findByRole('button', { name: /Vehicle Policy/ })).toHaveClass('tf-docs-row');
  const search = screen.getByRole('searchbox', { name: 'Search documents' });
  expect(search.closest('.tf-docs-filter-grid')).not.toBeNull();
  expect(search).toHaveClass('tf-input');
  expect(search).toHaveAttribute('inputmode', 'search');
  expect(search).not.toHaveAttribute('placeholder');
  expect(search.parentElement.querySelector('[data-icon="waves-face"]')).toHaveAttribute('aria-hidden', 'true');
  expect(screen.queryByText('Search documents')).not.toBeInTheDocument();
  fireEvent.change(screen.getByLabelText('Document type'), { target: { value: 'form' } });
  expect(screen.getByText('No issued documents are available for this view.')).toBeInTheDocument();
  expect(screen.queryByText('Vehicle Policy')).not.toBeInTheDocument();
});

test('admin manage view tucks the In force at picker behind a collapsible History filter toggle', async () => {
  request.mockImplementation(path => {
    if (path === '/people') return Promise.resolve({ self_id: 'admin-1', people: [], can_manage: true });
    if (path === '/onboarding-status') return Promise.resolve({ people: [] });
    if (path === '/starters') return Promise.resolve({ starters: [] });
    return Promise.resolve({ documents: [] });
  });
  render(<MemoryRouter initialEntries={['/']}><Library manage /></MemoryRouter>);
  const search = screen.getByRole('searchbox', { name: 'Search documents' });
  expect(search).toHaveStyle({ minHeight: '44px', fontSize: '16px', paddingLeft: '40px' });
  expect(search).toHaveAttribute('enterkeyhint', 'search');
  expect(search).not.toHaveAttribute('placeholder');
  expect(search).not.toHaveClass('tf-input');
  expect(screen.getByLabelText('Document type')).toHaveStyle({ fontSize: '16px' });
  const toggle = await screen.findByRole('button', { name: 'History filter' });
  expect(screen.getByTestId('staff-document-library').querySelector('[class*="tf-"]')).toBeNull();
  expect(toggle).toHaveAttribute('aria-expanded', 'false');
  expect(screen.queryByLabelText(/In force at/i)).not.toBeInTheDocument();

  fireEvent.click(toggle);
  const input = screen.getByLabelText(/In force at/i);
  fireEvent.change(input, { target: { value: '2026-12-01T09:00' } });
  fireEvent.click(screen.getByRole('button', { name: 'Hide history filter' }));
  expect(screen.queryByLabelText(/In force at/i)).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'History filter (active)' })).toBeInTheDocument();

  fireEvent.click(screen.getByRole('button', { name: 'Clear date' }));
  expect(screen.getByRole('button', { name: 'History filter' })).toBeInTheDocument();
});
