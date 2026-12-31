// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import NoCardMark, { forgetCardScreen } from '../admin/NoCardMark';
import MobileDispatchList from './MobileDispatchList';
import RouteListDay from './RouteListDay';
import TimeGridDay from './TimeGridDay';
import TimeGridDays from './TimeGridDays';
import { etStartOfWeek } from '../../lib/timezone';

vi.mock('qrcode', () => ({ default: { toDataURL: vi.fn(async () => 'data:image/png;base64,QR') } }));

// The red "no card on file" icon (owner 2026-12-29) sits on the visit with no card and only there, in every view.
const DATE = '2026-12-29';
const TECHS = [{ id: 't1', name: 'Alex Tech' }];
const visit = (id, customerName, windowStart, windowEnd, extra) => ({
  id, customerId: `c-${id}`, customerName, windowStart, windowEnd, scheduledDate: DATE, status: 'confirmed',
  serviceType: 'Pest Control', technicianId: 't1', technicianName: 'Alex Tech', duration: 60, ...extra,
});
const VISITS = [
  visit('a', 'Nora Nocard', '09:00', '10:00', { noCardOnFile: true, prepaidAmount: 400 }),
  visit('b', 'Carl Card', '13:00', '14:00', { noCardOnFile: false, savedMethod: 'visa' }),
];

let cardScreenOn;
let saved;
beforeEach(() => {
  cardScreenOn = false;
  saved = false;
  forgetCardScreen();
  localStorage.setItem('waves_admin_token', 'test-token');
  vi.stubGlobal('fetch', vi.fn(async (url) => ({
    ok: true, status: 200,
    json: async () => {
      if (String(url).includes('/schedule/week')) return { startDate: etStartOfWeek(DATE), days: [{ date: DATE, services: VISITS }], technicians: TECHS };
      if (String(url).includes('card-request-availability')) return cardScreenOn ? { enabled: true, inPerson: true } : { enabled: true };
      if (String(url).endsWith('/a/card-request/in-person')) return { action: 'link_created', secureUrl: 'https://portal.example.test/secure/tok', requestId: 'req-1', canText: true };
      if (String(url).includes('requestId=req-1')) return { saved };
      return {};
    },
  })));
});
afterEach(() => { cleanup(); localStorage.clear(); vi.unstubAllGlobals(); });

const VIEWS = [
  ['the phone day list', () => <MobileDispatchList date={DATE} services={VISITS} reminders={[]} onOpenStopMenu={vi.fn()} />],
  ['the route list', () => <RouteListDay services={VISITS} technicians={TECHS} />],
  ['the day grid', () => <TimeGridDay date={DATE} services={VISITS} technicians={TECHS} />],
  ['the week grid', () => <TimeGridDays date={DATE} dayCount={7} />],
];

it.each(VIEWS)('%s marks the customer with no card, prepaid or not, and nobody else', async (_name, view) => {
  render(view());
  const mark = await screen.findByRole('img', { name: 'No card on file' });
  expect(screen.getAllByRole('img', { name: 'No card on file' })).toHaveLength(1);
  let block = mark;
  await waitFor(() => { expect(screen.getAllByText(/Carl Card/).length).toBeGreaterThan(0); });
  while (!within(block).queryByText(/Nora Nocard|Carl Card/)) block = block.parentElement;
  expect(within(block).getByText(/Nora Nocard/)).toBeInTheDocument();
});

it.each(VIEWS)('%s shows the logo of the saved card, on that customer only', async (_name, view) => {
  render(view());
  const logo = await screen.findByRole('img', { name: 'Visa on file' });
  expect(screen.getAllByRole('img', { name: 'Visa on file' })).toHaveLength(1);
  expect(logo).toHaveAttribute('src', '/card-brands/visa.svg');
  let block = logo;
  while (!within(block).queryByText(/Nora Nocard|Carl Card/)) block = block.parentElement;
  expect(within(block).getByText(/Carl Card/)).toBeInTheDocument();
});

it.each([
  ['mastercard', 'Mastercard on file'], ['amex', 'Amex on file'], ['discover', 'Discover on file'],
  ['jcb', 'JCB on file'], ['card', 'Card on file'],
])('a saved %s is named', (savedMethod, name) => {
  render(<NoCardMark service={{ id: 'a', noCardOnFile: false, savedMethod }} />);
  expect(screen.getByRole('img', { name })).toBeInTheDocument();
});

const bank = (savedBank, props) => render(<NoCardMark service={{ id: 'a', noCardOnFile: false, savedMethod: 'bank', savedBank }} {...props} />);

it('a bank we know shows its logo', () => {
  const { container } = bank('JPMORGAN CHASE BANK, NA');
  expect(screen.getByRole('img', { name: /bank account on file \(ACH\)/ })).toBeInTheDocument();
  expect(container.querySelector('img')).toHaveAttribute('src', '/brands/chase.svg');
});

it.each([['PRESIDENTIAL BANK, FSB', 'Presidential Bank, FSB'], [null, 'ACH']])('a bank with no logo (%s) is written out, except where there is no room', (name, words) => {
  bank(name);
  expect(screen.getByText(words)).toBeInTheDocument();
  cleanup();
  bank(name, { size: 18, onFill: true });
  expect(screen.queryByText(words)).toBeNull();
  expect(screen.getByRole('img', { name: /bank account on file \(ACH\)/i })).toBeInTheDocument();
});

it('shows nothing when the answer is not known', () => {
  const { container } = render(<NoCardMark service={{ id: 'a', noCardOnFile: false, savedMethod: null }} />);
  expect(container).toBeEmptyDOMElement();
});

it.each(VIEWS)('%s: a tap on the icon opens the code for that visit and nothing else on the row', async (name, view) => {
  cardScreenOn = true;
  const openedRow = vi.fn();
  render(name === 'the phone day list'
    ? <MobileDispatchList date={DATE} services={VISITS} reminders={[]} onEdit={openedRow} onOpenStopMenu={openedRow} />
    : name === 'the route list' ? <RouteListDay services={VISITS} technicians={TECHS} onEdit={openedRow} /> : view());
  fireEvent.click(await screen.findByRole('button', { name: 'No card on file' }));
  expect(await screen.findByText('Scan to save a card')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  await waitFor(() => expect(screen.queryByText('Scan to save a card')).toBeNull());
  expect(openedRow).not.toHaveBeenCalled();
  expect(screen.getByRole('button', { name: 'No card on file' })).toBeInTheDocument();
});
