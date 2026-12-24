// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';
import { adminFetch } from '../../utils/admin-fetch';
import ScheduleVisitSheet from './ScheduleVisitSheet';

vi.mock('../../utils/admin-fetch', () => ({ adminFetch: vi.fn() }));
vi.mock('./MobileAppointmentDetailSheet', async () => {
  const { default: Header } = await vi.importActual('./ArrivalAlertHeader');
  return { default: ({ service, arrivalAlert, onSheetMove }) => <div>Details {service.id}<Header arrivalAlert={arrivalAlert} canMoveHere onMoveHere={onSheetMove} /></div> };
});

const today = '2026-12-24';
vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-24T17:00:00Z') }); // noon in Florida
afterAll(() => vi.useRealTimers());
const visit = { id: 'v1', status: 'confirmed', scheduledDate: today, customerId: 'c1', customerName: 'Dana Sample', customerPhone: '+15555550101', serviceType: 'Pest control', windowStart: '11:00', windowEnd: '12:00' };
const arrival = (o = {}) => ({ id: 'n1', type: 'follow_through_tracking', payload: { visit_id: 'v1', stage: 1, promised_window: { start_at: '2026-12-24T16:00:00Z', end_at: '2026-12-24T18:00:00Z' }, ...o } });
const fns = { onClose: vi.fn(), onMessage: vi.fn(), onEnRoute: vi.fn(), onArrivalClosed: vi.fn(), onSheetMove: vi.fn() };
const show = (props = {}) => render(<ScheduleVisitSheet service={visit} dayServices={[visit]} arrival={arrival()} {...fns} {...props} />);
afterEach(cleanup);
beforeEach(() => { vi.clearAllMocks(); adminFetch.mockResolvedValue({ canCall: true, line: { formatted: '(555) 555-0100' } }); });

it('starts with the alert: Move, Message, Call, En route and Got it', async () => {
  show();
  await screen.findByRole('button', { name: 'Call' });
  fireEvent.click(screen.getByRole('button', { name: 'Move' })); expect(fns.onSheetMove).toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Message' })); expect(fns.onMessage).toHaveBeenCalledWith(visit);
  fireEvent.click(screen.getByRole('button', { name: 'En route' })); expect(fns.onEnRoute).toHaveBeenCalledWith(visit);
  fireEvent.click(screen.getByRole('button', { name: 'Got it' }));
  expect(adminFetch).toHaveBeenCalledWith('/tech/notifications/n1/dismiss', { method: 'POST' });
  expect(fns.onArrivalClosed).toHaveBeenCalled();
  expect(screen.queryByRole('button', { name: 'Open full stop' })).toBeNull();
});

it.each([
  ['a visit already on site', { service: { ...visit, status: 'on_site' }, dayServices: [{ ...visit, status: 'on_site' }] }],
  ['another visit', { arrival: arrival({ visit_id: 'v2' }) }],
  ['no alert', { arrival: null }],
  ['a saved copy of the day', { offlineSnapshotAt: '2026-12-24T12:00:00Z' }],
])('shows plain details for %s', async (_name, props) => {
  show(props);
  expect(screen.getByText('Details v1')).toBeInTheDocument();
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Got it' })).toBeNull());
});
