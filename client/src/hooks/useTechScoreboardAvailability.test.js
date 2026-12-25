// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { adminFetch } from '../lib/adminFetch';
import useTechScoreboardAvailability from './useTechScoreboardAvailability';

vi.mock('../lib/adminFetch', () => ({ adminFetch: vi.fn() }));
afterEach(cleanup);

// Anything but `ready` hides the Scoreboard tab.
it.each([
  ['ready', { ok: true, body: { available: true } }],
  ['off', { ok: true, body: { available: false } }],
  ['off', { ok: true, body: {} }],
  ['error', { ok: false, body: { available: true } }],
])('is %s for %j', async (status, { ok, body }) => {
  adminFetch.mockReset().mockResolvedValue({ ok, json: async () => body });
  const { result } = renderHook(() => useTechScoreboardAvailability());
  expect(result.current.status).toBe('loading');
  await waitFor(() => expect(result.current.status).toBe(status));
  expect(adminFetch.mock.calls.map(([path]) => path)).toEqual(['/tech/rewards-scoreboard/availability']);
});

it('is an error on a lost connection until the signal is back, and asks nothing where it is not wanted', async () => {
  adminFetch.mockReset().mockRejectedValueOnce(new TypeError('Failed to fetch')).mockResolvedValue({ ok: true, json: async () => ({ available: true }) });
  const { result } = renderHook(() => useTechScoreboardAvailability());
  await waitFor(() => expect(result.current.status).toBe('error'));
  act(() => { window.dispatchEvent(new Event('online')); });
  await waitFor(() => expect(result.current.status).toBe('ready'));
  adminFetch.mockReset();
  renderHook(() => useTechScoreboardAvailability(false));
  expect(adminFetch).not.toHaveBeenCalled();
});
