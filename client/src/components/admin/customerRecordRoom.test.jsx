// @vitest-environment jsdom
// Parts of the customer record that are read after it opens hold their place (owner 2026-12-28), and rows from an earlier
// visit cannot be tapped until the server answers.
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { _resetAdminReadCacheForTests } from '../../lib/adminReadCache';
import { CollectionHoldStatus } from './CollectionHoldNotice';
import CustomerDocumentsSection from './CustomerDocumentsSection';
import CustomerRequestsPanel from './CustomerRequestsPanel';

const adminFetch = vi.hoisted(() => vi.fn());
vi.mock('../../lib/adminFetch', () => ({ adminFetch }));

let asked;
const answer = (body, status = 200) => act(async () => { asked.shift().resolve({ ok: status < 400, status, json: async () => body }); });
const request = (id, subject) => ({ id, subject, status: 'new', category: 'other', createdAt: '2026-12-01T12:00:00Z' });
const documentRow = { id: 'doc-1', title: 'Sample agreement', category: 'other', hasFile: true, canDelete: true, createdAt: '2026-12-01T12:00:00Z' };
const roomFor = (id) => localStorage.setItem('waves_kept_room', JSON.stringify({ [`wide|${id}`]: 180 }));

beforeEach(() => {
  localStorage.setItem('waves_admin_token', 'test-token');
  asked = [];
  adminFetch.mockReset().mockImplementation((path, options) => new Promise((resolve) => { asked.push({ path, options, resolve }); }));
});
afterEach(() => { cleanup(); _resetAdminReadCacheForTests(); localStorage.clear(); });

it('keeps the room the open requests had last time until they are read', async () => {
  roomFor('customer-requests|a');
  const { container } = render(<CustomerRequestsPanel customerId="a" />);
  expect(container.firstChild).toHaveStyle({ minHeight: '180px' });
  await answer({ requests: [] });
  expect(container.firstChild.style.minHeight).toBe('');
  expect(container.firstChild).toBeEmptyDOMElement();
});

it('never shows one customer’s requests under another, and locks the ones from an earlier visit', async () => {
  const { rerender } = render(<CustomerRequestsPanel customerId="a" />);
  await answer({ requests: [request('r1', 'Ants in the kitchen')] });
  rerender(<CustomerRequestsPanel customerId="b" />);
  expect(screen.queryByText('Ants in the kitchen')).not.toBeInTheDocument();
  await answer({ requests: [] });
  rerender(<CustomerRequestsPanel customerId="a" />);
  expect(screen.getByText('Ants in the kitchen')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Done' })).toBeDisabled();
  await answer({ error: 'Server busy' }, 503);
  expect(screen.getByText('Server busy')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Done' })).toBeDisabled();
});

it('takes a request off the list when it is done', async () => {
  render(<CustomerRequestsPanel customerId="a" />);
  await answer({ requests: [request('r1', 'Ants in the kitchen'), request('r2', 'Gate code changed')] });
  await act(async () => { fireEvent.click(screen.getAllByRole('button', { name: 'Done' })[0]); });
  expect(asked[0]).toMatchObject({ path: '/admin/requests/r1', options: { method: 'PATCH' } });
  await answer({ request: { id: 'r1', status: 'resolved' } });
  expect(screen.queryByText('Ants in the kitchen')).not.toBeInTheDocument();
  expect(screen.getByText('Service Requests (1)')).toBeInTheDocument();
});

it('keeps the room the documents had, and locks the ones from an earlier visit', async () => {
  roomFor('customer-documents|a');
  const first = render(<CustomerDocumentsSection customer={{ id: 'a' }} adminOnly />);
  expect(screen.getByRole('status').parentElement).toHaveStyle({ minHeight: '180px' });
  await answer({ documents: [documentRow], emailEnabled: false });
  expect(screen.getByRole('button', { name: /Remove/ })).toBeEnabled();
  first.unmount();
  render(<CustomerDocumentsSection customer={{ id: 'a' }} adminOnly />);
  expect(screen.getByText('Sample agreement')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: /Remove/ })).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Upload' })).toBeEnabled();
});

it('keeps the billing hold line in place when there is no hold', () => {
  const { rerender } = render(<CollectionHoldStatus variant="charge" hold={{ status: 'loading' }} />);
  expect(screen.getByRole('status')).toHaveTextContent('Checking for a billing hold…');
  rerender(<CollectionHoldStatus variant="charge" hold={{ status: 'ready', dispute: null }} />);
  expect(screen.getByRole('status')).toHaveClass('min-h-5');
  expect(screen.getByRole('status')).toBeEmptyDOMElement();
  rerender(<CollectionHoldStatus variant="charge" hold={{ status: 'idle' }} />);
  expect(screen.queryByRole('status')).not.toBeInTheDocument();
});
