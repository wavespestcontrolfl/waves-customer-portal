// @vitest-environment jsdom
// Edit appointment when the visit is linked with another job that day (owner 2026-12-30): a save that moves it asks
// "Move both" or "Move lawn only"; any other save asks nothing.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { EditServiceModal } from './SchedulePage';

vi.mock('../../components/schedule/useSlotConflicts', () => ({ useSlotConflicts: () => ({ conflicts: [] }) }));
vi.mock('../../components/schedule/useBestTimes', () => ({ useBestTimes: () => ({ pickedByTech: [] }) }));
vi.mock('../../components/schedule/SameDayJobs', () => ({ default: ({ visitId }) => <div>Same-day jobs of {visitId}</div> }));

const service = { id: 'lawn', customerId: 'c1', customerName: 'Fixture account', serviceType: 'Lawn Care', scheduledDate: '2035-01-02', windowStart: '08:00', windowEnd: '09:00', status: 'confirmed', notes: 'Existing note' };
const jobs = [{ id: 'lawn', service: 'Lawn Care', start: '08:00' }, { id: 'pest', service: 'Pest Control', start: '09:00', plan: true }];
let linked;
let refusal;
const saves = () => fetch.mock.calls.filter(([url]) => url.endsWith('/update-details')).map(([, options]) => JSON.parse(options.body));
const asks = () => fetch.mock.calls.filter(([url]) => url.includes('move-together')).length;

beforeEach(() => {
  linked = { stamp: 's', day: '2035-01-02', jobs };
  refusal = null;
  vi.stubGlobal('scrollTo', vi.fn());
  vi.stubGlobal('fetch', vi.fn(async (url) => {
    if (url.endsWith('/update-details') && refusal) return { ok: false, status: 409, json: async () => refusal, text: async () => JSON.stringify(refusal) };
    return { ok: true, json: async () => { if (url.includes('move-together')) return { together: linked }; if (url.includes('series-move-preview')) return { enabled: true, collective: true, movableCount: 4, occurrenceIds: ['lawn', 'l2', 'l3', 'l4'] }; return url.endsWith('/admin/discounts') ? [] : {}; } };
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const save = async (change) => {
  const onSaved = vi.fn();
  render(<EditServiceModal service={service} technicians={[]} onClose={vi.fn()} onSaved={onSaved} />);
  fireEvent.change(screen.getByDisplayValue(change[0]), { target: { value: change[1] } });
  const button = screen.getByRole('button', { name: 'Save', exact: true });
  await waitFor(() => expect(button).toBeEnabled(), { timeout: 2000 });
  if (change[2] !== 'quiet') await waitFor(() => expect(asks()).toBeGreaterThan(0));
  fireEvent.click(button);
  return { onSaved, button };
};
const question = () => screen.findByRole('dialog', { name: 'Move linked jobs' });

it('a new date asks first, and "Move both" saves with every linked job', async () => {
  const { onSaved } = await save(['2035-01-02', '2035-01-03']);
  const dialog = await question();
  expect(saves()).toHaveLength(0);
  expect(within(dialog).getByText('Linked with Pest Control, 9 AM')).toBeInTheDocument();
  expect(within(dialog).getByText('Move both leaves later visits where they are.')).toBeInTheDocument();
  const both = within(dialog).getByRole('button', { name: 'Move both' });
  await waitFor(() => expect(both).toBeEnabled());
  fireEvent.click(both);
  await waitFor(() => expect(onSaved).toHaveBeenCalled());
  expect(saves()).toEqual([expect.objectContaining({ linkedStamp: 's', scheduledDate: '2035-01-03' })]);
});

it('"Move lawn only" is the save as it was', async () => {
  await save(['2035-01-02', '2035-01-03']);
  const one = within(await question()).getByRole('button', { name: 'Move lawn only' });
  await waitFor(() => expect(one).toBeEnabled());
  fireEvent.click(one);
  await waitFor(() => expect(saves()).toHaveLength(1));
  expect(saves()[0]).not.toHaveProperty('linkedStamp');
});

it.each(['Cancel', 'Close'])('%s saves nothing and keeps the form', async (name) => {
  await save(['2035-01-02', '2035-01-03']);
  fireEvent.click(within(await question()).getByRole('button', { name }));
  expect(screen.queryByRole('dialog', { name: 'Move linked jobs' })).toBeNull();
  expect(screen.getByDisplayValue('2035-01-03')).toBeInTheDocument();
  expect(saves()).toHaveLength(0);
});

it('jobs that changed since: the form stays, says why, and the next Save asks about the jobs as they are now', async () => {
  refusal = { error: 'These jobs changed. Check the list and try again.', code: 'jobs_changed' };
  const { button } = await save(['2035-01-02', '2035-01-03']);
  const both = within(await question()).getByRole('button', { name: 'Move both' });
  await waitFor(() => expect(both).toBeEnabled());
  linked = { ...linked, stamp: 'new' };
  fireEvent.click(both);
  expect(await screen.findByText(/These jobs changed/)).toBeInTheDocument();
  await waitFor(() => expect(asks()).toBe(2));
  refusal = null;
  await waitFor(() => expect(button).toBeEnabled());
  fireEvent.click(button);
  const again = within(await question()).getByRole('button', { name: 'Move both' });
  await waitFor(() => expect(again).toBeEnabled());
  fireEvent.click(again);
  await waitFor(() => expect(saves()).toHaveLength(2));
  expect(saves()[1].linkedStamp).toBe('new');
});

it('a save that moves nothing, or a visit with no linked job, asks nothing', async () => {
  const first = await save(['Existing note', 'New note', 'quiet']);
  await waitFor(() => expect(first.onSaved).toHaveBeenCalled());
  expect(asks()).toBe(0);
  cleanup();
  linked = null;
  const second = await save(['2035-01-02', '2035-01-03']);
  await waitFor(() => expect(second.onSaved).toHaveBeenCalled());
  expect(screen.queryByRole('dialog', { name: 'Move linked jobs' })).toBeNull();
});

it('the later visits a plan move takes along are said of the button that moves them', async () => {
  render(<EditServiceModal service={{ ...service, isRecurring: true }} technicians={[]} onClose={vi.fn()} onSaved={vi.fn()} />);
  fireEvent.change(screen.getByDisplayValue('2035-01-02'), { target: { value: '2035-01-03' } });
  await waitFor(() => expect(screen.getByTestId('series-move-notice')).toHaveTextContent(/^Move lawn only: Moves this visit and 3 later visits/));
});

it('shows the Same-day jobs box', () => {
  render(<EditServiceModal service={service} technicians={[]} onClose={vi.fn()} onSaved={vi.fn()} />);
  expect(screen.getByText('Same-day jobs of lawn')).toBeInTheDocument();
});
