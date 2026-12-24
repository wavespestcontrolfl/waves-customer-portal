// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
vi.mock('../../utils/admin-fetch', async (original) => ({ ...(await original()), adminFetch: vi.fn() }));
import { adminFetch } from '../../utils/admin-fetch';
import FirstVisitCheck from './FirstVisitCheck';

const bodies = () => adminFetch.mock.calls.map(([url, o]) => [url, JSON.parse(o.body)]);
const tap = (name) => fireEvent.click(screen.getByRole('button', { name }));
beforeEach(() => { adminFetch.mockReset(); });
afterEach(cleanup);

it('the technician reports a wrong house and can undo it', async () => {
  adminFetch.mockResolvedValue({ ok: true });
  render(<FirstVisitCheck service={{ id: 'v1', firstVisit: true, wrongHouse: false, address: '418 Oak St' }} />);
  tap('Wrong house');
  await screen.findByText('Wrong house: the office has an alert');
  tap('Undo, this is the right house');
  await screen.findByText('First visit: check the house number');
  expect(bodies().map(([url, body]) => [url, body.wrong])).toEqual([['/tech/sos/wrong-house', true], ['/tech/sos/wrong-house', false]]);
  cleanup();
  render(<FirstVisitCheck service={{ id: 'v1' }} />);
  expect(screen.queryByTestId('first-visit-check')).toBeNull();
});

it('Wrong house tells the route, and the route row is what a reopened stop shows', async () => {
  adminFetch.mockResolvedValue({ ok: true });
  const onWrong = vi.fn();
  const row = { id: 'v1', firstVisit: true, wrongHouse: false, address: '418 Oak St' };
  const { rerender } = render(<FirstVisitCheck service={row} onChanged={onWrong} />);
  tap('Wrong house');
  await waitFor(() => expect(onWrong).toHaveBeenCalledWith('v1', true));
  rerender(<FirstVisitCheck service={{ ...row, wrongHouse: true }} onChanged={onWrong} />);
  rerender(<FirstVisitCheck service={row} onChanged={onWrong} />);
  expect(screen.getByText('First visit: check the house number')).toBeTruthy();
});
