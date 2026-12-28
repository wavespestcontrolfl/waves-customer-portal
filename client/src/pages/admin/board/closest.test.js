// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const adminFetch = vi.hoisted(() => vi.fn());
vi.mock('../../../utils/admin-fetch', () => ({ adminFetch }));

import { useClosest } from './closest';

const routes = [{ tech: { id: 't1' }, name: 'Ann' }];
const job = (id, technician = null, status = 'confirmed') => ({ id, technician_id: technician, status, window_start: '14:00' });
const closest = async (jobs) => {
  const hook = renderHook((props) => useClosest(props.jobs, props.routes || routes), { initialProps: { jobs } });
  await act(async () => {});
  return hook;
};

beforeEach(() => adminFetch.mockReset());
afterEach(cleanup);

it('names who would take each service of a stop and the driving it adds, and nobody where that is not known', async () => {
  adminFetch.mockResolvedValue({ visits: [
    { visitIds: ['a', 'b'], suggestedId: 't1', addedMinutes: 9 }, { visitIds: ['c'], suggestedId: 't1', addedMinutes: null }, { visitIds: ['d'], suggestedId: null, addedMinutes: null },
  ] });
  const { result, rerender } = await closest([job('a'), job('b'), job('c'), job('d')]);
  expect(result.current).toEqual({ a: 'Ann, 9 min more', b: 'Ann, 9 min more', c: 'Ann', d: undefined });
  expect(adminFetch.mock.calls).toEqual([['/admin/schedule/unassigned?today=true']]);
  rerender({ jobs: [job('a'), job('b', 't1'), job('c'), job('d')] });
  await act(async () => {});
  expect(adminFetch).toHaveBeenCalledTimes(2);
});

it('asks nothing while every visit has someone', async () => {
  const { result } = await closest([job('a', 't1'), job('b', null, 'completed')]);
  expect([result.current, adminFetch.mock.calls]).toEqual([{}, []]);
});

it('no longer names someone who is out, and asks again who else could', async () => {
  adminFetch.mockResolvedValueOnce({ visits: [{ visitIds: ['a'], suggestedId: 't1', addedMinutes: 9 }] }).mockRejectedValueOnce(new Error('down'));
  const { result, rerender } = await closest([job('a')]);
  expect(result.current).toEqual({ a: 'Ann, 9 min more' });
  rerender({ jobs: [job('a')], routes: [{ tech: { id: 't1', out_today: true }, name: 'Ann' }] });
  await act(async () => {});
  expect(adminFetch).toHaveBeenCalledTimes(2);
  expect(result.current).toEqual({ a: undefined });
});
