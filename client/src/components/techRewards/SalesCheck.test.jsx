// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import SalesCheck from './SalesCheck';
import { adminFetch } from '../../lib/adminFetch';

vi.mock('../../lib/adminFetch', () => ({ adminFetch: vi.fn() }));
const reply = (body, ok = true) => Promise.resolve({ ok, json: async () => body });

const SALE = {
  estimateId: 'e1', technicianId: 't1', technicianName: 'Taylor Sample', customerName: 'Pat Sample', customerActive: true,
  soldOn: '2027-01-08', source: 'office', mode: 'recurring', estimateAnnualCents: 60000, tooLate: false,
  step: 'check', due: true, suggestedOn: null,
};
const PLAN = { ...SALE, estimateId: 'e2', customerName: 'Morgan Sample', step: 'second', suggestedOn: '2027-04-16' };
let items;
let answers;
const posts = () => adminFetch.mock.calls.filter(([, options]) => options?.method === 'POST').map(([path, options]) => [path, options.body]);
const type = (label, value) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const press = name => fireEvent.click(screen.getByRole('button', { name }));

beforeEach(() => {
  items = [SALE]; answers = [];
  adminFetch.mockReset().mockImplementation((path, options) => (options?.method === 'POST'
    ? answers.shift() : reply({ asOf: '2027-04-20', dueCount: 1, items })));
});
afterEach(cleanup);

async function fillCheck() {
  fireEvent.click(await screen.findByRole('button', { name: 'Check Pat Sample' }));
  expect(screen.getByRole('button', { name: 'Review' })).toBeDisabled();
  fireEvent.click(screen.getByLabelText('Taylor Sample brought in this customer'));
  fireEvent.click(screen.getByLabelText('Sold at full price'));
  type('Service', 'pest'); type('Plan', 'recurring'); type('First-year value ($)', '$1,058.50'); type('Lawn, tree, shrub and one-time part of that ($)', '300');
  type('Proof (call, message or invoice number)', ' call 1042 ');
}

describe('SalesCheck', () => {
  it('stays off the page with nothing to do, and shows a failed load', async () => {
    items = [];
    const { container } = render(<SalesCheck />);
    await waitFor(() => expect(adminFetch).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();
    cleanup();
    adminFetch.mockImplementationOnce(() => reply({ error: 'Could not load the sales.' }, false));
    items = [SALE];
    render(<SalesCheck />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load the sales.');
    press('Retry');
    expect(await screen.findByText('Pat Sample')).toBeInTheDocument();
  });

  it('saves a sale only after the review, with the rate it showed', async () => {
    const onSaved = vi.fn();
    render(<SalesCheck onSaved={onSaved} />);
    await fillCheck();
    answers = [reply({ rateBps: 500, previewBps: 750, flatValueCents: 30000 }), reply({ rateBps: 500, applied: true })];
    press('Review');
    expect(await screen.findByText('Taylor Sample earns 5%')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('The sales ladder is off. With it on, this sale would earn 7.5% and 5%.');
    expect(onSaved).not.toHaveBeenCalled();
    items = [];
    press('Save');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(onSaved).toHaveBeenCalledTimes(1);
    const body = {
      kind: 'check', originationVerified: true, priceListVerified: true, serviceCategory: 'pest', isRecurring: true,
      isAnnualPrepay: false, firstYearValueCents: 105850, flatValueCents: 30000, evidenceRef: 'call-1042',
    };
    expect(posts()).toEqual([
      ['/admin/tech-rewards-scoreboard/sales-check/e1', { ...body, apply: false }],
      ['/admin/tech-rewards-scoreboard/sales-check/e1', { ...body, apply: true, expectedRateBps: 500 }],
    ]);
    expect(screen.queryByText('Pat Sample')).not.toBeInTheDocument();
  });

  it('keeps what was typed when the server refuses', async () => {
    render(<SalesCheck />);
    await fillCheck();
    answers = [reply({ error: 'You cannot check your own sale.' }, false)];
    press('Review');
    expect(await screen.findByRole('alert')).toHaveTextContent('You cannot check your own sale.');
    expect(screen.getByLabelText('Proof (call, message or invoice number)')).toHaveValue(' call 1042 ');
    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();
  });

  it('offers the date on record for the next step, or a cancellation with its reason', async () => {
    items = [PLAN];
    render(<SalesCheck />);
    fireEvent.click(await screen.findByRole('button', { name: 'Update Morgan Sample' }));
    expect(screen.getByLabelText('Date')).toHaveValue('2027-04-16');
    type('Proof (call, message or invoice number)', 'WPC-7');
    answers = [reply({ rateBps: 500 })];
    press('Review');
    expect(await screen.findByText(/cannot change once saved/)).toBeInTheDocument();
    press('Back');
    type('Step', 'cancel');
    expect(screen.getByLabelText('Date')).toHaveValue('');
    type('Date', '2027-04-18');
    expect(screen.getByRole('button', { name: 'Review' })).toBeDisabled();
    type('Reason', 'home_sold');
    answers = [reply({ rateBps: 500 })];
    press('Review');
    await waitFor(() => expect(posts()).toHaveLength(2));
    expect(posts()[0][1]).toEqual({ kind: 'step', secondPaidOn: '2027-04-16', evidenceRef: 'WPC-7', apply: false });
    expect(posts()[1][1]).toEqual({ kind: 'step', cancelledOn: '2027-04-18', cancelReason: 'home_sold', evidenceRef: 'WPC-7', apply: false });
  });

  it('says when the second visit is done but no payment is on record', async () => {
    items = [{ ...PLAN, due: false, suggestedOn: null, doneOn: '2027-04-13' }];
    render(<SalesCheck />);
    expect(await screen.findByText(/Second visit done Apr 13, 2027, no payment found/)).toBeInTheDocument();
  });

  it('says when the first visit is the one with no payment', async () => {
    items = [{ ...PLAN, due: false, suggestedOn: null, doneOn: '2027-04-13', firstUnpaidOn: '2027-01-12' }];
    render(<SalesCheck />);
    expect(await screen.findByText(/First visit done Jan 12, 2027, no payment found/)).toBeInTheDocument();
  });

  it('asks for the lawn part only on a plan that climbs the ladder, and needs an answer', async () => {
    render(<SalesCheck />);
    await fillCheck();
    const part = 'Lawn, tree, shrub and one-time part of that ($)';
    expect(screen.getByRole('button', { name: 'Review' })).toBeEnabled();
    for (const bad of ['', '1058.50']) { type(part, bad); expect(screen.getByRole('button', { name: 'Review' })).toBeDisabled(); }
    type('Service', 'lawn');
    expect(screen.queryByLabelText(part)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Review' })).toBeEnabled();
  });

  it('takes no plan value for a sale payroll already pays by its invoices', async () => {
    items = [{ ...SALE, mode: null, inLedger: true }];
    render(<SalesCheck />);
    fireEvent.click(await screen.findByRole('button', { name: 'Check Pat Sample' }));
    fireEvent.click(screen.getByLabelText('Taylor Sample brought in this customer'));
    fireEvent.click(screen.getByLabelText('Sold at full price'));
    type('Service', 'pest'); type('Plan', 'recurring'); type('Proof (call, message or invoice number)', 'call 7');
    expect(screen.queryByLabelText('First-year value ($)')).not.toBeInTheDocument();
    answers = [reply({ rateBps: 1000 })];
    press('Review');
    expect(await screen.findByText('Taylor Sample earns 10%')).toBeInTheDocument();
    expect(posts()[0][1]).not.toHaveProperty('firstYearValueCents');
    expect(posts()[0][1]).not.toHaveProperty('flatValueCents');
  });

  it('asks no lawn part on a sale from before 2027, which pays one rate', async () => {
    items = [{ ...SALE, mode: null, oneRate: true }];
    render(<SalesCheck />);
    fireEvent.click(await screen.findByRole('button', { name: 'Check Pat Sample' }));
    type('Service', 'pest'); type('Plan', 'recurring');
    expect(screen.getByLabelText('First-year value ($)')).toBeInTheDocument();
    expect(screen.queryByText(/Add the price of any one-time job/)).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Lawn, tree, shrub and one-time part of that ($)')).not.toBeInTheDocument();
  });

  it('tells the office to add a one-time job of the same quote to the plan value, a lawn plan too', async () => {
    render(<SalesCheck />);
    fireEvent.click(await screen.findByRole('button', { name: 'Check Pat Sample' }));
    type('Service', 'lawn'); type('Plan', 'recurring');
    expect(screen.getByText(/Add the price of any one-time job on the same quote\./)).toBeInTheDocument();
  });

  it('locks the form while the review loads, so what is saved is what was shown', async () => {
    render(<SalesCheck />);
    await fillCheck();
    let finish;
    answers = [new Promise(resolve => { finish = resolve; })];
    press('Review');
    expect(screen.getByLabelText('First-year value ($)')).toBeDisabled();
    finish({ ok: true, json: async () => ({ rateBps: 500 }) });
    expect(await screen.findByText('Taylor Sample earns 5%')).toBeInTheDocument();
  });

  it('names both rates of a mixed quote in the review', async () => {
    render(<SalesCheck />);
    await fillCheck();
    answers = [reply({ rateBps: 1000, flatValueCents: 30000 })];
    press('Review');
    expect(await screen.findByText('Taylor Sample earns 10% and 5%')).toBeInTheDocument();
    expect(screen.getByText(/\$300.00 pays 5%/)).toBeInTheDocument();
  });

  it('takes the day a one-time job was finished', async () => {
    items = [{ ...SALE, estimateId: 'e4', customerName: 'Jo Sample', mode: 'one_time', step: 'job', due: false }];
    render(<SalesCheck />);
    expect(await screen.findByText(/Waiting for the job to be finished/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Update Jo Sample' }));
    type('Date', '2027-01-15');
    type('Proof (call, message or invoice number)', 'WPC-9');
    answers = [reply({ rateBps: 500 })];
    press('Review');
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(posts()[0][1]).toEqual({ kind: 'step', firstCompletedOn: '2027-01-15', evidenceRef: 'WPC-9', apply: false });
  });

  it('warns before a cancellation hides a second visit with no payment found', async () => {
    items = [{ ...PLAN, due: false, suggestedOn: null, doneOn: '2027-04-13' }];
    render(<SalesCheck />);
    fireEvent.click(await screen.findByRole('button', { name: 'Update Morgan Sample' }));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    type('Step', 'cancel');
    expect(screen.getByRole('alert')).toHaveTextContent('If both visits were paid before they cancelled, save that first.');
  });

  it('offers only the earned step on a plan already cancelled', async () => {
    items = [{ ...PLAN, doneOn: '2027-04-13', cancelledOn: '2027-04-18' }];
    render(<SalesCheck />);
    fireEvent.click(await screen.findByRole('button', { name: 'Update Morgan Sample' }));
    expect(within(screen.getByLabelText('Step')).getAllByRole('option')).toHaveLength(1);
    expect(screen.getByLabelText('Date')).toHaveAttribute('max', '2027-04-18');
    expect(screen.getByText('They cancelled Apr 18, 2027, after this was earned.')).toBeInTheDocument();
  });

  it('warns to check an older sale first, and gives a locked-out sale no button', async () => {
    items = [
      { ...SALE, estimateId: 'e0', customerName: 'Late Sample', soldOn: '2027-01-05', tooLate: true },
      SALE, { ...SALE, estimateId: 'e3', customerName: 'Newer Sample', soldOn: '2027-01-10' },
    ];
    render(<SalesCheck />);
    fireEvent.click(await screen.findByRole('button', { name: 'Check Newer Sample' }));
    expect(within(screen.getByRole('dialog')).getByRole('alert')).toHaveTextContent('Check Pat Sample first');
    expect(screen.queryByRole('button', { name: 'Check Late Sample' })).not.toBeInTheDocument();
  });
});
