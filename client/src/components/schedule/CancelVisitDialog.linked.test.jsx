// @vitest-environment jsdom
// Linked jobs in the cancel window (owner 2026-12-30): both, or only this one, as two equal buttons.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

vi.mock('../../lib/adminFetch', () => ({ adminFetch: vi.fn() }));
vi.mock('../../lib/cardHoldCancel', () => ({
  confirmCardHoldFeeChoice: vi.fn(async () => ({ proceed: true, waiveCardHoldFee: false })),
  fetchCardHoldCancelPreview: vi.fn(async () => null),
}));
import { adminFetch } from '../../lib/adminFetch';
import { confirmCardHoldFeeChoice } from '../../lib/cardHoldCancel';
import CancelVisitDialog from './CancelVisitDialog';

const service = { id: 'v1', customerName: 'Dana Example', serviceType: 'Lawn Care', scheduledDate: '2027-01-13', windowStart: '09:00', windowEnd: '10:00' };
const LAWN = { id: 'v1', service: 'Lawn Care', start: '09:00:00', price: 62 };
const PEST = { id: 'v2', service: 'Quarterly Pest Control', start: '10:00:00', price: 110 };
const offerOf = (...jobs) => ({ stamp: 's1', feeVisitIds: ['v1'], day: '2027-01-14', jobs });
const answer = (body, ok = true, status = 200) => ({ ok, status, json: async () => body });
let offer;
let save;
const onDone = vi.fn();
const button = (name) => screen.getByRole('button', { name });
const sent = () => adminFetch.mock.calls.filter(([, options]) => options?.body).map(([url, options]) => [url, options.body]);
const asked = () => adminFetch.mock.calls.filter(([url, options]) => url.endsWith('/cancel-together') && !options).length;
const open = (props) => render(<CancelVisitDialog service={service} series={false} origin="test" onClose={() => {}} onDone={onDone} {...props} />);

beforeEach(() => {
  vi.clearAllMocks();
  confirmCardHoldFeeChoice.mockImplementation(async () => ({ proceed: true, waiveCardHoldFee: false }));
  offer = async () => answer({ together: offerOf(LAWN, PEST) });
  save = async () => answer({ success: true });
  adminFetch.mockImplementation((url, options) => (url.endsWith('/cancel-together') && !options ? offer() : save()));
});
afterEach(cleanup);

it('names both jobs, and "Cancel both" sends what was shown', async () => {
  open();
  fireEvent.click(await screen.findByRole('button', { name: 'Cancel both' }));
  await waitFor(() => expect(onDone).toHaveBeenCalledWith(service));
  expect(screen.getByText('9 AM · Lawn Care')).toBeTruthy();
  expect(screen.getByText('Thu, Jan 14')).toBeTruthy(); // the list's own day, not the one the opener had
  expect(screen.getByText('10 AM · Quarterly Pest Control')).toBeTruthy();
  expect(sent()).toEqual([['/admin/dispatch/v1/cancel-together', { stamp: 's1', notifyCustomer: true, waiveCardHoldFee: false, waiveFeeFor: [], notes: 'Cancelled from test' }]]);
});

it('neither button is the default: they look the same', async () => {
  open();
  const both = await screen.findByRole('button', { name: 'Cancel both' });
  expect(both.className).toBe(button('Cancel lawn only').className);
});

it('"Cancel lawn only" cancels that one job, as before', async () => {
  open();
  fireEvent.click(await screen.findByRole('button', { name: 'Cancel lawn only' }));
  await waitFor(() => expect(onDone).toHaveBeenCalled());
  expect(sent()).toEqual([['/admin/dispatch/v1/status', expect.objectContaining({ status: 'cancelled', scope: 'this_only' })]]);
  expect(sent()[0][1].stamp).toBeUndefined();
});

it.each([
  ['three jobs', [LAWN, PEST, { id: 'v3', service: 'Termite Bait Station', start: '11:00:00', price: null }], 'Cancel all 3', 'Cancel lawn only'],
  ['two of the same kind', [LAWN, { ...LAWN, id: 'v2', start: '10:30:00' }], 'Cancel both', 'Cancel 9 AM only'],
  ['two that read the same', [LAWN, { ...LAWN, id: 'v2' }], 'Cancel both', 'Cancel only this one'],
])('%s', async (_what, jobs, all, one) => {
  offer = async () => answer({ together: offerOf(...jobs) });
  open();
  expect(await screen.findByRole('button', { name: all })).toBeTruthy();
  expect(button(one)).toBeTruthy();
});

it('the other job carries the one fee: both verdicts show, and "both" asks about that one', async () => {
  offer = async () => answer({ together: { ...offerOf(LAWN, PEST), feeVisitIds: ['v2'] } });
  open();
  fireEvent.click(await screen.findByRole('button', { name: 'Cancel both' }));
  await waitFor(() => expect(sent()).toHaveLength(1));
  expect(confirmCardHoldFeeChoice).toHaveBeenCalledWith('v2', { scope: 'this_only' });
  expect(screen.getAllByTestId('cancel-fee-notice').map((notice) => notice.firstChild.textContent)).toEqual(['Cancel both: Saved card', 'Cancel lawn only: Saved card']);
});

it('two homes, two cards: each is asked about, and only the waived one is waived', async () => {
  const at = (job, place) => ({ ...job, place });
  offer = async () => answer({ together: { ...offerOf(at(LAWN, '12 Palm Ave'), at(PEST, '48 Shell St')), feeVisitIds: ['v1', 'v2'] } });
  confirmCardHoldFeeChoice.mockImplementation(async (id) => ({ proceed: true, waiveCardHoldFee: id === 'v2' }));
  open();
  fireEvent.click(await screen.findByRole('button', { name: 'Cancel both' }));
  await waitFor(() => expect(sent()).toHaveLength(1));
  expect(sent()[0][1].waiveFeeFor).toEqual(['v2']);
  expect(confirmCardHoldFeeChoice.mock.calls.map(([, { about }]) => about)).toEqual(['Lawn Care, 12 Palm Ave', 'Quarterly Pest Control, 48 Shell St']);
  expect(screen.getByText('48 Shell St')).toBeTruthy();
});

it('backing out of the second card keeps both visits', async () => {
  offer = async () => answer({ together: { ...offerOf(LAWN, PEST), feeVisitIds: ['v1', 'v2'] } });
  confirmCardHoldFeeChoice.mockImplementation(async (id) => ({ proceed: id === 'v1', waiveCardHoldFee: false }));
  open();
  fireEvent.click(await screen.findByRole('button', { name: 'Cancel both' }));
  await waitFor(() => expect(confirmCardHoldFeeChoice).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(button('Cancel both').disabled).toBe(false));
  expect(sent()).toEqual([]);
});

it('nothing can be pressed before the window knows about the other job', async () => {
  let arrive;
  offer = () => new Promise((resolve) => { arrive = () => resolve(answer({ together: offerOf(LAWN, PEST) })); });
  open();
  expect(button('Cancel appointment').disabled).toBe(true);
  arrive();
  expect((await screen.findByRole('button', { name: 'Cancel both' })).disabled).toBe(false);
});

it('the jobs changed: it says so, cancels nothing and reads the list again', async () => {
  save = async () => answer({ error: 'These jobs changed. Check the list and try again.', code: 'jobs_changed' }, false, 409);
  open();
  fireEvent.click(await screen.findByRole('button', { name: 'Cancel both' }));
  expect((await screen.findByRole('alert')).textContent).toContain('These jobs changed');
  await waitFor(() => expect(asked()).toBe(2));
  expect(onDone).not.toHaveBeenCalled();
});

it('the answer was lost: pressing again sends the same request', async () => {
  save = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(answer({ success: true }));
  open();
  fireEvent.click(await screen.findByRole('button', { name: 'Cancel both' }));
  await screen.findByRole('alert');
  await waitFor(() => expect(button('Cancel both').disabled).toBe(false));
  fireEvent.click(button('Cancel both'));
  await waitFor(() => expect(onDone).toHaveBeenCalled());
  expect(sent()[1]).toEqual(sent()[0]);
  expect(confirmCardHoldFeeChoice).toHaveBeenCalledTimes(1);
});

it('a plan: "both" is for this visit only, never for later visits or the series', async () => {
  open({ series: true });
  await screen.findByRole('button', { name: 'Cancel both' });
  fireEvent.click(button('Whole series'));
  expect(screen.queryByRole('button', { name: 'Cancel both' })).toBeNull();
  expect(button('Cancel appointments').disabled).toBe(false);
});

it('the check failed: it says so and still cancels this one', async () => {
  offer = async () => answer({}, false, 500);
  open();
  expect(await screen.findByText(/Couldn’t check for linked jobs/)).toBeTruthy();
  fireEvent.click(button('Cancel appointment'));
  await waitFor(() => expect(sent()).toHaveLength(1));
});
