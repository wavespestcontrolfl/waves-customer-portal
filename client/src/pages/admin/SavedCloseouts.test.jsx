// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

const saved = vi.hoisted(() => ({ value: null }));
vi.mock('../../hooks/useSavedFastCompletions', async (original) => ({ ...(await original()), default: () => saved.value }));
const adminFetch = vi.hoisted(() => vi.fn(async () => ({ services: [] })));
vi.mock('../../utils/admin-fetch', () => ({ adminFetch }));
import SavedCloseouts from './SavedCloseouts';

const STORED = Date.parse('2026-12-25T20:10:00Z');
const day = [{ id: 'v1', customerName: 'Dana Sample', serviceType: 'Pest Control' }];
const hold = (attempts, more = {}) => {
  saved.value = { attempts: new Map(attempts.map((a) => [a.serviceId, a])), readNotice: '', rescanIfUnread: vi.fn(), resolveTap: vi.fn(async () => ({ kind: 'report' })), ...more };
};
const show = (props = {}) => { const onOpen = vi.fn(); render(<SavedCloseouts operatorId="t1" services={day} sheetOpen={false} onOpen={onOpen} {...props} />); return onOpen; };
afterEach(() => { cleanup(); adminFetch.mockClear(); });

it('shows nothing when nothing waits, or while a closeout is open', () => {
  hold([]);
  show();
  hold([{ serviceId: 'v1', storedAt: STORED }]);
  show({ sheetOpen: true });
  expect(screen.queryByText('Closeouts not sent')).toBeNull();
});

it('opens a closeout of the day in the sheet it was made in', async () => {
  hold([{ serviceId: 'v1', storedAt: STORED }]);
  const onOpen = show();
  expect(screen.getByRole('listitem')).toHaveTextContent('Dana SamplePest ControlDec 25, 3:10 PM');
  fireEvent.click(screen.getByRole('button', { name: 'Open Dana Sample' }));
  await waitFor(() => expect(onOpen).toHaveBeenCalledWith(day[0], 'report'));
});

it('names the customer and service of a visit that is not on this day, never its products', async () => {
  adminFetch.mockResolvedValueOnce({ services: [{ id: 'gone', customerName: 'Lee Example', serviceType: 'Pest Re-Service' }] });
  hold([{ serviceId: 'v1', storedAt: STORED }, { serviceId: 'gone', summary: 'Taurus SC', storedAt: STORED }]);
  const onOpen = show();
  fireEvent.click(await screen.findByRole('button', { name: 'Open Lee Example' }));
  expect(screen.getAllByRole('listitem')[1]).toHaveTextContent('Lee ExamplePest Re-ServiceDec 25, 3:10 PM');
  expect(adminFetch).toHaveBeenCalledTimes(1);
  expect(adminFetch.mock.calls[0][0]).toContain('?ids=gone&');
  await waitFor(() => expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ id: 'gone', fastCompletionRecoveryOnly: true }), 'report'));
});

it('still lists and opens one whose visit cannot be read', async () => {
  adminFetch.mockRejectedValueOnce(new Error('offline'));
  hold([{ serviceId: 'gone', summary: 'Taurus SC', storedAt: STORED }]);
  const onOpen = show();
  expect(screen.queryByText(/Taurus/)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Open Closeout' }));
  await waitFor(() => expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ id: 'gone' }), 'report'));
});

it('opens nothing when the phone cannot read it, and says so', async () => {
  hold([{ serviceId: 'v1', storedAt: STORED }], { resolveTap: vi.fn(async () => null), readNotice: 'Could not read it.' });
  const onOpen = show();
  fireEvent.click(screen.getByRole('button', { name: 'Open Dana Sample' }));
  await waitFor(() => expect(saved.value.resolveTap).toHaveBeenCalled());
  expect(onOpen).not.toHaveBeenCalled();
  expect(screen.getByText('Could not read it.')).toBeInTheDocument();
});
