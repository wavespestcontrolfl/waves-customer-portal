// @vitest-environment jsdom
// What booking sends, whole: a one-time visit, a repeating visit and a new caller's visit. A change to the form's words
// or looks must leave every one of these the same.
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('../AddressAutocomplete', () => ({
  default: ({ onSelect }) => <button type="button" onClick={() => onSelect({ formatted: '100 Example Way, Example City, FL 34200', line1: '100 Example Way', city: 'Example City', state: 'FL', zip: '34200', lat: 27.5, lng: -82.5, source: 'suggestion' })}>pick suggestion</button>,
}));
vi.mock('../../hooks/useDiscountStacking', () => ({
  useDiscountStackingState: vi.fn(() => ({ enabled: false, known: true, retry: vi.fn() })),
  ensureStackingFresh: vi.fn(async () => ({ enabled: true, known: true })),
}));
import CreateAppointmentModal from './CreateAppointmentModal';

const DAY = '2031-03-07';
const CUSTOMER = { id: 'cust-1', firstName: 'Avery', lastName: 'Example' };
const RE_SERVICE = { id: 'svc-r', service_key: 'pest_re_service', name: 'Pest Re-Service', billing_type: 'one_time', base_price: 0, default_duration_minutes: 30 };
const QUARTERLY = { id: 'svc-q', service_key: 'pest_control_quarterly', name: 'Quarterly Pest Control', billing_type: 'recurring', frequency: 'quarterly', base_price: 100, default_duration_minutes: 30 };
const CALL = { id: 'call-1', direction: 'inbound', caller: '•••-0100', answeredBy: 'Office', startedAt: '2031-03-01T15:04:00.000Z', live: true };
const json = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });

let estimates;
let fetcher;
beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn();
  estimates = () => json({ estimates: [] });
  const answers = [
    ['/new-caller/calls', () => json({ calls: [CALL] })],
    ['/admin/services?', () => json({ services: [RE_SERVICE, QUARTERLY] })],
    ['/schedule-estimates', () => estimates()],
    ['/admin/discounts', () => json([])],
    ['/find-time', () => json({ gated: true })],
    ['/slot-check', () => json({ ok: true, results: [{ conflicts: [] }] })],
    ['/admin/schedule/preview', (options) => json({ regime: false, results: JSON.parse(options.body).groups.map(({ key }) => ({ key })) })],
  ];
  fetcher = vi.fn(async (url, options = {}) => {
    const answer = answers.find(([part]) => String(url).includes(part));
    return answer ? answer[1](options) : json({ id: 'visit-1' });
  });
  vi.stubGlobal('fetch', fetcher);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); delete Element.prototype.scrollIntoView; });

const open = (props) => render(<CreateAppointmentModal defaultDate={DAY} defaultWindowStart="09:00" onClose={vi.fn()} onCreated={vi.fn()} {...props} />);
const addService = async (term, name) => {
  fireEvent.change(await screen.findByLabelText('Search services'), { target: { value: term } });
  fireEvent.click(await screen.findByRole('button', { name }));
};
async function book(button, path) {
  const save = await screen.findByRole('button', { name: button });
  await waitFor(() => expect(save.disabled).toBe(false));
  fireEvent.click(save);
  const sent = () => fetcher.mock.calls.filter(([url, options]) => String(url).endsWith(path) && options?.method === 'POST');
  await waitFor(() => expect(sent()).toHaveLength(1));
  return JSON.parse(sent()[0][1].body);
}

it('sends a one-time visit, with the customer\'s own words', async () => {
  open({ defaultCustomer: CUSTOMER });
  await addService('Re-Service', /Pest Re-Service/);
  fireEvent.change(await screen.findByLabelText("Customer's words"), { target: { value: 'Ants by the sink' } });
  expect(await book('Schedule appointment', '/admin/schedule')).toEqual({
    customerId: 'cust-1', scheduledDate: DAY, windowStart: '09:00', windowEnd: '10:00', estimatedDuration: 30,
    serviceType: 'Pest Re-Service', serviceId: 'svc-r', primaryLinePrice: null, estimatedPrice: null, serviceAddons: [],
    assignmentMode: 'auto', urgency: 'routine', createInvoice: true, sendConfirmationSms: true, sendConfirmation: true,
    customerRequest: { text: 'Ants by the sink' }, isRecurring: false,
  });
});

it('sends a repeating visit, with the prepayment and its note', async () => {
  open({ defaultCustomer: CUSTOMER });
  await addService('Quarterly', /Quarterly Pest Control/);
  fireEvent.change(screen.getByText('Visits').parentElement.querySelector('input'), { target: { value: '4' } });
  fireEvent.click(await screen.findByLabelText(/^Collect prepayment/));
  fireEvent.change(await screen.findByPlaceholderText(/^Note/), { target: { value: 'Paid at the door' } });
  expect(await book('Schedule appointment', '/admin/schedule')).toEqual({
    customerId: 'cust-1', scheduledDate: DAY, windowStart: '09:00', windowEnd: '10:00', estimatedDuration: 30,
    serviceType: 'Quarterly Pest Control', serviceId: 'svc-q', primaryLinePrice: 100, estimatedPrice: 100, serviceAddons: [],
    assignmentMode: 'auto', urgency: 'routine', createInvoice: true, sendConfirmationSms: true, sendConfirmation: true,
    isRecurring: true, recurringPattern: 'quarterly', recurringCount: 4, recurringOngoing: false, skipWeekends: false,
    prepaid: { totalAmount: 400, method: 'cash', note: 'Paid at the door' },
  });
});

it('sends a new caller\'s visit', async () => {
  open({ newCallerBooking: true });
  fireEvent.click(screen.getByText('+ New customer'));
  fireEvent.click(screen.getByText('pick suggestion'));
  await addService('Quarterly', /Quarterly Pest Control/);
  expect(await book('Book', '/admin/schedule/new-caller')).toEqual({
    scheduledDate: DAY, windowStart: '09:00', durationMinutes: 30, serviceId: 'svc-q', linePrice: 100, technicianId: null,
    address: { line1: '100 Example Way', city: 'Example City', state: 'FL', zip: '34200', lat: 27.5, lng: -82.5 },
    callLogId: 'call-1', createInvoice: true,
  });
});

it('says a failed estimate read in plain words, without the server\'s text, and still books by hand', async () => {
  estimates = () => json({ error: 'relation "fixture_table" does not exist' }, 500);
  open({ defaultCustomer: CUSTOMER });
  expect((await screen.findByText('Could not load the estimates.')).getAttribute('role')).toBe('alert');
  expect(document.body.textContent).not.toContain('fixture_table');
  await addService('Re-Service', /Pest Re-Service/);
  expect(await book('Schedule appointment', '/admin/schedule')).toMatchObject({ customerId: 'cust-1', serviceId: 'svc-r' });
});
