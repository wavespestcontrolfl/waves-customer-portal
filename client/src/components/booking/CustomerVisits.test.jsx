// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import CustomerVisits from './CustomerVisits';

const apiMock = vi.hoisted(() => ({ getSchedule: vi.fn() }));
vi.mock('../../utils/api', () => ({ api: apiMock, default: apiMock }));

const pest = { id: 'p1', serviceType: 'Pest Control', date: '2027-01-12', windowStart: '09:00:00', windowEnd: '10:00:00', rescheduleUrl: '/reschedule/tok-p1' };
const lawn = { id: 'l1', serviceType: 'Lawn Care', date: '2027-01-21', windowStart: '13:00', rescheduleUrl: '/reschedule/tok-l1' };
const show = (payload, customer = { id: 'c1' }) => {
  apiMock.getSchedule.mockResolvedValue({ reservice: null, upcoming: [], ...payload });
  render(<MemoryRouter><CustomerVisits customer={customer} /></MemoryRouter>);
};

beforeEach(() => { apiMock.getSchedule.mockReset(); });
afterEach(cleanup);

describe('CustomerVisits', () => {
  it('shows the next visit for each service with its two-hour arrival window and its own reschedule page', async () => {
    show({ upcoming: [pest, lawn, { ...pest, id: 'p2', date: '2027-04-13', rescheduleUrl: '/reschedule/tok-p2' }] });
    expect(await screen.findByText('Tuesday, January 12')).toBeInTheDocument();
    expect(screen.getByText('Arriving 9:00-11:00 AM')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Reschedule: Pest Control' })).toHaveAttribute('href', '/reschedule/tok-p1');
    expect(screen.getByRole('link', { name: 'Reschedule: Lawn Care' })).toHaveAttribute('href', '/reschedule/tok-l1');
    expect(screen.queryByText('Tuesday, April 13')).not.toBeInTheDocument();
  });

  it('keeps two services apart when one still carries the other\'s old label', async () => {
    show({ upcoming: [
      { ...pest, id: 'b1', serviceType: 'Rodent Trapping', serviceDisplayName: 'Rodent Bait Stations', rescheduleUrl: '/reschedule/tok-b1' },
      { ...pest, id: 't1', serviceType: 'Rodent Trapping', serviceDisplayName: null, rescheduleUrl: '/reschedule/tok-t1' },
    ] });
    expect(await screen.findByRole('link', { name: 'Reschedule: Rodent Bait Stations' })).toHaveAttribute('href', '/reschedule/tok-b1');
    expect(screen.getByRole('link', { name: 'Reschedule: Rodent Trapping' })).toHaveAttribute('href', '/reschedule/tok-t1');
  });

  it.each([
    [['pest'], 'Pests back between visits?'],
    [['lawn'], 'Lawn trouble between visits?'],
    [['pest', 'lawn'], 'Pests or lawn trouble back between visits?'],
  ])('offers the free re-service for %j', async (lanes, title) => {
    show({ upcoming: [pest], reservice: { url: '/reservice/tok-r', lanes } });
    expect(await screen.findByRole('heading', { name: title })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Book a free re-service' })).toHaveAttribute('href', '/reservice/tok-r');
  });

  it('offers no re-service when the plan has none, and call or text when nothing is scheduled', async () => {
    show({});
    expect(await screen.findByRole('heading', { name: 'No visits scheduled' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Call' })).toHaveAttribute('href', 'tel:+19412975749');
    expect(screen.getByRole('link', { name: 'Text' })).toHaveAttribute('href', 'sms:+19412975749');
    expect(screen.queryByRole('link', { name: 'Book a free re-service' })).not.toBeInTheDocument();
  });

  it('never shows the stored date while the customer still has to pick one', async () => {
    show({ upcoming: [{ ...pest, customerPickBy: '2027-01-10T17:00:00Z' }] });
    expect(await screen.findByText('New day: your pick')).toBeInTheDocument();
    expect(screen.queryByText('Tuesday, January 12')).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Pick a time: Pest Control' })).toHaveAttribute('href', '/reschedule/tok-p1');
  });

  it('shows the day-only note in place of a time, and texts the office when a visit has no reschedule page', async () => {
    show({ upcoming: [{ ...pest, windowStart: null, day_only: true, arrival_note: 'We text your arrival time the day before', rescheduleUrl: null }] });
    expect(await screen.findByText('We text your arrival time the day before')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Reschedule: Pest Control' })).toHaveAttribute('href', 'sms:+19412975749');
  });

  it.each([
    ['view-only contact', { id: 'c1', actor: { kind: 'contact' } }],
    ['cancelled customer', { id: 'c1', cancelled: true }],
  ])('a %s sees the visit without a reschedule button', async (_who, customer) => {
    show({ upcoming: [pest] }, customer);
    expect(await screen.findByText('Tuesday, January 12')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Reschedule/ })).not.toBeInTheDocument();
  });

  it('a failed read says so and can be retried, and never claims there are no visits', async () => {
    apiMock.getSchedule.mockRejectedValueOnce(new Error('down')).mockResolvedValueOnce({ upcoming: [pest] });
    render(<MemoryRouter><CustomerVisits customer={{ id: 'c1' }} /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));
    expect(screen.queryByText('No visits scheduled')).not.toBeInTheDocument();
    expect(await screen.findByText('Tuesday, January 12')).toBeInTheDocument();
  });
});
