// @vitest-environment jsdom
// New Appointment: the date, time, notes and technician controls carry their
// visible labels as accessible names, and the desktop close button is named
// "Close" (schedule audit S7).
import React from 'react';
import { cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('../../hooks/useDiscountStacking', () => ({
  useDiscountStackingState: vi.fn(() => ({ enabled: false, known: true, retry: vi.fn() })),
  ensureStackingFresh: vi.fn(async () => ({ enabled: true, known: true })),
}));
import useLockBodyScroll from '../../hooks/useLockBodyScroll';
import CreateAppointmentModal from './CreateAppointmentModal.jsx';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const json = (body, { ok = true, status = 200 } = {}) => ({ ok, status, json: vi.fn(async () => body) });
const CUSTOMER = { id: 'customer-a', firstName: 'Ada', lastName: 'Lovelace' };

function futureDate(days = 30) {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return [d.getFullYear(), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')].join('-');
}

function installFetch(staff = { technicians: [] }) {
  const fetcher = vi.fn((input) => {
    const url = String(input);
    if (url.includes('/admin/triage?')) return Promise.resolve(json({ items: [] }));
    if (url.includes('/admin/services?')) {
      return Promise.resolve(json({ services: [{ id: 'svc-1', service_key: 'pest_control_quarterly', name: 'Quarterly Pest Control', billing_type: 'one_time', base_price: 0, default_duration_minutes: 30 }] }));
    }
    if (url.includes('/properties?context=appointment_address')) return Promise.resolve(json({ properties: [] }));
    if (url.includes('/schedule-estimates')) return Promise.resolve(json({ estimates: [] }));
    if (url.endsWith('/admin/technicians')) return Promise.resolve(json(staff));
    if (url.endsWith('/admin/discounts')) return Promise.resolve(json([]));
    if (url.endsWith('/annual-prepay-availability')) return Promise.resolve(json({ enabled: false }));
    if (url.endsWith('/card-request-availability')) return Promise.resolve(json({ enabled: false }));
    if (url.endsWith('/admin/dispatch/slot-check')) return Promise.resolve(json({ ok: true, results: [{ conflicts: [] }] }));
    if (url.includes('/admin/schedule/find-time')) return Promise.resolve(json({ gated: true }));
    if (url.endsWith('/admin/schedule/preview')) return Promise.resolve(json({ regime: true, results: [] }));
    if (url.includes('/reservice-request-suggestion')) return Promise.resolve(json({ suggestion: null }));
    throw new Error(`Unhandled fetch in test: ${url}`);
  });
  vi.stubGlobal('fetch', fetcher);
  return fetcher;
}

describe('New Appointment modal', () => {
  it('releases the page after a second overlay outlives the appointment', () => {
    installFetch();
    vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
    const originalOverflow = document.body.style.overflow;
    const appointment = render(<CreateAppointmentModal defaultDate={futureDate()} onClose={vi.fn()} />);
    const overlay = renderHook(() => useLockBodyScroll());

    appointment.unmount();
    expect(document.body.style.overflow).toBe('hidden');
    overlay.unmount();
    expect(document.body.style.overflow).toBe(originalOverflow);
  });

  it('names the date, time, notes, technician and close controls', async () => {
    installFetch();
    render(<CreateAppointmentModal
      defaultCustomer={CUSTOMER}
      defaultDate={futureDate()}
      defaultWindowStart="09:00"
      onClose={vi.fn()}
      onCreated={vi.fn()}
      onChange={vi.fn()}
    />);
    fireEvent.change(screen.getByLabelText('Search services'), { target: { value: 'Quarterly' } });
    fireEvent.click(await screen.findByRole('button', { name: /Quarterly Pest Control/i }));
    await screen.findByRole('button', { name: 'Schedule appointment' });
    expect(screen.getByLabelText('Date')).toHaveProperty('type', 'date');
    expect(screen.getByLabelText('Time').tagName).toBe('SELECT');
    expect(screen.getByLabelText('Customer notes').tagName).toBe('TEXTAREA');
    expect(screen.getByLabelText('Internal notes').tagName).toBe('TEXTAREA');
    expect(screen.getAllByRole('button', { name: 'Close' }).length).toBeGreaterThan(0);
    const technician = screen.getByRole('combobox', { name: 'Technician' });
    expect(technician.value).toBe('');
    expect(technician.options[0].textContent).toBe('Auto');
  });

  describe('the technician it opens on', () => {
    const STAFF = { technicians: [{ id: 'tech-a', name: 'Adam' }, { id: 'tech-m', name: 'Matt' }], defaultTechnicianId: 'tech-a' };
    const shown = async (props) => {
      installFetch(STAFF);
      render(<CreateAppointmentModal defaultCustomer={CUSTOMER} defaultDate={futureDate()} onClose={vi.fn()} {...props} />);
      await screen.findByRole('option', { name: 'Matt' });
      const picker = screen.getByRole('combobox', { name: 'Technician' });
      return [picker, picker.selectedOptions[0].textContent];
    };
    it('is the default technician when no lane was tapped, and Auto is still there', async () => {
      const [picker, name] = await shown();
      expect(name).toBe('Adam');
      fireEvent.change(picker, { target: { value: '' } });
      expect(picker.selectedOptions[0].textContent).toBe('Auto');
    });
    it('is the technician whose lane was tapped', async () => {
      expect((await shown({ defaultTechId: 'tech-m' }))[1]).toBe('Matt');
    });
  });
});
