// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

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
