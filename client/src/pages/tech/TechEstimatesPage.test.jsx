// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const adminFetch = vi.hoisted(() => vi.fn());
vi.mock('../../utils/admin-fetch', () => ({ adminFetch }));
import TechEstimatesPage from './TechEstimatesPage';

const ROW = {
  id: 'e1', name: 'Dana Sample', address: '1 Main St', status: 'draft', createdAt: '2026-12-26T15:00:00Z', sentAt: null, acceptedAt: null,
  monthlyTotal: 59, oneTimeTotal: 99.5, token: 'tok', editIntakeId: 'i1',
};
const show = () => render(
  <MemoryRouter initialEntries={['/admin/walkup-estimate']}>
    <Routes>
      <Route path="/admin/walkup-estimate" element={<TechEstimatesPage />} />
      <Route path="/admin/walkup-estimate/:intakeId" element={<p>Editing</p>} />
    </Routes>
  </MemoryRouter>,
);
beforeEach(() => { adminFetch.mockReset(); });
afterEach(cleanup);

it('shows who, where it stands and the price', async () => {
  adminFetch.mockResolvedValue([
    ROW,
    { ...ROW, id: 'e2', name: 'Sam Test', status: 'sent', sentAt: '2026-12-25T15:00:00Z', oneTimeTotal: null },
    { ...ROW, id: 'e3', name: 'Pat Test', status: 'accepted', sentAt: '2026-12-20T15:00:00Z', acceptedAt: '2026-12-22T15:00:00Z', monthlyTotal: null },
    { ...ROW, id: 'e4', name: 'Lee Test', status: 'declined', sentAt: '2026-12-20T15:00:00Z', monthlyTotal: null, oneTimeTotal: null },
    { ...ROW, id: 'e5', name: 'Ray Test', oneTimeInstead: true, oneTimeTotal: null },
  ]);
  show();
  expect(await screen.findByText('Draft Dec 26 · $59 a month + $99.50 one time')).toBeInTheDocument();
  expect(screen.getByText('Sent Dec 25 · $59 a month')).toBeInTheDocument();
  expect(screen.getByText('Accepted Dec 22 · $99.50 one time')).toBeInTheDocument();
  expect(screen.getByText('Declined')).toBeInTheDocument();
  expect(screen.getByText('Draft Dec 26 · $59 a month, or one time')).toBeInTheDocument();
  expect(adminFetch).toHaveBeenCalledWith('/tech/walkup-estimates/mine');
});

it('has one yellow button per row: Edit, or Preview where there is no Edit', async () => {
  const menu = { followedUp: false, canWin: false };
  adminFetch.mockResolvedValue([{ ...ROW, menu }, { ...ROW, id: 'e2', name: 'Sam Test', editIntakeId: null, menu }]);
  show();
  await screen.findByRole('button', { name: 'Edit Dana Sample' });
  const yellow = screen.getAllByRole('button').filter((button) => button.classList.contains('ui-btn-primary'));
  expect(yellow.map((button) => button.getAttribute('aria-label'))).toEqual(['Edit Dana Sample', 'Preview Sam Test']);
  expect(screen.getByRole('button', { name: 'More for Dana Sample' })).toHaveClass('ui-btn-secondary');
});

it('Preview opens the customer page as staff, and Edit opens the estimate again', async () => {
  const open = vi.spyOn(window, 'open').mockReturnValue(null);
  adminFetch.mockResolvedValue([ROW, { ...ROW, id: 'e2', name: 'Sam Test', token: null, editIntakeId: null }]);
  show();
  fireEvent.click(await screen.findByRole('button', { name: 'Preview Dana Sample' }));
  expect(open).toHaveBeenCalledWith('/estimate/tok?adminPreview=1', '_blank', 'noopener,noreferrer');
  expect(screen.queryByRole('button', { name: /Sam Test/ })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Edit Dana Sample' }));
  expect(await screen.findByText('Editing')).toBeInTheDocument();
});

it.each([
  [Object.assign(new Error('nope'), { status: 404 }), 'Estimates are off for you. Ask the office.'],
  [new Error('No signal'), 'No signal'],
])('says why there is no list', async (error, text) => {
  adminFetch.mockRejectedValue(error);
  show();
  expect(await screen.findByText(text)).toBeInTheDocument();
});

describe('the office\'s menu, for a customer on their route', () => {
  const SENT = {
    ...ROW, status: 'sent', sentAt: '2026-12-25T15:00:00Z', editIntakeId: 'estimate-e1',
    menu: { customerId: 'c1', customerName: 'Dana Sample', customerPhone: '+19415550131', address: '1 Main St', followedUp: false, source: 'manual', expiresAt: '2099-01-01T00:00:00Z', canWin: false },
  };
  const items = async (row) => {
    adminFetch.mockImplementation(async (path) => (path.endsWith('/mine') ? [row] : { success: true, warnings: [], message: null }));
    show();
    fireEvent.click(await screen.findByRole('button', { name: 'More for Dana Sample' }));
    return within(await screen.findByRole('dialog')).getAllByRole('button').map((button) => button.textContent).filter(Boolean);
  };
  const writes = () => adminFetch.mock.calls.filter(([, options]) => options?.method).map(([path, options]) => [options.method, path]);

  it('offers what a sent estimate can take, and Mark won only to someone who handles billing', async () => {
    expect(await items(SENT)).toEqual(['Follow up', 'Extend estimate', 'Copy', 'Lost']);
    cleanup();
    expect(await items({ ...SENT, menu: { ...SENT.menu, canWin: true } })).toEqual(['Follow up', 'Extend estimate', 'Mark won', 'Copy', 'Lost']);
  });

  it('drops Follow up once a person has followed up', async () => {
    expect(await items({ ...SENT, menu: { ...SENT.menu, followedUp: true } })).toEqual(['Extend estimate', 'Copy', 'Lost']);
  });

  it('deletes a draft only after the question is answered', async () => {
    expect(await items({ ...SENT, status: 'draft', sentAt: null })).toEqual(['Delete draft']);
    fireEvent.click(screen.getByRole('button', { name: 'Delete draft' }));
    expect(writes()).toEqual([]);
    fireEvent.click(await screen.findByRole('button', { name: 'Delete draft' }));
    await waitFor(() => expect(writes()).toEqual([['DELETE', '/admin/estimates/e1']]));
  });

  it('marks won after the question, which says a new plan sends its welcome email', async () => {
    await items({ ...SENT, menu: { ...SENT.menu, canWin: true } });
    fireEvent.click(screen.getByRole('button', { name: 'Mark won' }));
    expect(await screen.findByText(/A new plan sends its welcome email/)).toBeInTheDocument();
    expect(writes()).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: 'Mark won' }));
    await waitFor(() => expect(writes()).toEqual([['POST', '/admin/estimates/e1/mark-accepted']]));
    // The price on the screen goes with it, so a price changed since is not won.
    expect(JSON.parse(adminFetch.mock.calls.find(([path]) => path.endsWith('/mark-accepted'))[1].body)).toEqual({ monthlyTotal: SENT.monthlyTotal, oneTimeTotal: SENT.oneTimeTotal });
  });

  it('says when an extension reached the customer neither way', async () => {
    await items(SENT);
    adminFetch.mockImplementation(async (path) => (path.endsWith('/mine') ? [SENT] : { success: true, sms: { sent: false, reason: 'silent' }, email: { sent: false, reason: 'no_email' } }));
    fireEvent.click(screen.getByRole('button', { name: 'Extend estimate' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Extend +7d & send' }));
    expect(await screen.findByText('Extended. No text or email is confirmed as sent.')).toBeInTheDocument();
  });

  it('holds back what the office holds back', async () => {
    const menu = { ...SENT.menu, canWin: true, extendEligible: false, riskTypeNeedsReview: true, repricePending: true };
    expect(await items({ ...SENT, menu })).toEqual(['Follow up', 'Copy']);
  });

  it('has no menu for any other estimate', async () => {
    adminFetch.mockResolvedValue([{ ...ROW, menu: null }]);
    show();
    await screen.findByText('Dana Sample');
    expect(screen.queryByRole('button', { name: /^More for/ })).toBeNull();
  });
});
