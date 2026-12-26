// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { useState } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { adminFetch } from '../../utils/admin-fetch';
import useVisitLink from './useVisitLink';

vi.mock('../../utils/admin-fetch', () => ({ adminFetch: vi.fn() }));
const NOTICE = { id: 'n1', type: 'follow_through_tracking', payload: { visit_id: 'v2' } };
const day = (...ids) => ({ date: '2026-12-24', services: ids.map((id) => ({ id })) });
const onOpen = vi.fn(); const fetchDay = vi.fn();
let go; let savedAt;

function Page() {
  const [params, setParams] = useSearchParams();
  const [date, setDate] = useState('2026-12-24');
  const [viewMode, setViewMode] = useState('day');
  const [selected, setSelected] = useState(null);
  go = useNavigate();
  const { arrival, missingVisit } = useVisitLink({ params, setParams, loading: false, data: { ...day('v1'), date, savedAt }, date, viewMode, setDate, setViewMode, fetchDay, selected, onOpen });
  return <><output data-testid="url">{useLocation().search}</output><output data-testid="arrival">{arrival?.id}</output><output data-testid="day">{date}</output><button onClick={() => setDate('2026-12-25')}>Next day</button><button onClick={() => setSelected({ id: 'v1' })}>Open v1</button>{missingVisit}</>;
}
const open = (search) => render(<MemoryRouter initialEntries={[`/admin/dispatch?${search}`]}><Page /></MemoryRouter>);
afterEach(cleanup);
beforeEach(() => { vi.clearAllMocks(); savedAt = undefined; adminFetch.mockResolvedValue({ notifications: [NOTICE] }); });

it.each([
  ['the day', undefined, 'Visit not on this day'],
  ['the copy this phone saved', '2026-12-24T12:00:00Z', 'Could not load this visit'],
])('a plain link opens from %s on screen, or says why it cannot, with no extra read', (_n, saved, title) => {
  savedAt = saved;
  open('date=2026-12-24&appointment=v1');
  expect(onOpen.mock.calls[0][0]).toEqual({ id: 'v1' });
  act(() => go('/admin/dispatch?date=2026-12-24&appointment=v9'));
  expect(screen.getByRole('dialog', { name: title })).toBeInTheDocument();
  expect(fetchDay).not.toHaveBeenCalled(); expect(adminFetch).not.toHaveBeenCalled();
});

it('an alert reads its day again, so a visit added a minute ago opens with its arrival alert, once', async () => {
  fetchDay.mockResolvedValue(day('v1', 'v2'));
  open('tab=schedule&date=2026-12-24&appointment=v2&alert=arrival');
  await waitFor(() => expect(onOpen).toHaveBeenCalledTimes(1));
  expect(onOpen.mock.calls[0][0]).toEqual({ id: 'v2' });
  expect(fetchDay).toHaveBeenCalledWith('2026-12-24', { silent: true });
  expect(screen.getByTestId('arrival')).toHaveTextContent('n1');
  expect(screen.getByTestId('url').textContent).toBe('?tab=schedule&date=2026-12-24');
});

it.each([['cannot be read again', null], ['is the copy this phone saved', { ...day('v1'), savedAt: '2026-12-24T12:00:00Z' }]])('opens a visit already on screen without its alert when the day %s', async (_n, read) => {
  adminFetch.mockResolvedValue({ notifications: [{ ...NOTICE, payload: { visit_id: 'v1' } }] }); fetchDay.mockResolvedValue(read);
  open('date=2026-12-24&appointment=v1&alert=arrival');
  await waitFor(() => expect(onOpen).toHaveBeenCalled());
  expect(screen.getByTestId('arrival')).toHaveTextContent(/^$/);
});

it('opens the visit when the alerts cannot be read', async () => {
  adminFetch.mockRejectedValue(new Error('offline')); fetchDay.mockResolvedValue(day('v2'));
  open('date=2026-12-24&appointment=v2&alert=arrival');
  await waitFor(() => expect(onOpen).toHaveBeenCalled());
  expect(screen.getByTestId('arrival')).toHaveTextContent(/^$/);
});

it.each([['moved away', day('v1'), 'Visit not on this day'], ['unread', null, 'Could not load this visit'],
  ['not in the copy this phone saved', { ...day('v1'), savedAt: '2026-12-24T12:00:00Z' }, 'Could not load this visit']])('says so when the visit is %s, and keeps the page', async (_n, fresh, title) => {
  fetchDay.mockResolvedValue(fresh);
  open('date=2026-12-24&appointment=v2&alert=visit');
  expect(await screen.findByRole('dialog', { name: title })).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Done' }));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(onOpen).not.toHaveBeenCalled();
});

it('a plain link opened meanwhile wins over the late alert', async () => {
  let answer; fetchDay.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
  open('date=2026-12-24&appointment=v2&alert=visit');
  await waitFor(() => expect(fetchDay).toHaveBeenCalled());
  act(() => go('/admin/dispatch?date=2026-12-24&appointment=v1'));
  await act(async () => answer(day('v1', 'v2')));
  expect(onOpen.mock.calls.map(([visit]) => visit.id)).toEqual(['v1']);
});

it.each(['Next day', 'Open v1'])('a late answer opens nothing after the person tapped %s', async (tap) => {
  let answer; fetchDay.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
  open('date=2026-12-24&appointment=v2&alert=visit');
  await waitFor(() => expect(fetchDay).toHaveBeenCalled());
  fireEvent.click(screen.getByRole('button', { name: tap }));
  await act(async () => answer(day('v2')));
  expect(onOpen).not.toHaveBeenCalled(); expect(screen.queryByRole('dialog')).toBeNull();
});

it('goes to the alert day first', async () => {
  open('date=2026-12-26&appointment=v2&alert=visit'); fetchDay.mockResolvedValue(day('v2'));
  await waitFor(() => expect(screen.getByTestId('day')).toHaveTextContent('2026-12-26'));
  expect(fetchDay).toHaveBeenCalledWith('2026-12-26', { silent: true });
});
