// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const adminFetch = vi.hoisted(() => vi.fn());
vi.mock('../../utils/admin-fetch', () => ({ adminFetch }));
import PlanSheet from './PlanSheet';

const STOP = { id: 'v1', customerName: 'Dana Sample' };
const PLAN = { repeat: 'quarterly', repeats: ['bimonthly', 'monthly'], price: 117, from: '2027-02-03' };
const PREVIEW = { version: 'abc', keptVisit: { date: '2027-02-03', perVisit: 117 }, replacedVisits: ['2027-05-03'], newVisits: ['2027-03-03', '2027-04-03'] };
let put;
const open = (plan = PLAN, props = {}) => {
  adminFetch.mockReset().mockImplementation(async (path, options) => (options ? put(JSON.parse(options.body)) : plan));
  render(<PlanSheet service={STOP} onClose={() => {}} {...props} />);
  return screen.findByLabelText('Price per visit ($)');
};
const button = (name) => screen.getByRole('button', { name });
beforeEach(() => { put = vi.fn().mockResolvedValue({ success: true }); });
afterEach(cleanup);

it('saves a new price for the coming visits', async () => {
  const onChanged = vi.fn();
  const price = await open(PLAN, { onChanged });
  expect(price).toHaveValue('117');
  expect(screen.getByText('From the Feb 3 visit on.')).toBeInTheDocument();
  expect(button('Save')).toBeDisabled();
  fireEvent.change(price, { target: { value: '1.234' } });
  expect(button('Save')).toBeDisabled();
  fireEvent.change(price, { target: { value: '99.50' } });
  fireEvent.click(button('Save'));
  expect(await screen.findByText('The plan is changed. The office knows.')).toBeInTheDocument();
  expect(put).toHaveBeenCalledExactlyOnceWith({ repeat: 'quarterly', price: 99.5, was: 117 });
  expect(onChanged).toHaveBeenCalledOnce();
});

it('shows the new dates before a new frequency saves, and asks again when a choice changes', async () => {
  put.mockImplementation(async ({ version }) => (version ? { success: true } : { preview: PREVIEW }));
  const price = await open();
  expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual(['Every month', 'Every 2 months', 'Every 3 months']);
  fireEvent.change(screen.getByLabelText('How often'), { target: { value: 'monthly' } });
  fireEvent.click(button('Next'));
  expect(await screen.findByText('New visits: Mar 3, Apr 3')).toBeInTheDocument();
  expect(screen.getByText('Removed: May 3')).toBeInTheDocument();
  expect(screen.getByText('Feb 3 stays as booked, at $117.00.')).toBeInTheDocument();
  fireEvent.change(price, { target: { value: '80' } });
  expect(screen.queryByText('New visits: Mar 3, Apr 3')).toBeNull();
  fireEvent.click(button('Next'));
  await screen.findByText('New visits: Mar 3, Apr 3');
  fireEvent.click(button('Save'));
  await screen.findByText('The plan is changed. The office knows.');
  expect(put).toHaveBeenLastCalledWith({ repeat: 'monthly', price: 80, was: 117, version: 'abc' });
});

it('has no frequency when the office changes it, and says why a save was refused', async () => {
  put.mockRejectedValue(new Error('The May 3 visit is prepaid.'));
  const price = await open({ ...PLAN, repeats: [] });
  expect(screen.queryByLabelText('How often')).toBeNull();
  fireEvent.change(price, { target: { value: '90' } });
  fireEvent.click(button('Save'));
  expect(await screen.findByText('The May 3 visit is prepaid.')).toBeInTheDocument();
  expect(price).toHaveValue('90');
});
