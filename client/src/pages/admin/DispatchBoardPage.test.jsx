// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The page itself is under test: the board's data and its pop-ups are stand-ins, and so is Google's map.
const board = vi.hoisted(() => ({ now: {}, maps: 0, map: null, visit: null, person: null }));
vi.mock('../../hooks/useDispatchBoard', () => ({ useDispatchBoard: () => board.now }));
vi.mock('../../components/dispatch/JobDrawer', () => ({ default: (props) => { board.visit = props; return null; } }));
vi.mock('./board/TechnicianSheet', () => ({ default: (props) => { board.person = props; return null; } }));
vi.mock('../../components/dispatch/DispatchMap', async () => {
  const { useEffect } = await import('react');
  return { default: (props) => { board.map = props; useEffect(() => { board.maps += 1; }, []); return <div>Drawn map</div>; } };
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
const mapCard = () => screen.getByText('Drawn map').parentElement;
const tap = (name) => fireEvent.click(screen.getByRole('button', { name }));

beforeEach(() => {
  widthOf(1440);
  Object.assign(board, { maps: 0, map: null, visit: null, person: null, now: {
    techs: [tech], jobs: [], jobsById: new Map(), selectedTechId: null, setSelectedTechId: vi.fn(), selectedJobId: null, setSelectedJobId: vi.fn(),
    loading: false, error: null, refreshTechs: vi.fn(async () => {}), boardStatus: 'live',
  } });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers(); });

describe('Roster and Map', () => {
  it('a wide screen shows both, with no second row', () => {
    open();
    expect(screen.getByRole('region', { name: 'Technicians' })).toBeInTheDocument();
    expect(mapCard()).not.toHaveClass('hidden');
    expect(screen.queryByRole('button', { name: 'Map' })).toBeNull();
  });

  it('a phone shows the roster, and draws the map once: when Map is opened', () => {
    widthOf(390);
    open();
    expect(screen.getByRole('button', { name: 'Roster' })).toHaveAttribute('aria-pressed', 'true');
    expect(board.maps).toBe(0);

    tap('Map');
    expect(screen.getByTestId('address')).toHaveTextContent('?tab=board&view=map');
    expect(mapCard()).not.toHaveClass('hidden');
    expect(screen.getByRole('region', { name: 'Technicians' }).parentElement).toHaveClass('hidden');

    tap('Roster');
    expect(screen.getByTestId('address').textContent).toBe('?tab=board');
    expect(mapCard()).toHaveClass('hidden');
    tap('Map');
    expect(board.maps).toBe(1);
  });

  it('opens on the map from its address', () => {
    widthOf(390);
    open('/admin/dispatch?tab=board&view=map');
    expect(mapCard()).not.toHaveClass('hidden');
  });
});

describe('the pop-ups', () => {
  it('a technician opens in one, and a stop in it opens the visit in its place', () => {
    board.now.selectedTechId = 't1';
    open();
    expect(board.person.tech).toBe(tech);
    act(() => board.person.onOpenJob('j1'));
    expect(board.now.setSelectedTechId).toHaveBeenCalledWith(null);
    expect(board.now.setSelectedJobId).toHaveBeenCalledWith('j1');
  });
});

describe('a visit dropped on a technician', () => {
  const drop = (...visit) => act(async () => { await board.map.onJobDropOnTech(...visit); });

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
    act(() => { board.map.onJobDropOnTech('j1', 't1'); });
    act(() => board.map.onJobDragStart('j2'));
    await act(async () => settle(new Response(JSON.stringify({ error: 'Tech One is marked out' }), { status: 422 })));
    expect(screen.queryByRole('alert')).toBeNull();
    act(() => board.map.onJobDragEnd('j2', null));
    expect(screen.getByRole('alert').textContent).toBe('Not assigned. Tech One is marked out');

    act(() => board.map.onJobDragStart('j2'));
    act(() => { board.map.onJobDropOnTech('j2', 't1'); });
    expect(screen.getByRole('alert')).toBeInTheDocument();
    act(() => board.map.onJobDragEnd('j2', 't1'));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('frames the rows only while a pin is dragged', () => {
    const { container } = open();
    act(() => board.map.onJobDragStart('j1'));
    expect(container.querySelector('[data-tech-card-id="t1"]')).toHaveClass('ring-2');
    act(() => board.map.onJobDragEnd('j1', null));
    expect(container.querySelector('[data-tech-card-id="t1"]')).not.toHaveClass('ring-2');
  });

  it('a phone has no roster beside its map, so its pins stay put', () => {
    widthOf(390);
    open('/admin/dispatch?tab=board&view=map');
    expect(board.map.onJobDropOnTech).toBeUndefined();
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
    act(() => board.map.onJobDragStart('j1'));
    await wait(200);
    expect(screen.queryByText(LATE)).toBeNull();
    act(() => board.map.onJobDragEnd('j1', null));
    expect(screen.getByRole('status')).toHaveTextContent(LATE);

    act(() => board.map.onJobDragStart('j1'));
    board.now = { ...board.now, boardStatus: 'live' };
    rerender(page());
    expect(screen.getByText(LATE)).toBeInTheDocument();
    act(() => board.map.onJobDragEnd('j1', null));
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
    await waitFor(() => expect(screen.getByRole('region', { name: 'Technicians' })).toBeInTheDocument());
  });
});
