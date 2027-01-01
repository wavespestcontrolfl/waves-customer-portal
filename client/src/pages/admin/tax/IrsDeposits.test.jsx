// @vitest-environment jsdom
// Taxes, Filings: the IRS deposits card. It sends the amounts and EFTPS numbers typed, only for the months with a number,
// reads the page again after every answer, and a payment waiting to leave is not also listed as completed.
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { FilingCalendarTab } from '../TaxPage';
import { _resetAdminReadCacheForTests } from '../../../lib/adminReadCache';

const month = (over) => ({ month: '2099-01', label: 'Jan 2099', payOn: '2099-02-16', toScheduleCents: 0, short: false, payments: [], filingIds: [], ...over });
const TWO = [month({ toScheduleCents: 28000 }), month({ month: '2099-02', label: 'Feb 2099', payOn: '2099-03-16', toScheduleCents: 111000 })];
let deposits;
let filings;
let refuse;
let sent;

beforeEach(() => {
  _resetAdminReadCacheForTests();
  localStorage.setItem('waves_admin_token', 'synthetic-test');
  deposits = TWO; filings = []; refuse = null; sent = [];
  vi.stubGlobal('fetch', vi.fn(async (url, options = {}) => {
    if (!options.method || options.method === 'GET') return { ok: true, json: async () => ({ filings, deposits }) };
    sent.push({ method: options.method, path: String(url).replace(/^.*\/api/, ''), body: options.body && JSON.parse(options.body) });
    return refuse ? { ok: false, status: 409, json: async () => ({ error: refuse }), text: async () => JSON.stringify({ error: refuse }) } : { ok: true, json: async () => ({ deposits: [] }) };
  }));
});
afterEach(() => { cleanup(); localStorage.clear(); vi.unstubAllGlobals(); });

const reads = () => fetch.mock.calls.filter(([, options]) => !options?.method).length;
const type = (label, at, value) => fireEvent.change(screen.getAllByLabelText(label)[at], { target: { value } });

it('opens with one request and the amounts filled in, and sends only the months with a number', async () => {
  render(<FilingCalendarTab />);
  expect(await screen.findByText('IRS deposits to schedule')).toBeInTheDocument();
  expect(reads()).toBe(1);
  expect(screen.getAllByLabelText('Amount ($)').map((box) => box.value)).toEqual(['280.00', '1110.00']);
  expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
  type('Amount ($)', 0, '$1,300.5');
  type('EFTPS number', 0, ' 2701 ');
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(reads()).toBe(2));
  expect(sent).toEqual([{ method: 'POST', path: '/admin/tax/deposits', body: { deposits: [{ month: '2099-01', cents: 130050, confirmationNumber: '2701' }] } }]);
});

it('sends nothing for an amount that is not dollars, and keeps what was typed when the server refuses', async () => {
  render(<FilingCalendarTab />);
  await screen.findByText('IRS deposits to schedule');
  type('Amount ($)', 0, '28o');
  type('EFTPS number', 0, '2701');
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  expect(await screen.findByText('Enter each amount in dollars, like 850.00.')).toBeInTheDocument();
  expect(sent).toEqual([]);
  refuse = 'A payment with this EFTPS number is already saved.';
  type('Amount ($)', 0, '280');
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  expect(await screen.findByText(refuse)).toBeInTheDocument();
  expect(screen.getAllByLabelText('EFTPS number')[0].value).toBe('2701');
});

it('shows a scheduled payment once, and removes it only after the question', async () => {
  deposits = [month({ payments: [{ id: 'd1', cents: 40000, payOn: '2099-02-16' }], filingIds: ['d1'] })];
  filings = [{ id: 'd1', title: 'Federal payroll tax deposit', status: 'paid', dueDate: '2099-02-16', amountPaid: 400, paidDate: '2099-02-16' }];
  render(<FilingCalendarTab />);
  const card = (await screen.findByText('IRS deposits')).closest('form');
  expect(within(card).getByText('$400.00')).toBeInTheDocument();
  expect(screen.queryByText('Federal payroll tax deposit')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Remove the Jan 2099 payment' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Keep' }));
  expect(sent).toEqual([]);
  fireEvent.click(screen.getByRole('button', { name: 'Remove the Jan 2099 payment' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Remove' }));
  await waitFor(() => expect(sent).toEqual([{ method: 'DELETE', path: '/admin/tax/deposits/d1', body: undefined }]));
});

it('says how much a month is short, in one place, and nothing at all when nothing is due', async () => {
  deposits = [month({ toScheduleCents: 10600, short: true, payments: [{ id: 'd1', cents: 40000, payOn: '2099-02-16' }], filingIds: ['d1', 'd2'] })];
  filings = [{ id: 'd2', title: 'Jan 2099 deposit, still to pay', status: 'upcoming', dueDate: '2099-02-16', amountDue: 106 }];
  const first = render(<FilingCalendarTab />);
  expect(await screen.findByText('$106.00 short')).toBeInTheDocument();
  expect(screen.queryByText('Jan 2099 deposit, still to pay')).toBeNull();
  first.unmount();
  _resetAdminReadCacheForTests(); localStorage.setItem('waves_admin_token', 'synthetic-test');
  deposits = [];
  render(<FilingCalendarTab />);
  await waitFor(() => expect(reads()).toBe(2));
  expect(screen.queryByText(/IRS deposits/)).toBeNull();
});
