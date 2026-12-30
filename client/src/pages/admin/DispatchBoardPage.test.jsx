// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The page itself is under test: the board's data and its pop-ups are stand-ins, and so is Google's map.
const board = vi.hoisted(() => ({ now: {}, arrivals: {}, storms: {}, maps: 0, map: null, visit: null, person: null }));
vi.mock('../../hooks/useDispatchBoard', () => ({ useDispatchBoard: () => board.now }));
vi.mock('./board/routes', async (load) => ({ ...await load(), useArrivals: () => board.arrivals }));
vi.mock('./board/closest', () => ({ useClosest: () => ({}) }));
vi.mock('./board/stormWarnings', () => ({ useStormWarnings: () => board.storms }));
vi.mock('../../components/dispatch/JobDrawer', () => ({ default: (props) => { board.visit = props; return null; } }));
vi.mock('./board/TechnicianSheet', () => ({ default: (props) => { board.person = props; return null; } }));
vi.mock('../../components/dispatch/DispatchMap', async () => {
  const { useEffect } = await import('react');
  return { TECH_COLORS: ['navy', 'gold'], default: (props) => { board.map = props; useEffect(() => { board.maps += 1; }, []); return <div>Drawn map</div>; } };
});

import DispatchBoardPage from './DispatchBoardPage';

const tech = { id: 't1', name: 'Tech One', status: 'idle', current_job_id: null, out_today: false };
const header = ({ secondarySections = [], secondaryActiveKey, onSecondaryChange }) => (
  <nav>{secondarySections.map(({ key, label }) => <button key={key} type="button" aria-pressed={key === secondaryActiveKey} onClick={() => onSecondaryChange(key)}>{label}</button>)}</nav>
);
const Address = () => <p data-testid="address">{useLocation().search}</p>;
const page = () => <><DispatchBoardPage renderHubHeader={header} /><Address /></>;
const open = (url = '/admin/dispatch?tab=board') => render(page(), { wrapper: ({ children }) => <MemoryRouter initialEntries={[url]}>{children}</MemoryRouter> });
const answer = (body, status = 200) => vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })));
const widthOf = (width) => { window.innerWidth = width; };
const tap = (name) => fireEvent.click(screen.getByRole('button', { name }));

beforeEach(() => {
  widthOf(1440);
  Object.assign(board, { arrivals: { data: {}, failed: false, read: vi.fn() }, storms: { lines: [], areas: [], failed: false, read: vi.fn() }, maps: 0, map: null, visit: null, person: null, now: {
    techs: [tech], jobs: [], jobsById: new Map(), selectedJobId: null, setSelectedJobId: vi.fn(),
    loading: false, error: null, refreshTechs: vi.fn(async () => {}), boardStatus: 'live',
  } });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers(); });

const visit = (id, technician, status = 'confirmed') => ({ id, technician_id: technician, customer_name: `Sample ${id}`, status, window_start: '13:00:00' });
const row = (name) => screen.getByRole('button', { name: new RegExp(`^${name}.`) });

describe('All, and one technician', () => {
  beforeEach(() => {
    board.now.techs = [tech, { ...tech, id: 't2', name: 'Other Two' }];
    board.now.jobs = [visit('a', 't1'), visit('b', 't2'), visit('c', null), visit('d', 't1', 'completed'), visit('e', 't2', 'completed'), visit('f', null, 'cancelled')];
    board.arrivals.data = { t1: [{ job_id: 'a', arrival_min: 785, late: false }] };
  });
  const drawn = () => ({ shown: board.map.shown, routes: board.map.routes.map((route) => route.tech.id), done: board.map.done.map((job) => job.id), loose: board.map.loose.map((job) => job.id) });

  it.each([390, 1440])('opens on everyone at %i, and a name shows theirs on the same map', (width) => {
    widthOf(width);
    open();
    expect(screen.getByRole('button', { name: 'All' })).toHaveAttribute('aria-pressed', 'true');
    expect(drawn()).toEqual({ shown: 'all', routes: ['t1', 't2'], done: ['d', 'e'], loose: ['c'] });
    expect(row('Tech')).toHaveTextContent('Arrives 1:05');

    tap('Tech');
    expect(screen.getByTestId('address')).toHaveTextContent('?tab=board&tech=t1');
    expect(drawn()).toEqual({ shown: 't1', routes: ['t1'], done: ['d'], loose: [] });
    expect(board.person.route.stops.map((stop) => stop.job.id)).toEqual(['a']);

    tap('All');
    expect(screen.getByTestId('address').textContent).toBe('?tab=board');
    expect(board.maps).toBe(1);
  });

  it('a row and a photo on the map open theirs too', () => {
    open();
    fireEvent.click(row('Other'));
    expect(board.map.shown).toBe('t2');
    tap('All');
    act(() => board.map.onOpenTech('t1'));
    expect(board.map.shown).toBe('t1');
  });

  it('opens on one from its address, and on everyone from an old one or someone who left', () => {
    open('/admin/dispatch?tab=board&tech=t2');
    expect(board.map.shown).toBe('t2');
    cleanup();
    open('/admin/dispatch?tab=board&view=map');
    expect(board.map.shown).toBe('all');
    cleanup();
    open('/admin/dispatch?tab=board&tech=gone');
    expect(board.map.shown).toBe('all');
  });

  it('a stop of theirs opens the visit', () => {
    open('/admin/dispatch?tab=board&tech=t1');
    act(() => board.person.onOpenJob('a'));
    expect(board.now.setSelectedJobId).toHaveBeenCalledWith('a');
  });

  it('says so when the arrival times did not load, and shows none it knew before', () => {
    board.arrivals.failed = true;
    open();
    expect(screen.getByRole('alert')).toHaveTextContent('The arrival times did not load.');
    expect(screen.queryByText(/^Arrives/)).toBeNull();
    tap('Retry');
    expect(board.arrivals.read).toHaveBeenCalledTimes(1);
  });
});

it('says each storm warning over the map and draws it, and says when they did not load', () => {
  board.storms = { ...board.storms, lines: ['Tornado warning until 2:45 PM', 'Flash flood warning'], areas: [['area']] };
  open();
  expect(screen.getByRole('alert').textContent).toBe('Tornado warning until 2:45 PM\nFlash flood warning');
  expect(board.map.storms).toEqual([['area']]);
  cleanup();
  board.storms = { ...board.storms, lines: [], areas: [], failed: true };
  open();
  expect(screen.getByRole('alert')).toHaveTextContent('The storm warnings did not load.');
  tap('Retry');
  expect(board.storms.read).toHaveBeenCalledTimes(1);
});

describe('a visit dropped on a technician', () => {
  const drop = (...visit) => act(async () => { await board.map.drag.drop(...visit); });

  it('is given to them, and the counts and an open visit are read again', async () => {
    answer({ job: { id: 'j1' } });
    board.now.selectedJobId = 'j1';
    open();
    await drop('j1', 't1');
    expect(fetch.mock.calls[0][0]).toMatch(/\/admin\/dispatch\/jobs\/j1\/assign$/);
    expect(fetch.mock.calls[0][1]).toMatchObject({ method: 'PUT', body: '{"technicianId":"t1"}' });
    expect(board.now.refreshTechs).toHaveBeenCalledTimes(1);
    expect(board.visit.refetchSignal).toBe(1);
    expect(screen.queryByRole('status')).toBeNull();
    await drop('j2', 't1');
    expect(board.visit.refetchSignal).toBe(1);
  });

  // GATE_TECH_WORK_DAYS: the visit is saved, and the answer warns.
  it('says the warning it was saved with, until the next drop', async () => {
    answer({ job: { id: 'j1' }, warnings: ['Tech One does not work on Fridays.'] });
    open();
    await drop('j1', 't1');
    expect(screen.getByRole('status')).toHaveTextContent('Tech One does not work on Fridays.');
    answer({ job: { id: 'j2' } });
    await drop('j2', 't1');
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('says why it was refused', async () => {
    answer({ error: 'Tech One is marked out' }, 422);
    open();
    await drop('j1', 't1');
    expect(screen.getByRole('alert').textContent).toBe('Not assigned. Tech One is marked out');
    expect(board.now.refreshTechs).not.toHaveBeenCalled();
  });

  it('says so when the connection is lost', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch'); }));
    open();
    await drop('j1', 't1');
    expect(screen.getByRole('alert').textContent).toBe('Not assigned. Check your connection and try again.');
  });

  it('a line above the roster comes and goes only between drags: it would push the rows from under the pin', async () => {
    let settle;
    vi.stubGlobal('fetch', vi.fn(() => new Promise((resolve) => { settle = resolve; })));
    open();
    act(() => { board.map.drag.drop('j1', 't1'); });
    act(() => board.map.drag.start('j2'));
    await act(async () => settle(new Response(JSON.stringify({ error: 'Tech One is marked out' }), { status: 422 })));
    expect(screen.queryByRole('alert')).toBeNull();
    act(() => board.map.drag.end('j2', null));
    expect(screen.getByRole('alert').textContent).toBe('Not assigned. Tech One is marked out');

    act(() => board.map.drag.start('j2'));
    act(() => { board.map.drag.drop('j2', 't1'); });
    expect(screen.getByRole('alert')).toBeInTheDocument();
    act(() => board.map.drag.end('j2', 't1'));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('frames the rows only while a pin is dragged', () => {
    const { container } = open();
    act(() => board.map.drag.start('j1'));
    expect(container.querySelector('[data-tech-card-id="t1"]')).toHaveClass('ring-2');
    act(() => board.map.drag.end('j1', null));
    expect(container.querySelector('[data-tech-card-id="t1"]')).not.toHaveClass('ring-2');
  });

  it('pins stay put on a phone, which has no rows beside its map, and on the map of one technician', () => {
    open('/admin/dispatch?tab=board&tech=t1');
    expect(board.map.drag).toBeUndefined();
    cleanup();
    widthOf(390);
    open();
    expect(board.map.drag).toBeUndefined();
  });
});

describe('when the live feed stops', () => {
  const LATE = 'The board may be out of date.';
  const wait = (ms) => act(async () => { vi.advanceTimersByTime(ms); });
  beforeEach(() => { vi.useFakeTimers(); });

  it('says so only when it lasts, and neither comes nor goes during a drag', async () => {
    board.now.boardStatus = 'reconnecting';
    const { rerender } = open();
    await wait(2900);
    expect(screen.queryByText(LATE)).toBeNull();
    act(() => board.map.drag.start('j1'));
    await wait(200);
    expect(screen.queryByText(LATE)).toBeNull();
    act(() => board.map.drag.end('j1', null));
    expect(screen.getByRole('status')).toHaveTextContent(LATE);

    act(() => board.map.drag.start('j1'));
    board.now = { ...board.now, boardStatus: 'live' };
    rerender(page());
    expect(screen.getByText(LATE)).toBeInTheDocument();
    act(() => board.map.drag.end('j1', null));
    expect(screen.queryByText(LATE)).toBeNull();
  });

  it('a cut of a moment is not said', async () => {
    board.now.boardStatus = 'reconnecting';
    const { rerender } = open();
    await wait(1500);
    board.now = { ...board.now, boardStatus: 'live' };
    rerender(page());
    await wait(5000);
    expect(screen.queryByText(LATE)).toBeNull();
  });
});

describe('when the board cannot be read', () => {
  it('Retry says it is loading, and shows the board or the error again', async () => {
    let settle;
    board.now = { ...board.now, error: 'HTTP 503', refreshTechs: vi.fn(() => new Promise((resolve) => { settle = resolve; })) };
    const { rerender } = open();
    expect(screen.getByRole('alert')).toHaveTextContent('The board did not load.');
    expect(screen.queryByText('Drawn map')).toBeNull();

    tap('Retry');
    expect(screen.getByRole('status')).toHaveTextContent('Loading');
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    await act(async () => settle());
    expect(screen.getByRole('alert')).toBeInTheDocument();

    board.now = { ...board.now, error: null };
    rerender(page());
    await waitFor(() => expect(screen.getByText('Drawn map')).toBeInTheDocument());
  });
});

it('opens the map with the page, before the routes are known, and says nothing is late or missing', async () => {
  const known = board.now;
  board.now = { ...known, techs: [], jobs: [], loading: true, boardStatus: 'stale' };
  const { rerender } = open();
  expect(screen.getByText('Drawn map')).toBeInTheDocument();
  expect(screen.getByRole('status')).toHaveTextContent('Loading');
  const drawn = screen.getByText('Drawn map');
  board.now = known;
  rerender(page());
  expect(screen.getByText('Drawn map')).toBe(drawn);
  expect(screen.queryByRole('status')).toBeNull();
});
