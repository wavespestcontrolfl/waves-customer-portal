// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { adminFetch } = vi.hoisted(() => ({ adminFetch: vi.fn() }));
vi.mock('../../../utils/admin-fetch', () => ({ adminFetch }));

import { arrivalWords, leaveWords, timeOf, useArrivals, useRoads, useRoutes, weatherWords } from './routes';

const tech = (id, name, patch) => ({ id, name, status: 'idle', current_job_id: null, out_today: false, ...patch });
const job = (id, technician, start, patch) => ({ id, technician_id: technician, status: 'confirmed', window_start: start, ...patch });
const stop = (id, arrival = 700, late = false) => ({ job_id: id, arrival_min: arrival, late });
const COLORS = ['navy', 'gold'];
const routes = (techs, jobs, arrivals) => renderHook(() => useRoutes({ techs, jobs, arrivals, colors: COLORS })).result.current;
const idsOf = (route) => route.stops.map((row) => row.job.id);

afterEach(cleanup);

describe('the stops of a technician', () => {
  const jobs = [job('late', 't1', '09:00'), job('early', 't1', '08:00'), job('done', 't1', '07:00', { status: 'completed' }), job('other', 't2', '07:00'), job('loose', null, '07:00')];

  it('are those they still have, in the order of the route, with when they get there', () => {
    const [one] = routes([tech('t1', 'Tech One')], jobs, { t1: [stop('late', 600), stop('early', 660, true)] });
    expect(one.stops.map(({ job: { id }, arrival, late }) => [id, arrival, late])).toEqual([['late', 600, false], ['early', 660, true]]);
    expect(one.next.job.id).toBe('late');
  });

  it('go by their times while the route does not know each of them', () => {
    expect(idsOf(routes([tech('t1', 'Tech One')], jobs, null)[0])).toEqual(['early', 'late']);
    expect(idsOf(routes([tech('t1', 'Tech One')], jobs, { t1: [stop('late')] })[0])).toEqual(['early', 'late']);
  });

  it('begin with the one they are at, and the next is the one after it', () => {
    const [one] = routes([tech('t1', 'Tech One', { status: 'on_site', current_job_id: 'late' })], jobs, { t1: [stop('early'), stop('late')] });
    expect(idsOf(one)).toEqual(['late', 'early']);
    expect(one.stops[0]).toMatchObject({ at: true, arrival: null });
    expect(one.next.job.id).toBe('early');
  });

  it('of someone who is out have no arrival', () => {
    const [one] = routes([tech('t1', 'Tech One', { out_today: true })], jobs, { t1: [stop('late', 600, true), stop('early')] });
    expect(one.stops.map(({ arrival, late }) => [arrival, late])).toEqual([[null, false], [null, false]]);
  });
});

it('names are first names, whole ones where two share it, and a color stays with its person', () => {
  const [ann, bea] = [tech('b', 'Ann Sample'), tech('a', 'Bea Sample')];
  expect(routes([ann, bea], []).map(({ name, color }) => [name, color])).toEqual([['Ann', 'gold'], ['Bea', 'navy']]);
  expect(routes([bea, ann], []).map(({ name, color }) => [name, color])).toEqual([['Bea', 'navy'], ['Ann', 'gold']]);
  expect(routes([ann, tech('c', 'Ann Other')], []).map(({ name }) => name)).toEqual(['Ann Sample', 'Ann Other']);
});

it.each([
  [{ at: true, arrival: null }, 'On site'],
  [{ arrival: 721 }, 'Arrives 12:05'],
  [{ arrival: 840 }, 'Arrives 2:00'],
  [{ arrival: 787, late: true }, 'Late, 1:10'],
  [{ arrival: null, late: true }, 'Late'],
])('%o reads %s', (row, words) => expect(arrivalWords(row)).toBe(words));

it('says nothing of an arrival it does not know, and Any time where none is booked', () => {
  expect(arrivalWords({ arrival: null })).toBeNull();
  expect([timeOf({ window_start: '13:00:00' }), timeOf({ window_start: null })]).toEqual(['1:00', 'Any time']);
});

describe('asking for the arrivals', () => {
  beforeEach(() => { vi.useFakeTimers(); adminFetch.mockReset(); adminFetch.mockResolvedValue({ arrivals: { t1: [] } }); });
  afterEach(() => vi.useRealTimers());

  it('waits for the board, then asks when a stop or technician changes and every minute, not when a truck moves', async () => {
    let board = { loading: true, techs: [], jobs: [] };
    const { result, rerender } = renderHook(() => useArrivals(board));
    const show = async (next) => { board = next; await act(async () => rerender()); };
    expect(adminFetch).not.toHaveBeenCalled();
    const ready = { loading: false, techs: [tech('t1', 'Tech One', { lat: 27 })], jobs: [job('a', 't1', '09:00')] };
    await show(ready);
    expect(adminFetch.mock.calls).toEqual([['/admin/dispatch/arrivals']]);
    expect(result.current.data).toEqual({ t1: [] });
    await show({ ...ready, techs: [{ ...ready.techs[0], lat: 28 }] });
    expect(adminFetch).toHaveBeenCalledTimes(1);
    await show({ ...ready, jobs: [job('a', 't1', '09:00', { status: 'completed' })] });
    expect(adminFetch).toHaveBeenCalledTimes(2);
    await act(async () => { vi.advanceTimersByTime(60000); });
    expect(adminFetch).toHaveBeenCalledTimes(3);
  });
});

it('says the weather only where it matters, and not for someone who is out', () => {
  expect([null, undefined, 0, 49, 50, 60].map((rain) => weatherWords({ rain }))).toEqual([[], [], [], [], ['Rain 50%'], ['Rain 60%']]);
  expect(weatherWords({ rain: 80, storms: true, wind: 28, heat: 106 })).toEqual(['Storms 80%', 'Wind 28 mph', 'Feels like 106\u00b0']);
  const wet = { t1: [{ ...stop('a'), rain: 60 }] };
  const rainOf = (patch) => routes([tech('t1', 'Tech One', patch)], [job('a', 't1', '09:00')], wet)[0].stops[0].rain;
  expect([rainOf(), rainOf({ out_today: true })]).toEqual([60, null]);
});

describe('the roads', () => {
  const place = (lat) => ({ lat, lng: -82 });
  const route = (more, stops = [place(2)]) => ({ tech: tech('t1', 'Tech One', { ...place(1), ...more }), stops: stops.map((at) => ({ job: at })) });
  const sent = () => adminFetch.mock.calls.map(([, { body }]) => JSON.parse(body).routes);

  it('are asked from the truck through the stops, and again when it moves', async () => {
    adminFetch.mockReset().mockResolvedValue({ roads: { t1: [place(1), place(2)] } });
    const { result, rerender } = renderHook(({ routes: rows }) => useRoads(rows), { initialProps: { routes: [route()] } });
    await act(async () => {});
    expect(result.current).toEqual({ t1: [place(1), place(2)] });
    rerender({ routes: [route()] });
    expect(adminFetch).toHaveBeenCalledTimes(1);
    rerender({ routes: [route(place(1.5))] });
    await act(async () => {});
    expect(sent()).toEqual([[{ id: 't1', from: place(1), stops: [place(2)] }], [{ id: 't1', from: place(1.5), stops: [place(2)] }]]);
  });

  it('do not start at the truck of someone who is out, and are not asked where there is no line', async () => {
    adminFetch.mockReset().mockResolvedValue({ roads: {} });
    renderHook(() => useRoads([route({ out_today: true }), route({}, [])]));
    await act(async () => {});
    expect(adminFetch).not.toHaveBeenCalled();
    const rows = [route({ out_today: true }, [place(2), place(3)])];
    renderHook(() => useRoads(rows));
    await act(async () => {});
    expect(sent()).toEqual([[{ id: 't1', from: null, stops: [place(2), place(3)] }]]);
  });

  it('are none when they do not load, so the lines are straight, and come a minute later', async () => {
    vi.useFakeTimers();
    adminFetch.mockReset().mockRejectedValueOnce(new Error('offline')).mockResolvedValue({ roads: { t1: [place(1), place(2)] } });
    const rows = [route()];
    const { result } = renderHook(() => useRoads(rows));
    await act(async () => {});
    expect(result.current).toEqual({});
    await act(async () => { vi.advanceTimersByTime(60000); });
    expect(result.current).toEqual({ t1: [place(1), place(2)] });
    vi.useRealTimers();
  });
});

describe('a stop the truck left open', () => {
  const known = { t1: [{ ...stop('a', null), left: true }, { ...stop('b'), leave_by: 763 }] };
  const jobs = [job('a', 't1', '09:00', { lat: 1, lng: -82 }), job('b', 't1', '11:00', { lat: 2, lng: -82 })];
  const shown = (patch) => routes([tech('t1', 'Tech One', { lat: 3, lng: -82, status: 'on_site', current_job_id: 'a', ...patch })], jobs, known)[0];

  it('is not where they are nor where they go next, and the road does not go back to it', async () => {
    const route = shown();
    expect(route.stops.map(({ at, left }) => [at, left])).toEqual([[false, true], [false, false]]);
    expect(route.next.job.id).toBe('b');
    expect(arrivalWords(route.stops[0])).toBe('Report open');
    adminFetch.mockReset().mockResolvedValue({ roads: {} });
    renderHook(() => useRoads([route]));
    await act(async () => {});
    expect(JSON.parse(adminFetch.mock.calls[0][1].body).routes[0].stops).toEqual([{ lat: 2, lng: -82 }]);
  });

  it('the next one says when to leave, but not to someone who drives already or is late', () => {
    expect(leaveWords(shown().stops[1])).toBe('Leave by 12:43');
    expect(leaveWords(shown({ status: 'driving' }).stops[1])).toBeNull();
    expect(leaveWords({ leave: 763, late: true })).toBeNull();
  });
});
