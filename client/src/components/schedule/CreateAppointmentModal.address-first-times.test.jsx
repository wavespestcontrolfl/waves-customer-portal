// @vitest-environment jsdom
// New Appointment address-first times (owner 2026-10-24): a new caller's picked address alone answers
// the time box, on a 30-minute search until a service sets the length; a chip fills the day
// and hour.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { etDateString } from '../../lib/timezone';
import { resetHintsGated } from './useBestTimes';

vi.mock('../AddressAutocomplete', () => ({
  default: ({ value, onSelect }) => (
    <>
      <input aria-label="quick-add address" value={value} readOnly />
      <button type="button" onClick={() => onSelect({ formatted: '100 Example Way, Bradenton, FL 34200', line1: '100 Example Way', city: 'Bradenton', state: 'FL', zip: '34200', lat: 27.5, lng: -82.5 })}>pick suggestion</button>
    </>
  ),
}));
vi.mock('../../hooks/useDiscountStacking', () => ({
  useDiscountStackingState: vi.fn(() => ({ enabled: false, known: true, retry: vi.fn() })),
  ensureStackingFresh: vi.fn(async () => ({ enabled: true, known: true })),
}));
import CreateAppointmentModal from './CreateAppointmentModal.jsx';

const PEST = { id: 'svc-q', service_key: 'pest_control_quarterly', name: 'Quarterly Pest Control', billing_type: 'recurring', frequency: 'quarterly', base_price: 100, default_duration_minutes: 30 };
const TRENCHING = { id: 'svc-t', service_key: 'termite_trenching', name: 'Termite Trenching Service', billing_type: 'one_time', base_price: 900, default_duration_minutes: 270 };
const today = etDateString();
const slot = (date, start) => ({
  date, start_time: start, end_time: '10:30', detour_minutes: 9, drive_in_minutes: 6, rain_chance: 10,
  technician: { id: 'tech-9', name: 'Example Tech' },
});

let fetcher;
beforeEach(() => {
  resetHintsGated();
  fetcher = vi.fn(async (url) => ({
    ok: true,
    status: 200,
    json: async () => {
      if (String(url).includes('/find-time')) {
        return { ok: true, slots: [], summary: { open_times: { from: today, to: today }, days: [{ date: today, status: 'open', hours: [slot(today, '10:00')] }] } };
      }
      if (String(url).includes('/admin/services?')) return { services: [PEST, TRENCHING] };
      if (String(url).includes('/customers/quick-add')) {
        return { customer: { id: 'cust-1', firstName: 'Pat', lastName: 'Example', phone: '9415550100', address: '100 Example Way', city: 'Bradenton', state: 'FL', zip: '34200' } };
      }
      return {};
    },
  }));
  vi.stubGlobal('fetch', fetcher);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const findTimeBodies = () => fetcher.mock.calls
  .filter(([url, options]) => String(url).includes('/find-time') && options?.method === 'POST')
  .map(([, options]) => JSON.parse(options.body));

const renderModal = (props = {}) => render(
  <MemoryRouter>
    <CreateAppointmentModal defaultDate={today} defaultWindowStart="13:00" onClose={vi.fn()} onCreated={vi.fn()} {...props} />
  </MemoryRouter>,
);

// Fills the New customer block, adds a service and presses the one Save, which adds the customer.
const saveNewCustomer = async () => {
  const block = screen.getByLabelText('quick-add address').closest('div').parentElement;
  const [first, last, phone] = Array.from(block.querySelectorAll('input'));
  fireEvent.change(first, { target: { value: 'Pat' } });
  fireEvent.change(last, { target: { value: 'Example' } });
  fireEvent.change(phone, { target: { value: '9415550100' } });
  fireEvent.change(screen.getByLabelText('Search services'), { target: { value: 'Quarterly' } });
  fireEvent.click(await screen.findByRole('button', { name: /Quarterly Pest Control/i }));
  const save = screen.getByRole('button', { name: 'Schedule appointment' });
  await waitFor(() => expect(save.disabled).toBe(false));
  fireEvent.click(save);
};

const pickAddress = () => {
  fireEvent.click(screen.getByText('+ New customer'));
  fireEvent.click(screen.getByText('pick suggestion'));
};

describe('CreateAppointmentModal address-first best times', () => {
  it('searches on the picked address alone, 30 minutes, and a chip fills the day and hour', async () => {
    renderModal();
    pickAddress();
    const chips = await screen.findAllByTestId('open-time-row');
    const [body] = findTimeBodies();
    expect(body.customerId ?? null).toBeNull();
    expect(body.lat).toBe(27.5);
    expect(body.lng).toBe(-82.5);
    expect(body.durationMinutes).toBe(30);
    fireEvent.click(chips[0]);
    // The Time select (its options carry HH:MM values) now holds the chip's hour.
    await waitFor(() => expect(Array.from(document.querySelectorAll('select')).some((el) => el.value === '10:00')).toBe(true));
    // Open-times mode holds the 28-day list without re-searching inside it,
    // and no service is known yet so the technician stays unpinned.
    expect(findTimeBodies()).toHaveLength(1);
    expect(findTimeBodies()[0].technicianId ?? null).toBeNull();
    // Still nothing written: no customer, no visit.
    // (find-time and the dispatch slot-check are read-only POSTs.)
    const writes = fetcher.mock.calls.map(([url, o]) => [String(url), o?.method]).filter(([url, m]) => m === 'POST' && !/\/find-time|\/slot-check/.test(url));
    expect(writes).toEqual([]);
  });

  it('searches nothing before a suggestion is picked, and drops the answer when the address is edited by hand', async () => {
    renderModal();
    fireEvent.click(screen.getByText('+ New customer'));
    await act(async () => { await new Promise((r) => setTimeout(r, 400)); });
    expect(findTimeBodies()).toEqual([]);
    fireEvent.click(screen.getByText('pick suggestion'));
    await screen.findAllByTestId('open-time-row');
    fireEvent.change(screen.getByDisplayValue('34200'), { target: { value: '34201' } });
    await waitFor(() => expect(screen.queryAllByTestId('open-time-row')).toEqual([]));
  });

  it('collapsing the New customer block drops the chips for its address', async () => {
    renderModal();
    pickAddress();
    await screen.findAllByTestId('open-time-row');
    fireEvent.click(screen.getByText('+ New customer'));
    await waitFor(() => expect(screen.queryAllByTestId('open-time-row')).toEqual([]));
  });

  it('after Save adds the customer, a reopened blank New customer block does not search the created customer\'s address (Codex #6655 r1)', async () => {
    renderModal();
    pickAddress();
    await screen.findAllByTestId('open-time-row');
    await saveNewCustomer();
    await screen.findByLabelText('Clear selected customer');
    const searchesBefore = findTimeBodies().length;
    fireEvent.click(screen.getByLabelText('Clear selected customer'));
    fireEvent.click(screen.getByText('+ New customer'));
    await act(async () => { await new Promise((r) => setTimeout(r, 400)); });
    expect(findTimeBodies().slice(searchesBefore).filter((b) => b.lat === 27.5)).toEqual([]);
    expect(screen.queryAllByTestId('open-time-row')).toEqual([]);
  });

  it('opens on the address picked on the call card: the block is filled and its times are searched', async () => {
    renderModal({ defaultAddress: {
      fields: { address: '200 Example Way', city: 'Parrish', state: 'FL', zip: '34219' },
      target: { address: '200 Example Way, Parrish, FL, 34219', lat: 27.58, lng: -82.42 },
    } });
    await screen.findAllByTestId('open-time-row');
    expect(screen.getByLabelText('quick-add address')).toHaveProperty('value', '200 Example Way');
    expect(screen.getByDisplayValue('34219')).toBeTruthy();
    expect(findTimeBodies()).toHaveLength(1);
    expect(findTimeBodies()[0]).toMatchObject({ lat: 27.58, lng: -82.42 });
  });

  it('opens with the service picked on the call card added, and searches its length', async () => {
    renderModal({ defaultService: { name: TRENCHING.name }, defaultAddress: {
      fields: { address: '200 Example Way', city: 'Parrish', state: 'FL', zip: '34219' },
      target: { address: '200 Example Way, Parrish, FL, 34219', lat: 27.58, lng: -82.42 },
    } });
    expect(await screen.findByText(TRENCHING.name)).toBeTruthy();
    await waitFor(() => expect(findTimeBodies().at(-1)).toMatchObject({ lat: 27.58, durationMinutes: 270 }));
  });
});
