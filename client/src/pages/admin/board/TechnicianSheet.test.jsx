// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const { adminFetch, section } = vi.hoisted(() => ({ adminFetch: vi.fn(), section: {} }));
vi.mock('../../../utils/admin-fetch', () => ({ adminFetch }));
vi.mock('./OutToday', () => ({ default: (props) => { section.now = props; return <section aria-label="Out today">Mark out</section>; } }));

import TechnicianSheet from './TechnicianSheet';

const tech = (patch) => ({ id: 't1', name: 'Tech One', status: 'en_route', current_job_id: 'b', eta_minutes: 12, location_updated_at: new Date().toISOString(), out_today: false, off_today: false, ...patch });
const stop = (id, start, patch) => ({ job: { id, customer_name: `Sample ${id}`, service_type: 'Pest control', window_start: start }, at: false, arrival: null, late: false, ...patch });
const STOPS = [stop('a', '09:00:00', { at: true }), stop('b', '11:00:00', { arrival: 790, late: true }), stop('c', '13:00:00', { arrival: 838 }), stop('d', null)];

let answers;
beforeEach(() => {
  answers = {
    techs: () => ({ phone: '(941) 555-0100' }),
    threads: () => ({ enabled: true, threads: [], technicians: [{ id: 't1', name: 'Tech One' }] }),
  };
  adminFetch.mockReset();
  adminFetch.mockImplementation(async (path) => (path.includes('/threads') ? answers.threads() : answers.techs()));
});
afterEach(cleanup);

const sheet = (patch, { stops = STOPS, ...props } = {}) => (
  <MemoryRouter><TechnicianSheet route={{ tech: tech(patch), stops }} onOpenJob={vi.fn()} onAbsenceChanged={vi.fn()} {...props} /></MemoryRouter>
);
const lines = () => screen.queryAllByRole('listitem').map((row) => row.textContent);
const reached = () => screen.findByRole('link', { name: 'Call' });

it('gives the ways to reach them, and each stop with its time and when they get there', async () => {
  render(sheet());
  expect(await reached()).toHaveAttribute('href', 'tel:9415550100');
  expect(await screen.findByRole('link', { name: 'Message' })).toHaveAttribute('href', '/admin/communications#tab=sms&staff=t1');
  expect(lines()).toEqual(['9:00Sample aPest controlOn site', '11:00Sample bPest controlLate, 1:10', '1:00Sample cPest controlArrives 2:00', 'Any timeSample dPest control']);
  expect(screen.getByText('Late, 1:10')).toHaveClass('text-alert-fg');
});

it('a stop opens its visit', async () => {
  const onOpenJob = vi.fn();
  render(sheet({}, { onOpenJob }));
  await reached();
  fireEvent.click(screen.getByRole('button', { name: /Sample c/ }));
  expect(onOpenJob.mock.calls).toEqual([['c']]);
});

it.each([
  ['has nothing left', { status: 'idle' }, [], ['Idle']],
  ['is off today', { status: 'idle', off_today: true }, [], ['Off']],
  ['is off today with a stop', { status: 'idle', off_today: true }, [STOPS[3]], ['Off', 'Any timeSample dPest control']],
  ['is on a break', { status: 'break' }, [STOPS[3]], ['On break', 'Any timeSample dPest control']],
  ['is out with nothing left', { status: 'idle', out_today: true }, [], []],
])('says so of someone who %s', async (_name, patch, stops, said) => {
  render(sheet(patch, { stops }));
  await reached();
  expect(lines()).toEqual(said);
});

it('says when the position behind the arrival times is old', async () => {
  render(sheet({ location_updated_at: new Date(Date.now() - 9 * 60000).toISOString() }));
  await reached();
  expect(screen.getByRole('alert')).toHaveTextContent('GPS is 9 min old');
});

it('says so when the phone number did not load, and Retry asks again', async () => {
  const load = answers.techs;
  answers.techs = () => { throw new Error('Request failed'); };
  answers.threads = () => ({ enabled: false, threads: [] });
  render(sheet());
  expect(await screen.findByText('The phone number did not load.')).toBeInTheDocument();
  expect(screen.queryByRole('link')).toBeNull();
  answers.techs = load;
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  await reached();
  expect(screen.queryByRole('alert')).toBeNull();
});

it('marking them out comes last and reads the board again; for someone who is out it comes first', async () => {
  const onAbsenceChanged = vi.fn();
  const order = () => screen.getByText('Mark out').compareDocumentPosition(screen.getByText('Sample a')) & Node.DOCUMENT_POSITION_FOLLOWING;
  const { rerender } = render(sheet({}, { onAbsenceChanged }));
  await reached();
  expect(order()).toBe(0);
  section.now.onChanged();
  expect(onAbsenceChanged).toHaveBeenCalledTimes(1);
  rerender(sheet({ out_today: true }));
  expect(order()).toBeTruthy();
});
