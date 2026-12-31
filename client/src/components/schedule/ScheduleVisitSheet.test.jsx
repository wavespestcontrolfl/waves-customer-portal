// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';
import { adminFetch } from '../../utils/admin-fetch';
import { callViaBridge } from '../admin/CallBridgeLink';
import ScheduleVisitSheet from './ScheduleVisitSheet';

vi.mock('../../utils/admin-fetch', () => ({ adminFetch: vi.fn() }));
vi.mock('../admin/CallBridgeLink', () => ({ callViaBridge: vi.fn() }));
vi.mock('./MobileAppointmentDetailSheet', async () => {
  const { default: Header } = await vi.importActual('./ArrivalAlertHeader');
  return { default: ({ service, arrivalAlert, onSheetMove, onMessage, beforeLeaving }) => <div>Details {service.id}{beforeLeaving && <i>Finishing waits</i>}{onMessage && <i>Sheet Message</i>}<Header arrivalAlert={arrivalAlert} canMoveHere onMoveHere={onSheetMove} /></div> };
});

const today = '2026-12-24';
vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-24T17:00:00Z') }); // noon in Florida
afterAll(() => vi.useRealTimers());
const visit = { id: 'v1', status: 'confirmed', scheduledDate: today, customerId: 'c1', customerName: 'Dana Sample', customerPhone: '+15555550101', address: '100 Sample Way, Bradenton, FL 34205', serviceType: 'Pest control', windowStart: '11:00', windowEnd: '12:00' };
const arrival = (o = {}) => ({ id: 'n1', type: 'follow_through_tracking', payload: { visit_id: 'v1', stage: 1, promised_window: { start_at: '2026-12-24T16:00:00Z', end_at: '2026-12-24T18:00:00Z' }, ...o } });
const fns = { onClose: vi.fn(), onMessage: vi.fn(), onEnRoute: vi.fn(), onArrivalClosed: vi.fn(), onSheetMove: vi.fn() };
const show = (props = {}) => render(<ScheduleVisitSheet service={visit} dayServices={[visit]} arrival={arrival()} {...fns} {...props} />);
afterEach(cleanup);
beforeEach(() => { vi.clearAllMocks(); adminFetch.mockResolvedValue({ canCall: true, line: { formatted: '(555) 555-0100' } }); });

it('starts with the alert: Map, En route, Message, Call, Move and an X that leaves the visit open', async () => {
  show();
  await screen.findByRole('button', { name: 'Call' });
  expect(screen.getAllByRole('button').map((b) => b.getAttribute('aria-label') || b.textContent)).toEqual(['Dismiss alert', 'Map', 'En route', 'Message', 'Call', 'Move']);
  expect(screen.getByText('Finishing waits')).toBeInTheDocument(); expect(screen.queryByText('Sheet Message')).toBeNull();
  expect(screen.getByText('Arrive by 1:00 PM')).toBeInTheDocument();
  const open = vi.spyOn(window, 'open').mockReturnValue(null);
  fireEvent.click(screen.getByRole('button', { name: 'Map' }));
  expect(open).toHaveBeenCalledWith(expect.stringContaining(encodeURIComponent(visit.address)), '_blank', 'noopener,noreferrer');
  fireEvent.click(screen.getByRole('button', { name: 'Move' })); expect(fns.onSheetMove).toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Message' })); expect(fns.onMessage).toHaveBeenCalledWith(visit);
  fireEvent.click(screen.getByRole('button', { name: 'En route' })); expect(fns.onEnRoute).toHaveBeenCalledWith(visit);
  fns.onClose.mockClear();
  fireEvent.click(screen.getByRole('button', { name: 'Dismiss alert' }));
  expect(adminFetch).toHaveBeenCalledWith('/tech/notifications/n1/dismiss', { method: 'POST' });
  expect(fns.onArrivalClosed).toHaveBeenCalled(); expect(fns.onClose).not.toHaveBeenCalled();
  expect(screen.queryByRole('button', { name: 'Open full stop' })).toBeNull();
});

it.each([
  ['a visit already on site', { service: { ...visit, status: 'on_site' }, dayServices: [{ ...visit, status: 'on_site' }] }],
  ['another visit', { arrival: arrival({ visit_id: 'v2' }) }],
  ['no alert', { arrival: null }],
  ['a saved copy of the day', { offlineSnapshotAt: '2026-12-24T12:00:00Z' }],
])('shows plain details for %s', async (_name, props) => {
  show(props);
  expect(screen.getByText(/Details v1/)).toBeInTheDocument();
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Dismiss alert' })).toBeNull());
  expect(screen.queryByText('Finishing waits')).toBeNull(); expect(screen.getByText('Sheet Message')).toBeInTheDocument();
});

it('calls the way the schedule row does: the office through its own phone, a technician through their Waves line', async () => {
  show({ adminActions: true });
  fireEvent.click(screen.getByRole('button', { name: 'Call' }));
  expect(callViaBridge).toHaveBeenCalledWith(visit.customerPhone, visit.customerName, undefined, visit.customerId);
  expect(adminFetch).not.toHaveBeenCalledWith('/tech/line');
  cleanup();
  callViaBridge.mockClear();
  show();
  fireEvent.click(screen.getByRole('button', { name: 'Call' }));
  await waitFor(() => expect(adminFetch).toHaveBeenCalledWith('/tech/line'));
  fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
  expect(callViaBridge).not.toHaveBeenCalled();
});

it('has no Call without a phone', () => {
  const noPhone = { ...visit, customerPhone: null };
  show({ service: noPhone, dayServices: [noPhone] });
  expect(screen.getByRole('button', { name: 'Map' })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Call' })).toBeNull();
});

it('shows the drive when it is known', () => {
  const drive = (driveMinutes) => ({ ...arrival(), visits: [{ id: 'v1', driveMinutes }] });
  show({ arrival: drive(12) });
  expect(screen.getByText('Arrive by 1:00 PM · 12 min drive')).toBeInTheDocument();
  cleanup();
  show({ arrival: drive(undefined) });
  expect(screen.getByText('Arrive by 1:00 PM')).toBeInTheDocument();
});
