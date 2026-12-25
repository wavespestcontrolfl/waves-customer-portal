// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { etDateString } from '../../lib/timezone';

vi.mock('../../hooks/useDiscountStacking', () => ({
  useDiscountStackingState: vi.fn(() => ({ enabled: true, known: true, retry: vi.fn() })),
  ensureStackingFresh: vi.fn(async () => ({ enabled: true, known: true })),
}));

vi.mock('../../hooks/useStaffCallAccess', () => ({
  useCanAccessCalls: vi.fn(() => false),
  useIsTechnicianLogin: vi.fn(() => true),
}));

vi.mock('../AddressAutocomplete', () => ({
  default: ({ value, onChange, placeholder }) => (
    <input value={value || ''} onChange={(e) => onChange(e.target.value)} placeholder={placeholder} />
  ),
}));

import CreateAppointmentModal from './CreateAppointmentModal';

const CUSTOMER = {
  id: 'cust-1',
  firstName: 'Brett',
  lastName: 'Hayes',
  phone: '+14073758307',
  address: '11743 Canta Rina Cv, Lakewood Ranch, FL 34211',
};

const SERVICE_CATALOG = [
  {
    id: 'svc-rodent',
    name: 'Rodent Trapping Service',
    service_key: 'rodent_trapping',
    category: 'rodent',
    base_price: '250.00',
    duration_minutes: 60,
    is_active: true,
  },
];

const DISCOUNTS = [
  {
    id: 'disc-mil',
    name: 'Military 10%',
    discount_type: 'percentage',
    amount: '10',
    is_active: true,
    show_in_invoices: true,
  },
];

function installFetch() {
  const fetcher = vi.fn(async (rawUrl) => {
    const url = String(rawUrl);
    if (url.includes('/admin/services/catalog') || url.includes('/admin/services?')) {
      return { ok: true, json: async () => ({ services: SERVICE_CATALOG }) };
    }
    if (url.includes('/admin/discounts')) {
      return { ok: true, json: async () => DISCOUNTS };
    }
    if (url.includes('/admin/techs/availability')) {
      return { ok: true, json: async () => ({ technicians: [], slots: [] }) };
    }
    if (url.includes('/admin/properties')) {
      return { ok: true, json: async () => ({ properties: [] }) };
    }
    if (url.includes('/admin/triage')) {
      return { ok: true, json: async () => ({ items: [] }) };
    }
    if (url.includes('/admin/schedule/nearby-property-visits')) {
      return { ok: true, json: async () => ({ visits: [] }) };
    }
    if (url.includes('/admin/estimates')) {
      return { ok: true, json: async () => ({ estimates: [] }) };
    }
    return { ok: true, json: async () => ({}) };
  });
  vi.stubGlobal('fetch', fetcher);
  return fetcher;
}

describe('CreateAppointmentModal schedule cleanup', () => {
  beforeEach(() => {
    localStorage.setItem('waves_admin_token', 'test-token');
    installFetch();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it('offers Block, which leaves this form, only until something is chosen', async () => {
    installFetch();
    const onBlockTime = vi.fn();
    const props = { defaultDate: '2026-12-04', reminderConfig: { isAdmin: true, request: vi.fn(async () => ({})), onBlockTime }, onClose: vi.fn(), onCreated: vi.fn() };
    const { unmount } = render(<CreateAppointmentModal {...props} />);
    fireEvent.click(screen.getByRole('tab', { name: 'Block' }));
    expect(onBlockTime).toHaveBeenCalledTimes(1);
    unmount();
    render(<CreateAppointmentModal {...props} defaultCustomer={CUSTOMER} />);
    expect(await screen.findByRole('tab', { name: 'Reminder / Drive-By' })).toBeTruthy();
    expect(screen.queryByRole('tab', { name: 'Block' })).toBeNull();
  });

  it('hides Appointment discount behind a button on a single-service booking until clicked', async () => {
    render(
      <CreateAppointmentModal
        defaultCustomer={CUSTOMER}
        defaultDate={etDateString()}
        defaultWindowStart="08:00"
        onClose={vi.fn()}
        onCreated={vi.fn()}
      />
    );

    const search = await screen.findByLabelText('Search services');
    fireEvent.change(search, { target: { value: 'Rodent' } });
    fireEvent.click(await screen.findByText('Rodent Trapping Service'));

    // Single per-service discount input is visible; stacked appointment discount is collapsed.
    expect(await screen.findByLabelText(/Search discounts for Rodent Trapping Service/)).toBeTruthy();
    expect(screen.queryByLabelText('Appointment discount')).toBeNull();

    const expandBtn = await screen.findByRole('button', { name: '+ Stack appointment discount' });
    fireEvent.click(expandBtn);

    expect(await screen.findByLabelText('Appointment discount')).toBeTruthy();
  });

  it('switches into Reminder / Drive-By mode inside New Appointment and submits a reminder', async () => {
    const onReminderCreated = vi.fn();
    const reminderRequest = vi.fn(async (path, opts) => {
      if (path === '/admin/schedule/reminders/teammates') {
        return {
          teammates: [
            { id: 't1', name: 'Adam', role: 'admin' },
            { id: 't2', name: 'Sam', role: 'technician' },
          ],
        };
      }
      if (path === '/admin/schedule/reminders' && opts?.method === 'POST') {
        return { reminder: { id: 'rem-9', status: 'active' } };
      }
      return {};
    });

    render(
      <CreateAppointmentModal
        defaultDate="2026-12-04"
        defaultWindowStart="08:00"
        defaultTechId="t2"
        reminderConfig={{
          isAdmin: true,
          currentUserId: 't1',
          request: reminderRequest,
          onCreated: onReminderCreated,
        }}
        onClose={vi.fn()}
        onCreated={vi.fn()}
      />
    );

    expect(screen.getByRole('heading', { name: 'New Appointment' })).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: 'Reminder / Drive-By' }));

    expect(screen.getByRole('heading', { name: 'New Reminder' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Schedule appointment' })).toBeNull();

    const teammateSelect = await screen.findByLabelText(/For teammate/i);
    expect(teammateSelect.value).toBe('t2');
    expect(screen.getByLabelText(/Time \(optional\)/i).value).toBe('08:00');

    fireEvent.change(screen.getByLabelText(/What is the reminder/i), {
      target: { value: 'Check bait stations on Canta Rina' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save Reminder' }));

    await waitFor(() => {
      expect(reminderRequest).toHaveBeenCalledWith(
        '/admin/schedule/reminders',
        expect.objectContaining({ method: 'POST' })
      );
    });
    expect(onReminderCreated).toHaveBeenCalledWith({ id: 'rem-9', status: 'active' });
  });
});
