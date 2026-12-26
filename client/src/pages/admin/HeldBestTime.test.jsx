// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import HeldBestTime from './HeldBestTime';
import { addETDays, etDateString } from '../../lib/timezone';

const today = etDateString();
const row = { call_log_id: 'c1', kind: 'needs_time', date_et: today, customer_id: 'cust-1', customer_pin: { lat: 27.4, lng: -82.5 }, service: 'General Pest Control', daypart: null };
const slot = (start_time, date = '2026-12-24') => ({ date, start_time });

function stub(slots, ok = true) {
  const fetcher = vi.fn(async () => ({ ok, json: async () => ({ slots }) }));
  vi.stubGlobal('fetch', fetcher);
  return fetcher;
}
const bodyOf = (fetcher) => JSON.parse(fetcher.mock.calls[0][1].body);
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('HeldBestTime', () => {
  it('shows the best-ranked opening of the next week for a caller with no day', async () => {
    const fetcher = stub([slot('14:00'), slot('09:00')]);
    render(<HeldBestTime row={row} />);
    expect(await screen.findByText('Best time Thu, Dec 24, 2:00 PM')).toBeInTheDocument();
    expect(bodyOf(fetcher)).toMatchObject({ customerId: 'cust-1', serviceType: 'General Pest Control', dateFrom: today, dateTo: etDateString(addETDays(new Date(), 7)) });
  });

  it('takes the place of "Needs a time", and an overdue row keeps its own line too', async () => {
    stub([slot('09:00')]);
    const { rerender } = render(<HeldBestTime row={row}><span>Needs a time</span></HeldBestTime>);
    expect(screen.getByText('Needs a time')).toBeInTheDocument();
    await screen.findByText(/^Best time/);
    expect(screen.queryByText('Needs a time')).not.toBeInTheDocument();
    rerender(<HeldBestTime row={{ ...row, overdue: true }}><span>Overdue</span></HeldBestTime>);
    await screen.findByText(/^Best time/);
    expect(screen.getByText('Overdue')).toBeInTheDocument();
  });

  it('keeps the part of the day asked for in view when the best time is outside it', async () => {
    stub([slot('09:00')]);
    const { rerender } = render(<HeldBestTime row={{ ...row, daypart: 'evening' }}><span>asked for the evening</span></HeldBestTime>);
    await screen.findByText(/^Best time/);
    expect(screen.getByText('asked for the evening')).toBeInTheDocument();
    rerender(<HeldBestTime row={{ ...row, daypart: 'morning' }}><span>asked for the morning</span></HeldBestTime>);
    await screen.findByText(/^Best time/);
    expect(screen.queryByText('asked for the morning')).not.toBeInTheDocument();
  });

  it('asks only for the day the caller named', async () => {
    const fetcher = stub([slot('09:00')]);
    render(<HeldBestTime row={{ ...row, kind: 'day_only' }} />);
    await screen.findByText(/^Best time/);
    expect(bodyOf(fetcher)).toMatchObject({ dateFrom: today, dateTo: today });
  });

  it('searches the next week for an overdue row, whatever its day was', async () => {
    const fetcher = stub([slot('09:00')]);
    render(<HeldBestTime row={{ ...row, kind: 'day_only', overdue: true, date_et: '2026-01-02' }} />);
    await screen.findByText(/^Best time/);
    expect(bodyOf(fetcher)).toMatchObject({ dateFrom: today, dateTo: etDateString(addETDays(new Date(), 7)) });
  });

  it('prefers the part of the day asked for, and falls back to the best of all', async () => {
    stub([slot('14:00'), slot('09:00')]);
    const { rerender } = render(<HeldBestTime row={{ ...row, daypart: 'morning' }} />);
    expect(await screen.findByText('Best time Thu, Dec 24, 9:00 AM')).toBeInTheDocument();
    rerender(<HeldBestTime row={{ ...row, daypart: 'evening' }} />);
    expect(await screen.findByText('Best time Thu, Dec 24, 2:00 PM')).toBeInTheDocument();
  });

  it('asks the server for starts from the hour asked for, and for any hour only when none fits', async () => {
    const fetcher = stub([slot('13:00')]);
    const { rerender } = render(<HeldBestTime row={{ ...row, daypart: 'afternoon' }} />);
    expect(await screen.findByText('Best time Thu, Dec 24, 1:00 PM')).toBeInTheDocument();
    expect(fetcher.mock.calls.map(([, init]) => JSON.parse(init.body).notBeforeMin)).toEqual([720]);
    fetcher.mockClear();
    rerender(<HeldBestTime row={{ ...row, daypart: 'evening' }} />);
    await waitFor(() => expect(fetcher.mock.calls.map(([, init]) => JSON.parse(init.body).notBeforeMin)).toEqual([1020, 0]));
  });

  // Spending guard: without coordinates the server would pay Google to look the address up.
  it('always sends the stored map location', async () => {
    const fetcher = stub([slot('09:00')]);
    render(<HeldBestTime row={row} />);
    await screen.findByText(/^Best time/);
    expect(bodyOf(fetcher)).toMatchObject({ lat: 27.4, lng: -82.5 });
    expect(bodyOf(fetcher)).not.toHaveProperty('address');
  });

  // Spending guard: these are the request fields that let the server buy Google road times.
  it('never asks for a search that can buy Google road times', async () => {
    const fetcher = stub([slot('09:00')]);
    render(<HeldBestTime row={row} />);
    await screen.findByText(/^Best time/);
    const body = bodyOf(fetcher);
    expect(body.hint).toBe(true);
    ['summary', 'openTimes', 'bestRows', 'arrivalWindows', 'quickMove', 'pickedStart', 'compareTechs'].forEach((key) => expect(body).not.toHaveProperty(key));
  });

  it.each([
    ['an agreed time', { kind: 'confirmed' }],
    ['a move', { kind: 'move_day_only' }],
    ['a caller who is no customer yet', { customer_id: null, customer_pin: null }],
    ['a customer with no stored map location', { customer_pin: null }],
    ['a past day', { kind: 'day_only', date_et: '2026-01-02' }],
  ])('asks nothing for %s', async (_name, change) => {
    const fetcher = stub([slot('09:00')]);
    const { container } = render(<HeldBestTime row={{ ...row, ...change }} />);
    await new Promise((resolve) => { setTimeout(resolve, 20); });
    expect(fetcher).not.toHaveBeenCalled();
    expect(container).toBeEmptyDOMElement();
  });

  it.each([['no opening', [], true], ['a failed search', [slot('09:00')], false]])('shows nothing for %s', async (_name, slots, ok) => {
    const fetcher = stub(slots, ok);
    const { container } = render(<HeldBestTime row={row} />);
    await waitFor(() => expect(fetcher).toHaveBeenCalled());
    await new Promise((resolve) => { setTimeout(resolve, 20); });
    expect(container).toBeEmptyDOMElement();
  });
});
