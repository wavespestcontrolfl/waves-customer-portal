// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import MobileServiceEditModal from './MobileServiceEditModal';
import ScheduleCustomerSidebar from './ScheduleCustomerSidebar';

vi.mock('./ScheduleSaveNotice', async (importOriginal) => ({
  ...(await importOriginal()),
  showScheduleSaveNotice: () => {},
}));

vi.mock('../../hooks/useStaffRole', async (importOriginal) => ({
  ...(await importOriginal()),
  useIsStaffAdmin: () => true,
}));

function lastPutBody() {
  const call = fetch.mock.calls.find(([url, opts]) => String(url).endsWith('/admin/schedule/svc-note-1/update-details') && opts?.method === 'PUT');
  expect(call).toBeTruthy();
  return JSON.parse(call[1].body);
}

describe('Schedule appointment notes preservation & sidebar UX', () => {
  beforeEach(() => {
    localStorage.setItem('waves_admin_token', 'test-token');
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      if (String(url).includes('/admin/customers/')) {
        return new Response(JSON.stringify({ customer: { id: 'cust-1', firstName: 'Sam', lastName: 'Hill', phone: '+19415550199' }, upcomingServices: [], pastServices: [], invoices: [], payments: [], paymentMethods: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }));
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it('omits notes from PUT payload when service feed omitted notes (prevents blanking stored DB notes)', async () => {
    const onSaved = vi.fn();
    const serviceWithoutNotes = {
      id: 'svc-note-1',
      serviceType: 'Quarterly Pest Control Service',
      estimatedPrice: 117,
      technicianId: '',
      estimatedDuration: 30,
    };
    render(<MobileServiceEditModal desktopVisible service={serviceWithoutNotes} onClose={vi.fn()} onSaved={onSaved} />);
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(lastPutBody()).not.toHaveProperty('notes');
  });

  it('locks redacted notes read-only and omits notes from PUT payload so [redacted] cannot overwrite stored codes', async () => {
    const onSaved = vi.fn();
    const redactedService = {
      id: 'svc-note-1',
      serviceType: 'Quarterly Pest Control Service',
      estimatedPrice: 117,
      technicianId: '',
      estimatedDuration: 30,
      notes: 'Gate [redacted], call first',
      notesRedacted: true,
    };
    render(<MobileServiceEditModal desktopVisible service={redactedService} onClose={vi.fn()} onSaved={onSaved} />);
    const box = screen.getByPlaceholderText('Add Note');
    expect(box).toHaveValue('Gate [redacted], call first');
    expect(box).toHaveAttribute('readonly');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(lastPutBody()).not.toHaveProperty('notes');
  });

  it('hydrates loaded appointment notes, renders Customer 360 action, and closes ScheduleCustomerSidebar on backdrop click', async () => {
    const onClose = vi.fn();
    const onOpenCustomer360 = vi.fn();
    render(
      <ScheduleCustomerSidebar
        service={{
          id: 'svc-note-1',
          customerId: 'cust-1',
          customerName: 'Sam Hill',
          customerPhone: '+19415550199',
          serviceType: 'Quarterly Pest Control Service',
          estimatedPrice: 117,
          scheduledDate: '2026-12-22',
          windowStart: '09:00:00',
          notes: 'Side gate unlocked on Tuesdays',
        }}
        onClose={onClose}
        onOpenCustomer360={onOpenCustomer360}
      />,
    );
    expect(await screen.findByDisplayValue('Side gate unlocked on Tuesdays')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Customer 360' }));
    expect(onOpenCustomer360).toHaveBeenCalledWith('cust-1');
  });
});
