// @vitest-environment jsdom
import { useState } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, renderHook, waitFor } from '@testing-library/react';
import { useHomeMinutes } from './useHomeMinutes';

const CHECK = { id: 'svc-t', name: 'Termite Bait Station Service', duration: 60 };
const PEST = { id: 'svc-p', name: 'Quarterly Pest Control', duration: 30 };
const QUOTED = { ...CHECK, sourceEstimateId: 'est-1', duration: 120 };

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function book(lines, home, answer = (url) => ({ minutes: url.includes('propertyId=big') ? 80 : 60 })) {
  const asked = [];
  vi.stubGlobal('fetch', vi.fn(async (url) => { asked.push(String(url)); return { ok: answer(url) !== null, status: 200, json: async () => answer(url) }; }));
  const view = renderHook(({ customerId, propertyId }) => {
    const [services, setServices] = useState(lines);
    useHomeMinutes(services, setServices, customerId && { id: customerId }, propertyId && { id: propertyId });
    return services.map((line) => line.duration);
  }, { initialProps: home });
  return { asked, view };
}

it('a termite check takes the minutes of the home, and again at the next home', async () => {
  const { asked, view } = book([CHECK, PEST, QUOTED], { customerId: 'c1', propertyId: 'big' });
  await waitFor(() => expect(view.result.current).toEqual([80, 30, 120]));
  expect(asked).toHaveLength(1);
  view.rerender({ customerId: 'c1', propertyId: 'small' });
  await waitFor(() => expect(view.result.current).toEqual([60, 30, 120]));
});

it('asks nothing with no customer or no termite check, and keeps the length when the answer fails', async () => {
  expect(book([CHECK], {}).asked).toEqual([]);
  expect(book([PEST, QUOTED], { customerId: 'c1' }).asked).toEqual([]);
  const { asked, view } = book([CHECK], { customerId: 'c1' }, () => null);
  await waitFor(() => expect(asked).toHaveLength(1));
  expect(view.result.current).toEqual([60]);
});
