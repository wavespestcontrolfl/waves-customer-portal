// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const closest = vi.hoisted(() => ({ now: {} }));
vi.mock('./closest', () => ({ useClosest: () => closest.now }));

import BoardRoster from './BoardRoster';

const NOW = new Date('2026-12-25T15:00:00Z');
const ago = (minutes) => new Date(NOW - minutes * 60000).toISOString();
const tech = (patch) => ({ id: 't1', name: 'Tech One', status: 'idle', current_job_id: null, eta_minutes: null, location_updated_at: ago(1), out_today: false, off_today: false, ...patch });
const job = (patch) => ({ id: 'j1', technician_id: null, customer_name: 'Sample A.', address: '123 Sample St, Bradenton, FL 34203', status: 'confirmed', window_start: '15:00', window_end: '17:00', ...patch });

// `next` is the stop each of them goes to now.
const roster = (techs, jobs = [], { next, ...more } = {}) => (
  <MemoryRouter>
    <BoardRoster routes={techs.map((row) => ({ tech: row, name: row.name, color: 'navy', stops: [], next }))} jobs={jobs} jobsById={new Map(jobs.map((row) => [row.id, row]))}
      onOpenTech={vi.fn()} onOpenJob={vi.fn()} {...more} />
  </MemoryRouter>
);
const rows = (title) => within(screen.getByRole('region', { name: title })).getAllByRole('listitem');
const techRow = () => screen.getAllByRole('listitem')[0].querySelector('.flex-1');
// Each row's name, and the line under it.
const texts = (title) => rows(title).map((row) => [...row.querySelector('.flex-1').childNodes].map((part) => part.textContent));

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(NOW); });
afterEach(() => { cleanup(); vi.useRealTimers(); });

describe('where a technician with no stop ahead is', () => {
  const at = job({ technician_id: 't1' });
  it.each([
    ['on site', { status: 'on_site', current_job_id: 'j1' }, 'On site, 123 Sample St'],
    ['on the way', { status: 'en_route', current_job_id: 'j1', eta_minutes: 12 }, 'En route, 12 min'],
    ['on the way with no minutes yet', { status: 'en_route', current_job_id: 'j1' }, 'En route, 123 Sample St'],
    ['idle', {}, 'Idle'],
    ['on a break', { status: 'break' }, 'On break'],
    ['off today', { off_today: true }, 'Off'],
    ['off today and at a stop anyway', { off_today: true, status: 'on_site', current_job_id: 'j1' }, 'Off, on site, 123 Sample St'],
    ['out', { out_today: true, off_today: true }, 'Out'],
    ['out with an old route still on', { out_today: true, status: 'en_route', current_job_id: 'j1', eta_minutes: 12, location_updated_at: ago(90) }, 'Out'],
    ['out with an old stop still on', { out_today: true, current_job_id: 'j1' }, 'Out'],
    ['out and finishing a stop', { out_today: true, status: 'on_site', current_job_id: 'j1' }, 'Out, still at 123 Sample St'],
  ])('%s', (_name, patch, words) => {
    render(roster([tech(patch)], [at]));
    expect(techRow()).toHaveTextContent(new RegExp(`^Tech One${words}$`));
  });

  it('says a position is old only while its minutes matter, and it ages while the page is open', () => {
    const moving = tech({ status: 'en_route', current_job_id: 'j1', eta_minutes: 12, location_updated_at: ago(4) });
    const { rerender } = render(roster([moving], [at]));
    expect(screen.queryByText(/GPS/)).toBeNull();
    act(() => { vi.advanceTimersByTime(3 * 60000); });
    expect(screen.getByText('GPS is 7 min old')).toHaveClass('text-alert-fg');
    rerender(roster([{ ...moving, location_updated_at: ago(150) }], [at]));
    expect(screen.getByText('GPS is 2 hr old')).toBeInTheDocument();
    rerender(roster([{ ...moving, location_updated_at: null }], [at]));
    expect(screen.getByText('No GPS')).toBeInTheDocument();
    rerender(roster([{ ...moving, status: 'on_site', location_updated_at: ago(150) }], [at]));
    expect(screen.queryByText(/GPS/)).toBeNull();
  });

  it('a row opens its technician', () => {
    const onOpenTech = vi.fn();
    render(roster([tech({ out_today: true })], [], { onOpenTech }));
    fireEvent.click(screen.getByRole('button', { name: /Tech One/ }));
    expect(onOpenTech).toHaveBeenCalledWith('t1');
  });
});

describe('the next stop of a technician', () => {
  const ahead = (patch) => ({ job: job({ id: 'n', customer_name: 'Sample N.', window_start: '13:00' }), at: false, arrival: 785, late: false, ...patch });

  it('says whose it is, the time they were given, and when it is reached', () => {
    render(roster([tech({ status: 'en_route', current_job_id: 'n' })], [], { next: ahead() }));
    expect(techRow()).toHaveTextContent(/^Tech One1:00 Sample N\.$/);
    expect(screen.getByText('Arrives 1:05')).not.toHaveClass('text-alert-fg');
  });

  it('is red when it is late', () => {
    render(roster([tech({})], [], { next: ahead({ arrival: 910, late: true }) }));
    expect(screen.getByText('Late, 3:10')).toHaveClass('text-alert-fg');
  });

  it.each([
    ['at another stop', { status: 'on_site', current_job_id: 'j1' }, 'On site, 123 Sample St'],
    ['on a break', { status: 'break' }, 'On break'],
    ['off today', { off_today: true }, 'Off'],
    ['out', { out_today: true }, 'Out'],
  ])('comes after where they are when they are %s', (_name, patch, words) => {
    render(roster([tech(patch)], [job({ technician_id: 't1' })], { next: ahead() }));
    expect([...techRow().querySelector('.text-14').childNodes].map((part) => part.textContent)).toEqual([words, '1:00 Sample N.']);
  });
});

describe('where a pin can be dropped', () => {
  const three = [tech({}), tech({ id: 't2', name: 'Tech Two', out_today: true }), tech({ id: 't3', name: 'Tech Three', off_today: true })];
  const targets = (container) => [...container.querySelectorAll('[data-tech-card-id]')].map((row) => row.dataset.techCardId);
  const framed = (container) => [...container.querySelectorAll('li.ring-2')].map((row) => row.dataset.techCardId);

  it('on everyone but a technician who is out, and only those are framed during a drag', () => {
    const { container, rerender } = render(roster(three));
    expect(targets(container)).toEqual(['t1', 't3']);
    expect(framed(container)).toEqual([]);
    rerender(roster(three, [], { dragging: true }));
    expect(targets(container)).toEqual(['t1', 't3']);
    expect(framed(container)).toEqual(['t1', 't3']);
  });
});

describe('visits nobody has', () => {
  it('lists them by their time, and Assign opens the visit', () => {
    const onOpenJob = vi.fn();
    render(roster([], [
      job({ id: 'late', customer_name: 'Sample B.' }),
      job({ id: 'open', customer_name: '', window_start: null, window_end: null }),
      job({ id: 'early', customer_name: 'Sample C.', window_start: '09:00', window_end: '10:00' }),
      ...['completed', 'skipped', 'no_show', 'cancelled'].map((status) => job({ id: status, status })),
      job({ id: 'given', technician_id: 't1' }),
    ], { onOpenJob }));
    expect(texts('Unassigned')).toEqual([['Sample C.', '9:00–10:00 AM'], ['Sample B.', '3:00–5:00 PM'], ['123 Sample St', 'Any time']]);
    fireEvent.click(screen.getByRole('button', { name: 'Assign Sample B.' }));
    expect(onOpenJob).toHaveBeenCalledWith('late');
  });

  it('leaves an empty section out, and says so when both are empty', () => {
    const { rerender } = render(roster([tech({})]));
    expect(screen.queryByRole('region', { name: 'Unassigned' })).toBeNull();
    rerender(roster([]));
    expect(screen.getByRole('status')).toHaveTextContent('No technicians and no unassigned visits.');
  });
});

it('an open report is said once by its customer, however many services are there, and not that they are still there', () => {
  const visit = job({ technician_id: 't1' });
  const on = tech({ status: 'on_site', current_job_id: 'j1' });
  render(
    <MemoryRouter>
      <BoardRoster routes={[{ tech: on, name: 'Tech One', color: 'navy', stops: [{ job: visit, left: true }, { job: { ...visit, id: 'j2' }, left: true }], next: undefined }]} jobs={[visit]} jobsById={new Map([['j1', visit]])} onOpenTech={vi.fn()} onOpenJob={vi.fn()} />
    </MemoryRouter>,
  );
  expect(techRow()).toHaveTextContent(/^Tech OneReport open: Sample A\.$/);
  expect(screen.getByText('Report open: Sample A.')).toHaveClass('text-alert-fg');
});

it('a visit nobody has names who would take it', () => {
  closest.now = { j1: 'Tech, 9 min more' };
  render(roster([], [job()]));
  expect(rows('Unassigned')[0]).toHaveTextContent('Tech, 9 min more');
  closest.now = {};
});
