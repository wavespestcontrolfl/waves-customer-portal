// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const { adminFetch, section } = vi.hoisted(() => ({ adminFetch: vi.fn(), section: {} }));
vi.mock('../../../utils/admin-fetch', () => ({ adminFetch }));
vi.mock('./OutToday', () => ({ default: (props) => { section.now = props; return <section aria-label="Out today" />; } }));

import TechnicianSheet from './TechnicianSheet';

const tech = (patch) => ({ id: 't1', name: 'Tech One', status: 'on_site', current_job_id: 'at', eta_minutes: null, location_updated_at: new Date().toISOString(), out_today: false, off_today: false, ...patch });
const job = (id, patch) => ({ id, technician_id: 't1', customer_name: `Sample ${id}`, address: `${id} Sample St, Bradenton, FL 34203`, status: 'confirmed', window_start: '09:00:00', window_end: '10:00:00', ...patch });

// The board's visits, and what the server answers: the phone, the order of the route, and who can be messaged.
let jobs;
let answers;
const calls = (part) => adminFetch.mock.calls.filter(([path]) => path.includes(part));

beforeEach(() => {
  jobs = [job('at', { status: 'on_site' }), job('late', { window_start: '13:00:00', window_end: '15:00:00' }), job('early')];
  answers = {
    techs: () => ({ phone: '(941) 555-0100', route: [{ job_id: 'at' }, { job_id: 'late' }, { job_id: 'early' }] }),
    threads: () => ({ enabled: true, threads: [], technicians: [{ id: 't1', name: 'Tech One' }] }),
  };
  adminFetch.mockReset();
  adminFetch.mockImplementation(async (path) => (path.includes('/threads') ? answers.threads() : answers.techs()));
});
afterEach(cleanup);

const sheet = (patch, props) => (
  <MemoryRouter>
    <TechnicianSheet tech={tech(patch)} jobs={jobs} jobsById={new Map(jobs.map((row) => [row.id, row]))} onOpenJob={vi.fn()} onAbsenceChanged={vi.fn()} onClose={vi.fn()} {...props} />
  </MemoryRouter>
);
const lines = (title) => within(screen.getByRole('region', { name: title })).getAllByRole('listitem').map((row) => row.textContent);
const reached = () => screen.findByRole('link', { name: 'Call' });

it('says where they are and what comes next, in the order of the route, and how to reach them', async () => {
  render(sheet());
  // The board knows both before anything was asked. Without the route the stops are in the order of their times.
  expect(lines('Now')).toEqual(['On siteSample at, at Sample St']);
  expect(await reached()).toHaveAttribute('href', 'tel:9415550100');
  expect(await screen.findByRole('link', { name: 'Message' })).toHaveAttribute('href', '/admin/communications#tab=sms&staff=t1');
  expect(lines('Next')).toEqual(['Sample late1:00–3:00 PM', 'Sample early9:00–10:00 AM']);
});

it('leaves out visits that are over and those of others, and says Any time where none is booked', async () => {
  jobs.push(...['completed', 'skipped', 'no_show', 'cancelled'].map((status) => job(status, { status })), job('other', { technician_id: 't2' }), job('open', { technician_id: null }));
  jobs[2] = job('early', { window_start: null, window_end: null });
  render(sheet());
  await reached();
  expect(lines('Next')).toEqual(['Sample late1:00–3:00 PM', 'Sample earlyAny time']);
});

it('a stop opens its visit', async () => {
  const onOpenJob = vi.fn();
  render(sheet({}, { onOpenJob }));
  await reached();
  fireEvent.click(screen.getByRole('button', { name: /^On site/ }));
  fireEvent.click(screen.getByRole('button', { name: /^Sample early/ }));
  expect(onOpenJob.mock.calls).toEqual([['at'], ['early']]);
});

it.each([
  ['on the way', { status: 'en_route', eta_minutes: 12 }, 'En route, 12 minSample at, at Sample St'],
  ['on the way with an old position', { status: 'en_route', eta_minutes: 12, location_updated_at: null }, 'En route, 12 minSample at, at Sample StNo GPS'],
  ['idle', { status: 'idle', current_job_id: null }, 'Idle'],
  ['off today', { status: 'idle', current_job_id: null, off_today: true }, 'Off'],
  ['out and finishing a stop', { out_today: true }, 'On siteSample at, at Sample St'],
])('%s', async (_name, patch, words) => {
  render(sheet(patch));
  expect(lines('Now')).toEqual([words]);
  await reached();
});

it('a stop they were on the way to when they were marked out is one of those still to come', async () => {
  render(sheet({ status: 'en_route', out_today: true }));
  await reached();
  expect(lines('Stops')).toEqual(['Sample at9:00–10:00 AM', 'Sample late1:00–3:00 PM', 'Sample early9:00–10:00 AM']);
});

it('follows the board while it is open, and asks for the order again only when a stop of theirs changes', async () => {
  const { rerender } = render(sheet());
  await reached();
  const patch = { status: 'idle', current_job_id: null };
  jobs = jobs.map((row) => (row.id === 'at' ? { ...row, status: 'completed' } : row));
  rerender(sheet(patch));
  expect(lines('Now')).toEqual(['Idle']);
  await waitFor(() => expect(calls('/dispatch/techs/t1')).toHaveLength(2));
  jobs = [...jobs, job('other', { technician_id: 't2' })];
  rerender(sheet(patch));
  await reached();
  expect(calls('/dispatch/techs/t1')).toHaveLength(2);
  expect(lines('Next')).toHaveLength(2);
});

it('with nothing left there is no Next, and with no way to write to them only Call', async () => {
  jobs = [];
  answers.threads = () => ({ enabled: false, threads: [] });
  render(sheet({ status: 'idle', current_job_id: null }));
  await reached();
  expect(screen.queryByRole('region', { name: 'Next' })).toBeNull();
  expect(screen.queryByRole('link', { name: 'Message' })).toBeNull();
});

const down = () => { throw new Error('Request failed'); };

it('says so when the phone number and the order did not load: the stops go by their times, and Retry asks again', async () => {
  const load = answers.techs;
  answers.techs = down;
  jobs.push(job('any', { window_start: null, window_end: null }), job('first', { window_start: '08:00:00', window_end: '09:00:00' }));
  render(sheet());
  expect(await screen.findByText('The phone number and order of the stops did not load.')).toBeInTheDocument();
  expect(lines('Next')).toEqual(['Sample first8:00–9:00 AM', 'Sample early9:00–10:00 AM', 'Sample late1:00–3:00 PM', 'Sample anyAny time']);
  answers.techs = load;
  jobs = jobs.slice(0, 3);
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  await reached();
  expect(screen.queryByRole('alert')).toBeNull();
});

it('a stop they get while it is open stands by its time until the route has it, also when the route cannot be read again', async () => {
  const { rerender } = render(sheet());
  await reached();
  const load = answers.techs;
  answers.techs = down;
  jobs = [...jobs, job('new', { window_start: '11:00:00', window_end: '12:00:00' })];
  rerender(sheet());
  const byTime = ['Sample early9:00–10:00 AM', 'Sample new11:00 AM–12:00 PM', 'Sample late1:00–3:00 PM'];
  expect(lines('Next')).toEqual(byTime);
  // The phone number is still the one they had.
  expect(await screen.findByText('The order of the stops did not load.')).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Call' })).toBeInTheDocument();
  expect(lines('Next')).toEqual(byTime);
  answers.techs = () => ({ ...load(), route: [{ job_id: 'at' }, { job_id: 'new' }, { job_id: 'late' }, { job_id: 'early' }] });
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  await waitFor(() => expect(lines('Next')[0]).toBe('Sample new11:00 AM–12:00 PM'));
  expect(screen.queryByRole('alert')).toBeNull();
});

it('says nothing of an order when at most one stop is left', async () => {
  jobs = jobs.slice(0, 2);
  answers.techs = down;
  render(sheet());
  expect(await screen.findByText('The phone number did not load.')).toBeInTheDocument();
});

it('marking them out reads the board again', async () => {
  const onAbsenceChanged = vi.fn();
  render(sheet({}, { onAbsenceChanged }));
  await reached();
  expect(section.now.tech).toMatchObject({ id: 't1', name: 'Tech One' });
  section.now.onChanged();
  expect(onAbsenceChanged).toHaveBeenCalledTimes(1);
});

it('marking them out comes last; for someone who is out, why they are comes first and stands for Now', async () => {
  const parts = () => screen.getAllByRole('region').map((part) => part.getAttribute('aria-label'));
  const { rerender } = render(sheet());
  await reached();
  expect(parts()).toEqual(['Now', 'Next', 'Out today']);
  rerender(sheet({ out_today: true }));
  expect(parts()).toEqual(['Now', 'Out today', 'Stops']);
  rerender(sheet({ status: 'idle', current_job_id: null, out_today: true }));
  expect(parts()).toEqual(['Out today', 'Stops']);
});
