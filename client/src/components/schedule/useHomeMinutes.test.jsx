// @vitest-environment jsdom
import { useState } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { useHomeMinutes } from './useHomeMinutes';

const CHECK = { id: 'svc-t', name: 'Termite Bait Station Service', duration: 60, default_duration_minutes: 60 };
const YEARLY = { id: 'svc-y', name: 'Annual Termite Active Bait Station Service', duration: 60 };
const TRENCH = { id: 'svc-r', name: 'Termite Trenching Service', duration: 270 };
const SETUP = { id: 'svc-s', name: 'Termite Bait Station Installation', duration: 90 };
const QUOTED = { ...CHECK, sourceEstimateId: 'est-1', duration: 120 };

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function book(lines, home, ok = () => true) {
  const asked = [];
  vi.stubGlobal('fetch', vi.fn(async (url) => {
    const query = new URL(String(url), 'http://x').searchParams;
    asked.push(query.get('ids'));
    const length = query.get('propertyId') === 'big' ? 80 : 60;
    return { ok: ok(query), status: 200, json: async () => ({ minutes: Object.fromEntries(query.get('ids').split(',').map((id) => [id, length])) }) };
  }));
  const view = renderHook(({ customerId, propertyId }) => {
    const [services, setServices] = useState(lines);
    const pending = useHomeMinutes(services, setServices, customerId && { id: customerId }, propertyId && { id: propertyId });
    return { pending, lengths: services.map((line) => line.duration), add: (line) => setServices((all) => [...all, line]) };
  }, { initialProps: home });
  return { asked, view };
}

it('asks once for every termite check, leaves the rest, and asks again at the next home', async () => {
  const { asked, view } = book([CHECK, YEARLY, TRENCH, SETUP, QUOTED], { customerId: 'c1', propertyId: 'big' });
  await waitFor(() => expect(view.result.current.lengths).toEqual([80, 80, 270, 90, 120]));
  expect(asked).toEqual(['svc-t,svc-y']);
  view.rerender({ customerId: 'c1', propertyId: 'small' });
  await waitFor(() => expect(view.result.current.lengths).toEqual([60, 60, 270, 90, 120]));
  expect(asked).toHaveLength(2);
});

it('a check added later does not ask again for the first', async () => {
  const { asked, view } = book([CHECK], { customerId: 'c1', propertyId: 'big' });
  await waitFor(() => expect(view.result.current.lengths).toEqual([80]));
  act(() => view.result.current.add(YEARLY));
  await waitFor(() => expect(view.result.current.lengths).toEqual([80, 80]));
  expect(asked).toEqual(['svc-t', 'svc-y']);
});

it('asks nothing with no customer or no check', () => {
  for (const { asked, view } of [book([CHECK], {}), book([TRENCH, SETUP, QUOTED], { customerId: 'c1' })]) {
    expect(asked).toEqual([]);
    expect(view.result.current.pending).toBe(false);
  }
});

it('booking waits for the length, and a failed read gives the length in Services, never the last home\'s', async () => {
  const { view } = book([CHECK], { customerId: 'c1', propertyId: 'big' }, (query) => query.get('propertyId') === 'big');
  expect(view.result.current.pending).toBe(true);
  await waitFor(() => expect(view.result.current).toMatchObject({ pending: false, lengths: [80] }));
  view.rerender({ customerId: 'c1', propertyId: 'small' });
  expect(view.result.current.pending).toBe(true);
  await waitFor(() => expect(view.result.current).toMatchObject({ pending: false, lengths: [60] }));
});

it('an answer with no length in it gives the length in Services', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => ({}) })));
  const view = renderHook(() => {
    const [services, setServices] = useState([{ ...CHECK, duration: 80 }]);
    return [useHomeMinutes(services, setServices, { id: 'c1' }), services[0].duration];
  });
  await waitFor(() => expect(view.result.current).toEqual([false, 60]));
});
