// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { etDateString } from '../../lib/timezone';

const socket = vi.hoisted(() => ({ on: vi.fn(), off: vi.fn(), disconnect: vi.fn() }));
const io = vi.hoisted(() => vi.fn());
vi.mock('socket.io-client', () => ({ io }));
vi.mock('../../lib/adminAuth', async (original) => ({ ...(await original()), getAdminAuthToken: () => 'token', bindStaffSocketTokenExpiry: () => () => {} }));
import { useCurrentGlassesVisit } from '../../hooks/useGlassesStopPhotos';
import useLiveRoute from './useLiveRoute';

const today = etDateString();
const visit = (id, more) => ({ id, technicianId: 't1', customerId: id, customerName: id, address: `${id} St`, status: 'confirmed', ...more });
const use = (props) => {
  const at = { data: { date: today }, services: [visit('mine', { status: 'on_site' })], loading: false, error: null, staffId: 't1', onChange: vi.fn(), ...props };
  return { ...at, ...renderHook((now) => { useLiveRoute({ ...at, ...now }); return useCurrentGlassesVisit(); }) };
};
beforeEach(() => { vi.clearAllMocks(); io.mockReturnValue(socket); });
afterEach(cleanup);

it('reads the day again when a visit changes elsewhere, and when the person comes back', () => {
  const { onChange, unmount } = use();
  const [event, changed] = socket.on.mock.calls[0];
  expect(event).toBe('dispatch:job_update');
  act(() => changed({}));
  expect(onChange).toHaveBeenCalledTimes(1);
  act(() => { document.dispatchEvent(new Event('visibilitychange')); });
  expect(onChange).toHaveBeenCalledTimes(2);
  unmount();
  expect(socket.disconnect).toHaveBeenCalledTimes(1);
});

it('names the stop the signed-in person is at, never someone else\'s', () => {
  const theirs = visit('theirs', { technicianId: 't2', status: 'on_site' });
  const { result, rerender } = use({ services: [theirs, visit('mine')] });
  expect(result.current).toBeNull();
  rerender({ services: [theirs, visit('mine', { status: 'on_site' })] });
  expect(result.current).toEqual({ id: 'mine', customerName: 'mine' });
});

it('keeps the stop and stays quiet while another day is on screen', () => {
  const { result, rerender } = use();
  rerender({ data: { date: '2020-01-02' }, services: [] });
  expect(result.current).toEqual({ id: 'mine', customerName: 'mine' });
  expect(socket.disconnect).toHaveBeenCalledTimes(1);
});
