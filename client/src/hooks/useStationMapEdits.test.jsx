// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { expect, test, vi } from 'vitest';
import { stationMapOf } from '../components/tech/FastCompleteStations';
import useStationMapEdits from './useStationMapEdits';

const registry = { state: 'ready', stations: [], nextNumber: 1, cap: 80, image: { width: 640, height: 340, center: { lat: 27.4, lng: -82.5 }, zoom: 20 } };
const tapped = (map) => stationMapOf({ active: true, planned: false, byHand: false, marks: { statuses: {} }, state: 'ready', pinned: [], map }).stationsTapped;

test.each([
  ['saved', async () => ({}), true],
  ['not saved, its edits still there', async () => { throw new Error('offline'); }, true],
])('a station put on the map counts as work on the visit once it is %s', async (_, reply, expected) => {
  const request = vi.fn(reply);
  const { result } = renderHook(() => useStationMapEdits({ serviceId: 'v1', request, program: 'rodent', registry, onRosterChanged: () => {}, onMoved: () => {}, inPage: true }));
  expect(tapped(result.current)).toBe(false);
  act(() => result.current.add({ cx: 0.4, cy: 0.5 }));
  await act(() => result.current.save());
  expect(request).toHaveBeenCalledTimes(1);
  expect(tapped(result.current)).toBe(expected);
});
