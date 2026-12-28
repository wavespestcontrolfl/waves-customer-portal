// @vitest-environment jsdom
// The lead's Add appointment popup: past days are not offered, technicians show by
// name, and the note under the form matches what the server does for a Waves Assessment
// (books it without winning the lead). Synthetic data only.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { MemoryRouter } from 'react-router-dom';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LeadsSection } from './quotes/leads-test-kit';
import { etDateString } from '../../lib/timezone';
vi.mock('../../components/admin/customer360/CustomerSmsPanel', () => ({
  useCustomerSms: () => vi.fn(),
  CustomerSmsProvider: ({ children }) => children,
  openEstimateMessages: vi.fn(),
}));

const lead = {
  id: 'lead-qa', first_name: 'QA', last_name: 'Prospect', status: 'new',
  service_interest: 'Pest Control', source_name: 'Synthetic source', first_contact_at: new Date().toISOString(),
};
const services = [
  { id: 'svc-pest', name: 'General Pest Control', service_key: 'pest_general' },
  { id: 'svc-assess', name: 'Waves Assessment', service_key: 'lawn_inspection' },
];
// /admin/dispatch/technicians answers id, name, role (technicians has no first_name / last_name).
const technicians = [{ id: 'tech-qa', name: 'Sam Field', role: 'technician' }];

let drive;
beforeEach(() => {
  drive = {};
  vi.stubGlobal('fetch', vi.fn(async (url) => {
    const path = String(url);
    const body = path.includes('/admin/leads?') ? { leads: [lead], total: 1 }
      : path.includes('/admin/services?') ? { services }
        : path.includes('/admin/dispatch/technicians') ? { technicians }
          : path.endsWith('/sources') ? { sources: [] } : path.endsWith('/appointment-drive') ? drive : {};
    return { ok: true, json: async () => body };
  }));
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

async function openAppointmentForm() {
  render(<MemoryRouter initialEntries={['/admin/pipeline']}><LeadsSection /></MemoryRouter>);
  // Won on a closed row: the lead never has to be opened.
  fireEvent.change(await screen.findByRole('combobox', { name: 'Stage for QA Prospect' }), { target: { value: 'won' } });
  fireEvent.click(await screen.findByRole('button', { name: 'Add appointment' }));
  return screen.getByRole('dialog', { name: 'Add appointment' });
}

describe('lead Add appointment form', () => {
  it('offers today (ET) or later only', async () => {
    const form = await openAppointmentForm();
    expect(form.querySelector('input[type="date"]')).toHaveAttribute('min', etDateString());
  });

  it('lists technicians by name', async () => {
    await openAppointmentForm();
    expect(await screen.findByRole('option', { name: 'Sam Field' })).toBeInTheDocument();
  });

  it('Auto is chosen, names who goes, warns about a long drive, and a closer time fills the form (owner 2026-12-26)', async () => {
    drive = { technician: { id: 'tech-qa', name: 'Sam Field' }, addedMinutes: 55, warning: "Adds about 55 min of driving. Sam's other stops that day are in Bradenton.",
      closer: [{ date: '2099-01-08', start: '10:00', label: 'Thu, Jan 8, 10 AM adds about 8 min. Already in Venice.' }] };
    const form = await openAppointmentForm();
    const [time] = form.querySelectorAll('select');
    fireEvent.change((await screen.findByRole('option', { name: 'Waves Assessment' })).closest('select'), { target: { value: 'svc-pest' } });
    fireEvent.change(form.querySelector('input[type="date"]'), { target: { value: '2099-01-06' } });
    fireEvent.change(time, { target: { value: '14:00' } });
    expect(await screen.findByRole('option', { name: 'Auto: Sam Field' })).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('Adds about 55 min of driving.');
    const [, asked] = fetch.mock.calls.find(([url]) => String(url).endsWith('/appointment-drive'));
    expect(JSON.parse(asked.body)).toMatchObject({ date: '2099-01-06', time: '14:00', assignmentMode: 'auto', technicianId: null });
    fireEvent.click(screen.getByRole('button', { name: /^Thu, Jan 8, 10 AM/ }));
    expect(form.querySelector('input[type="date"]')).toHaveValue('2099-01-08');
    expect(time).toHaveValue('10:00');
  });

  it('says when nobody was picked', async () => {
    drive = { technician: null, addedMinutes: null, warning: null, closer: [] };
    const form = await openAppointmentForm();
    fireEvent.change(form.querySelector('input[type="date"]'), { target: { value: '2099-01-06' } });
    fireEvent.change(form.querySelectorAll('select')[0], { target: { value: '14:00' } });
    expect(await screen.findByRole('alert')).toHaveTextContent('No technician picked. This saves unassigned.');
  });

  it('says a paid service wins the lead and a Waves Assessment does not', async () => {
    await openAppointmentForm();
    const serviceSelect = (await screen.findByRole('option', { name: 'Waves Assessment' })).closest('select');
    fireEvent.change(serviceSelect, { target: { value: 'svc-pest' } });
    expect(screen.getByText(/and marks the lead won\.$/)).toBeInTheDocument();
    fireEvent.change(serviceSelect, { target: { value: 'svc-assess' } });
    expect(screen.getByText(/books the assessment\. It does not mark the lead won/)).toBeInTheDocument();
    expect(screen.queryByText(/and marks the lead won\.$/)).not.toBeInTheDocument();
  });
});
