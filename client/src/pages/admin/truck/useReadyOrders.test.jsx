// @vitest-environment jsdom
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { adminFetch } from '../../../utils/admin-fetch';
import useReadyOrders from './useReadyOrders';

vi.mock('../../../utils/admin-fetch', () => ({ adminFetch: vi.fn() }));
afterEach(() => vi.clearAllMocks());

it('reads how many are ready at once and again when the Truck tab opens; a read that failed keeps the number', async () => {
  adminFetch.mockResolvedValueOnce({ count: 2 }).mockRejectedValueOnce(new Error('No connection.')).mockResolvedValueOnce({ count: 0 });
  const { result, rerender } = renderHook((props) => useReadyOrders(props), { initialProps: { open: false } });
  await waitFor(() => expect(result.current.count).toBe(2));
  await act(async () => rerender({ open: true }));
  expect(result.current.count).toBe(2);
  await act(() => result.current.refresh());
  expect(result.current.count).toBe(0);
  expect(adminFetch.mock.calls.map(([path]) => path)).toEqual(Array(3).fill('/tech/truck-day/ready'));
});

it('an answer from before the tap does not bring the number back', async () => {
  let late;
  adminFetch.mockReturnValueOnce(new Promise((resolve) => { late = resolve; })).mockResolvedValueOnce({ count: 0 });
  const { result } = renderHook(() => useReadyOrders({ open: true }));
  await act(() => result.current.refresh());
  await act(async () => late({ count: 1 }));
  expect(result.current.count).toBe(0);
});
