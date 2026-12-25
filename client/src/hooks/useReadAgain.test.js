// @vitest-environment jsdom
import { useEffect } from 'react';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { adminFetch } from '../lib/adminFetch';
import useReadAgain from './useReadAgain';
import useStaffDocumentsAvailable from './useStaffDocumentsAvailable';
import useTechScoreboardAvailability from './useTechScoreboardAvailability';
import useTechEstimateSetup from '../components/tech/useTechEstimates';

vi.mock('../lib/adminFetch', () => ({ adminFetch: vi.fn() }));
beforeEach(() => { vi.useFakeTimers(); vi.stubGlobal('fetch', adminFetch); });
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

const wait = (seconds) => act(() => vi.advanceTimersByTimeAsync(seconds * 1000));
const open = async (read) => {
  renderHook(() => {
    const [round, failed] = useReadAgain();
    useEffect(() => { read().catch(failed); }, [round, failed]);
  });
  await wait(0);
};
const NO_ANSWER = new TypeError('No answer from Waves.');

it.each([['no answer', NO_ANSWER], ['a server fault', Object.assign(new Error('Bad gateway'), { status: 502 })]])('after %s it reads every 30 seconds until it is answered', async (_, err) => {
  const read = vi.fn().mockRejectedValueOnce(err).mockRejectedValueOnce(err).mockResolvedValue({});
  await open(read);
  await wait(29);
  expect(read).toHaveBeenCalledTimes(1);
  await wait(1);
  expect(read).toHaveBeenCalledTimes(2);
  await wait(30);
  expect(read).toHaveBeenCalledTimes(3);
  await wait(300);
  expect(read).toHaveBeenCalledTimes(3);
});

it('reads at once when the signal is back', async () => {
  const read = vi.fn().mockRejectedValueOnce(NO_ANSWER).mockResolvedValue({});
  await open(read);
  act(() => { window.dispatchEvent(new Event('online')); });
  expect(read).toHaveBeenCalledTimes(2);
});

it('takes a refusal for an answer', async () => {
  const read = vi.fn().mockRejectedValue(Object.assign(new Error('Not found'), { status: 404 }));
  await open(read);
  await wait(300);
  expect(read).toHaveBeenCalledTimes(1);
});

it.each([
  ['Documents', useStaffDocumentsAvailable, false, true],
  ['Scoreboard', useTechScoreboardAvailability, { status: 'error' }, { status: 'ready' }],
  ['Estimate', useTechEstimateSetup, null, expect.objectContaining({ services: ['pest'] })],
])('%s is off after a server fault until the next read, and stays off after a refusal', async (_, useAvailable, off, on) => {
  const answer = (status) => ({ ok: status === 200, status, json: async () => ({ available: true, enabled: true, services: ['pest'] }) });
  adminFetch.mockReset().mockResolvedValueOnce(answer(503)).mockResolvedValueOnce(answer(200));
  const { result } = renderHook(() => useAvailable());
  await wait(0);
  expect(result.current).toEqual(off);
  await wait(30);
  expect(result.current).toEqual(on);
  adminFetch.mockReset().mockResolvedValue(answer(403));
  renderHook(() => useAvailable());
  await wait(300);
  expect(adminFetch).toHaveBeenCalledTimes(1);
});
