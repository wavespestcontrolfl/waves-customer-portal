// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const adminFetch = vi.hoisted(() => vi.fn());
vi.mock('../../../utils/admin-fetch', () => ({ adminFetch }));

import { useStormWarnings } from './stormWarnings';

const AREA = [{ lat: 27.5, lng: -82.5 }];
const warning = (event, ends, areas = [AREA]) => ({ id: `${event}${ends}`, event, ends, areas });
const shown = async (warnings) => {
  adminFetch.mockResolvedValue({ warnings });
  const { result } = renderHook(() => useStormWarnings());
  await act(async () => {});
  return result;
};

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date('2026-12-24T21:20:00Z')); adminFetch.mockReset(); });
afterEach(() => { cleanup(); vi.useRealTimers(); });

it('says each warning once with its end, and the day when that is not today', async () => {
  const same = '2026-12-24T16:45:00-05:00';
  const result = await shown([warning('Tornado Warning', null), warning('Severe Thunderstorm Warning', same), warning('Severe Thunderstorm Warning', same, [AREA, AREA]), warning('Hurricane Warning', '2026-12-26T08:00:00-05:00')]);
  expect(result.current.lines).toEqual(['Tornado warning', 'Severe thunderstorm warning until 4:45 PM', 'Hurricane warning until Saturday 8:00 AM']);
  expect(result.current.areas).toHaveLength(5);
});

it('one that ended goes, also when the next read fails, and the failure is said', async () => {
  const result = await shown([warning('Tornado Warning', '2026-12-24T16:20:30-05:00')]);
  expect(result.current.lines).toHaveLength(1);
  adminFetch.mockRejectedValue(new Error('offline'));
  await act(async () => { vi.advanceTimersByTime(60000); });
  expect(result.current).toMatchObject({ lines: [], areas: [], failed: true });
});
