// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import { useBestTimes, resetHintsGated, normalizeOpenTimes } from './useBestTimes';
import { etDateString } from '../../lib/timezone';

const addDays = (ymd, n) => {
  const d = new Date(`${ymd}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const listHour = { start_time: '10:00', end_time: '11:00', detour_minutes: 6, technician: { id: 'tech', name: 'Fixture Tech' }, rain_tier: 2 };
const listOf = (body) => ({
  slots: [],
  summary: {
    days: [{ date: body.dateFrom, status: 'open', hours: [listHour] }],
    open_times: { from: body.dateFrom, to: body.dateTo },
  },
});
function listFetch(answer = listOf) {
  return vi.fn(async (_url, init) => {
    const body = JSON.parse(init.body);
    return { ok: true, json: async () => answer(body) };
  });
}
const searches = (fetch) => fetch.mock.calls.map(([, init]) => JSON.parse(init.body));

beforeEach(() => { resetHintsGated(); });
afterEach(() => { vi.unstubAllGlobals(); });

it('enabled:false searches nothing — the edit form turns the hint off for a completed visit', async () => {
  const fetch = listFetch();
  vi.stubGlobal('fetch', fetch);
  const { result } = renderHook(() => useBestTimes({
    enabled: false, date: '2035-01-02', serviceId: 'fixture', technicianId: 'tech',
  }));
  await new Promise((resolve) => setTimeout(resolve, 400));
  expect(fetch).not.toHaveBeenCalled();
  expect(result.current).toMatchObject({ availability: null, checking: false });
});

it('a pending Service address travels as propertyId and a change re-runs the search (edit form)', async () => {
  const fetch = listFetch();
  vi.stubGlobal('fetch', fetch);
  const { rerender } = renderHook(
    (props) => useBestTimes({ date: addDays(etDateString(), 2), serviceId: 'fixture', technicianId: 'tech', ...props }),
    { initialProps: { propertyId: undefined } },
  );
  await waitFor(() => expect(fetch).toHaveBeenCalledOnce());
  expect('propertyId' in searches(fetch)[0]).toBe(false);
  rerender({ propertyId: 'prop-2' });
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
  expect(searches(fetch)[1]).toMatchObject({ propertyId: 'prop-2', serviceId: 'fixture' });
});

it('durationEdit rides only when the caller saves the duration (edit form); a move sends none', async () => {
  const fetch = listFetch();
  vi.stubGlobal('fetch', fetch);
  const { rerender } = renderHook(
    (props) => useBestTimes({ date: addDays(etDateString(), 2), serviceId: 'fixture', technicianId: 'tech', arrivalWindows: true, durationMinutes: 60, ...props }),
    { initialProps: { durationEdit: undefined } },
  );
  await waitFor(() => expect(fetch).toHaveBeenCalledOnce());
  expect('durationEdit' in searches(fetch)[0]).toBe(false);
  rerender({ durationEdit: true });
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
  expect(searches(fetch)[1]).toMatchObject({ durationEdit: true, durationMinutes: 60 });
});

it('passes a last-resort day through, and a closed day stays closed', async () => {
  const today = etDateString();
  const hours = [{ start_time: '10:00', end_time: '11:00', detour_minutes: 12, technician: { id: 'tech', name: 'A' } }];
  const fetch = listFetch((body) => ({
    slots: [],
    summary: {
      open_times: { from: body.dateFrom, to: body.dateTo },
      days: [
        { date: '2035-01-07', status: 'open', last_resort: true, hours },
        { date: '2035-01-08', status: 'open', closed: true, hours },
        { date: '2035-01-09', status: 'open', last_resort: false, hours },
      ],
    },
  }));
  vi.stubGlobal('fetch', fetch);
  const { result } = renderHook(() => useBestTimes({
    date: addDays(today, 3), serviceId: 'fixture', technicianId: 'tech',
  }));
  await waitFor(() => expect(result.current.availability?.openTimes?.from).toBe(today));
  const [sunday, closed, plain] = result.current.availability.days;
  expect(sunday).toMatchObject({ date: '2035-01-07', last_resort: true });
  expect(sunday.closed).toBeUndefined();
  expect(closed.closed).toBe(true);
  expect(plain.last_resort).toBeUndefined();
});

it('sends the booking\'s services and catalog keys for rain ranking', async () => {
  const today = etDateString();
  const fetch = listFetch();
  vi.stubGlobal('fetch', fetch);
  const { result } = renderHook(() => useBestTimes({
    date: addDays(today, 2), serviceId: 'fixture', technicianId: 'tech',
    serviceTypes: ['General Pest Control', 'WDO Inspection'],
    serviceKeys: ['pest_general_quarterly', ''],
  }));
  await waitFor(() => expect(result.current.availability?.openTimes?.from).toBe(today));
  expect(searches(fetch)[0]).toMatchObject({
    serviceTypes: ['General Pest Control', 'WDO Inspection'],
    serviceKeys: ['pest_general_quarterly', ''],
  });
});

it('an answer with no open_times summary shows no box', async () => {
  const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ slots: [] }) });
  vi.stubGlobal('fetch', fetch);
  const { result } = renderHook(() => useBestTimes({ date: addDays(etDateString(), 2), serviceId: 'fixture', technicianId: 'tech' }));
  await waitFor(() => expect(result.current.checking).toBe(false));
  expect(result.current.availability).toBeNull();
  expect(fetch).toHaveBeenCalledOnce();
  expect(searches(fetch)[0]).toMatchObject({ hint: true, summary: true, openTimes: true });
});

it('hints gated altogether (kill switch): one request, then none for the cooldown', async () => {
  const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ gated: true, slots: [] }) });
  vi.stubGlobal('fetch', fetch);
  const props = { serviceId: 'fixture', technicianId: 'tech' };
  const { result, rerender } = renderHook((p) => useBestTimes(p), { initialProps: { ...props, date: addDays(etDateString(), 2) } });
  await waitFor(() => expect(result.current.checking).toBe(false));
  expect(fetch).toHaveBeenCalledOnce();
  rerender({ ...props, date: addDays(etDateString(), 3), technicianId: 'tech-2' });
  await new Promise((r) => { setTimeout(r, 400); });
  expect(fetch).toHaveBeenCalledOnce();
  expect(result.current.availability).toBeNull();
  expect(result.current.gated).toBe(true);
});

it('a failed search shows no box and the next input change asks again', async () => {
  let call = 0;
  const fetch = vi.fn().mockImplementation(async (_url, init) => {
    call += 1;
    const body = JSON.parse(init.body);
    return call === 1 ? { ok: false, json: async () => ({ error: 'boom' }) } : { ok: true, json: async () => listOf(body) };
  });
  vi.stubGlobal('fetch', fetch);
  const props = { serviceId: 'fixture', date: addDays(etDateString(), 2) };
  const { result, rerender } = renderHook((p) => useBestTimes(p), { initialProps: { ...props, technicianId: 'tech' } });
  await waitFor(() => expect(result.current.checking).toBe(false));
  expect(result.current.availability).toBeNull();
  expect(result.current.gated).toBe(false);
  rerender({ ...props, technicianId: 'tech-2' });
  await waitFor(() => expect(result.current.availability?.openTimes?.from).toBeTruthy());
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('a re-check for the same visit holds the last list as stale instead of clearing it', async () => {
  const today = etDateString();
  let release;
  const fetch = vi.fn()
    .mockImplementationOnce(async (_url, init) => ({ ok: true, json: async () => listOf(JSON.parse(init.body)) }))
    .mockImplementationOnce((_url, init) => new Promise((resolve) => {
      const body = JSON.parse(init.body);
      release = () => resolve({ ok: true, json: async () => listOf(body) });
    }));
  vi.stubGlobal('fetch', fetch);
  const props = { date: addDays(today, 2), serviceId: 'fixture' };
  const { result, rerender } = renderHook((p) => useBestTimes(p), { initialProps: { ...props, technicianId: 'tech' } });
  await waitFor(() => expect(result.current.availability?.openTimes?.from).toBeTruthy());
  expect(result.current.availability.stale).toBeUndefined();
  rerender({ ...props, technicianId: 'tech-2' });
  expect(result.current.availability).toMatchObject({ stale: true });
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
  release();
  await waitFor(() => expect(result.current.availability.stale).toBeUndefined());
  // A different visit never inherits the previous one's days.
  rerender({ ...props, serviceId: 'other-fixture', technicianId: 'tech-2' });
  expect(result.current.availability?.days).toEqual([]);
});

it('the move choice on a shared stop rides the request, and changing it searches again', async () => {
  const fetch = listFetch();
  vi.stubGlobal('fetch', fetch);
  const { rerender } = renderHook(({ moveScope }) => useBestTimes({
    date: addDays(etDateString(), 2), serviceId: 'combo-fixture', technicianId: 'tech', arrivalWindows: true, moveScope,
  }), { initialProps: { moveScope: 'together' } });
  const scopes = () => searches(fetch).filter((body) => body.serviceId === 'combo-fixture').map((body) => body.moveScope);
  await waitFor(() => expect(scopes().length).toBeGreaterThan(0));
  expect([...new Set(scopes())]).toEqual(['together']);
  rerender({ moveScope: 'separate' });
  await waitFor(() => expect(scopes()).toContain('separate'));
});

it('open times: one search from today for four weeks on every route; a new date inside them searches nothing', async () => {
  const today = etDateString();
  const fetch = listFetch();
  vi.stubGlobal('fetch', fetch);
  const { result, rerender } = renderHook((props) => useBestTimes({
    serviceId: 'fixture', technicianId: 'tech', arrivalWindows: true, techPick: true, ...props,
  }), { initialProps: { date: addDays(today, 3) } });
  await waitFor(() => expect(result.current.availability?.openTimes?.from).toBe(today));
  const [body] = searches(fetch);
  expect(body).toMatchObject({ summary: true, openTimes: true, dateFrom: today, dateTo: addDays(today, 27), serviceId: 'fixture', hint: true });
  expect(body).not.toHaveProperty('pickedStart');
  expect(body).not.toHaveProperty('bestRows');
  expect(body).not.toHaveProperty('quickMove');
  expect(body).not.toHaveProperty('technicianId');
  expect(result.current.availability.days[0].hours[0]).toMatchObject({ start: '10:00', technicianName: 'Fixture Tech', rainTier: 2, detourMinutes: 6 });
  rerender({ date: addDays(today, 9) });
  await new Promise((resolve) => setTimeout(resolve, 400));
  expect(searches(fetch)).toHaveLength(1);
  expect(result.current.availability.stale).toBeUndefined();
});

it('open times: a screen that cannot change the technician lists that route only', async () => {
  const today = etDateString();
  const fetch = listFetch();
  vi.stubGlobal('fetch', fetch);
  const { result } = renderHook(() => useBestTimes({ date: addDays(today, 3), serviceId: 'fixture', technicianId: 'tech' }));
  await waitFor(() => expect(result.current.availability?.openTimes?.from).toBeTruthy());
  expect(searches(fetch)[0]).toMatchObject({ technicianId: 'tech', openTimes: true });
});

it('open times: a date past the four weeks asks for that one day, keeping the list', async () => {
  const today = etDateString();
  const far = addDays(today, 40);
  const fetch = listFetch();
  vi.stubGlobal('fetch', fetch);
  const { result, rerender } = renderHook((props) => useBestTimes({ serviceId: 'fixture', technicianId: 'tech', ...props }), {
    initialProps: { date: addDays(today, 3) },
  });
  await waitFor(() => expect(result.current.availability?.openTimes?.from).toBeTruthy());
  rerender({ date: far });
  await waitFor(() => expect(result.current.availability?.days.map((day) => day.date)).toEqual([today, far]));
  const sent = searches(fetch);
  expect(sent).toHaveLength(2);
  expect(sent[1]).toMatchObject({ dateFrom: far, dateTo: far, openTimes: true });
});

it('open times: a closed picker forgets its list, so reopening searches the schedule again', async () => {
  const today = etDateString();
  const fetch = listFetch();
  vi.stubGlobal('fetch', fetch);
  const { result, rerender } = renderHook((props) => useBestTimes({
    date: addDays(today, 3), serviceId: 'fixture', technicianId: 'tech', ...props,
  }), { initialProps: { enabled: true } });
  await waitFor(() => expect(result.current.availability?.openTimes?.from).toBeTruthy());
  rerender({ enabled: false });
  expect(result.current.availability).toBeNull();
  rerender({ enabled: true });
  await waitFor(() => expect(searches(fetch)).toHaveLength(2));
  await waitFor(() => expect(result.current.availability?.openTimes?.from).toBeTruthy());
});

it('open times: a far day whose lookup failed is marked unchecked, never shown as a day with no open times', async () => {
  const today = etDateString();
  const far = addDays(today, 40);
  const fetch = vi.fn(async (_url, init) => {
    const body = JSON.parse(init.body);
    if (body.dateFrom === far) return { ok: false, status: 502, json: async () => ({ error: 'upstream' }) };
    return { ok: true, json: async () => listOf(body) };
  });
  vi.stubGlobal('fetch', fetch);
  const { result } = renderHook(() => useBestTimes({ date: far, serviceId: 'fixture', technicianId: 'tech' }));
  await waitFor(() => expect(result.current.availability?.openTimes?.from).toBe(today));
  expect(result.current.availability.days.find((day) => day.date === far)).toEqual({ date: far, status: 'unchecked', hours: [] });
});

it('Quick Move: the search says so, for the server to pick its route check', async () => {
  const fetch = listFetch();
  vi.stubGlobal('fetch', fetch);
  const { result } = renderHook(() => useBestTimes({
    serviceId: 'fixture', technicianId: 'tech', quickMove: true, date: addDays(etDateString(), 1),
  }));
  await waitFor(() => expect(result.current.availability?.openTimes?.from).toBeTruthy());
  expect(searches(fetch)[0]).toMatchObject({ hint: true, openTimes: true, quickMove: true });
});

// Late days: the day tag rides through the open-times box, and only when the server sent it.
it('an already_late day and its day_already_late hours reach the open-times box; a clean day gets neither', () => {
  const hourOf = (start, over = {}) => ({ start_time: start, end_time: `${Number(start.slice(0, 2)) + 1}:00`, detour_minutes: 3, technician: { id: 't1', name: 'T' }, ...over });
  const data = {
    summary: {
      open_times: { from: '2035-01-01', to: '2035-01-02' },
      days: [
        { date: '2035-01-01', status: 'open', already_late: true, hours: [hourOf('15:00', { day_already_late: true })] },
        { date: '2035-01-02', status: 'open', hours: [hourOf('10:00')] },
      ],
    },
  };
  const out = normalizeOpenTimes(data, { date: '2035-01-01' });
  expect(out.days[0]).toMatchObject({ alreadyLate: true });
  expect(out.days[0].hours[0]).toMatchObject({ dayAlreadyLate: true });
  expect(out.days[1]).not.toHaveProperty('alreadyLate');
  expect(out.days[1].hours[0]).not.toHaveProperty('dayAlreadyLate');
});

// Route-dispatcher audit D: the route check's arrival rides onto each hour (for the box's end-of-window tag),
// and only when the server sent it.
it('estimated_arrival reaches the open-times box as estimatedArrival; an hour without it has no such field', () => {
  const hourOf = (start, over = {}) => ({ start_time: start, end_time: `${Number(start.slice(0, 2)) + 1}:00`, detour_minutes: 3, technician: { id: 't1', name: 'T' }, ...over });
  const data = {
    summary: {
      open_times: { from: '2035-01-01', to: '2035-01-01' },
      days: [{ date: '2035-01-01', status: 'open', hours: [hourOf('12:00', { estimated_arrival: '13:55' }), hourOf('15:00')] }],
    },
  };
  const out = normalizeOpenTimes(data, { date: '2035-01-01' });
  expect(out.days[0].hours[0]).toMatchObject({ start: '12:00', estimatedArrival: '13:55' });
  expect(out.days[0].hours[1]).not.toHaveProperty('estimatedArrival');
});

const LIMIT_NOTE = 'Google road times paused: daily limit reached. Times marked "about" use the estimate.';
const road_limit = { reason: 'daily_cap', note: LIMIT_NOTE };

it('road limit: the open-times list carries the line', async () => {
  const today = etDateString();
  vi.stubGlobal('fetch', listFetch((body) => ({ ...listOf(body), road_limit })));
  const { result } = renderHook(() => useBestTimes({ date: addDays(today, 3), serviceId: 'fixture', technicianId: 'tech' }));
  await waitFor(() => expect(result.current.availability?.openTimes?.from).toBe(today));
  expect(result.current.availability.roadLimit).toBe(LIMIT_NOTE);
});
