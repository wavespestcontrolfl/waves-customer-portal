// @vitest-environment jsdom
/**
 * New Appointment shows one "Lock from auto-dispatch" switch under the time (owner 2026-12-24). On, the create request
 * carries customerAskedTime: true; off, the request body has no such field.
 */
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useDiscountStackingState } from '../../hooks/useDiscountStacking';

vi.mock('../../hooks/useDiscountStacking', () => ({
  useDiscountStackingState: vi.fn(() => ({ enabled: false, known: true, retry: vi.fn() })),
  ensureStackingFresh: vi.fn(async () => ({ enabled: true, known: true })),
}));
import CreateAppointmentModal from './CreateAppointmentModal.jsx';

afterEach(() => {
  cleanup();
  vi.mocked(useDiscountStackingState).mockReturnValue({ enabled: false, known: true, retry: vi.fn() });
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

function installFetch({ serviceKey = 'pest_re_service', serviceName = 'Pest Re-Service', services: catalog = null, probe = { enabled: false, suggestion: null }, probeFails = false } = {}) {
  const fetcher = vi.fn((input, options = {}) => {
    const url = String(input);
    if (url.includes('/admin/triage?')) return Promise.resolve(json({ items: [] }));
    if (url.includes('/admin/services?')) {
      if (catalog) {
        const q = (new URL(url, 'http://test').searchParams.get('search') || '').toLowerCase();
        return Promise.resolve(json({ services: catalog.filter((c) => c.name.toLowerCase().includes(q)) }));
      }
      return Promise.resolve(json({ services: [{ id: 'svc-1', service_key: serviceKey, name: serviceName, billing_type: 'one_time', base_price: 0, default_duration_minutes: 30 }] }));
    }
    if (url.includes('/reservice-request-suggestion')) {
      return probeFails ? Promise.reject(new Error('boom')) : Promise.resolve(json(probe));
    }
    if (url.endsWith('/admin/schedule') && options.method === 'POST') return Promise.resolve(json({ id: 'appt-1' }));
    if (url.includes('/properties?context=appointment_address')) return Promise.resolve(json({ properties: [] }));
    if (url.includes('/schedule-estimates')) return Promise.resolve(json({ estimates: [] }));
    if (url.endsWith('/admin/technicians')) return Promise.resolve(json({ technicians: [] }));
    if (url.endsWith('/admin/discounts')) return Promise.resolve(json([]));
    if (url.endsWith('/annual-prepay-availability')) return Promise.resolve(json({ enabled: false }));
    if (url.endsWith('/card-request-availability')) return Promise.resolve(json({ enabled: false }));
    if (url.endsWith('/admin/dispatch/slot-check')) return Promise.resolve(json({ ok: true, results: [{ conflicts: [] }] }));
    if (url.includes('/admin/schedule/find-time')) return Promise.resolve(json({ gated: true }));
    if (url.endsWith('/admin/schedule/preview') && options.method === 'POST') {
      const groups = JSON.parse(options.body || '{}').groups || [];
      return Promise.resolve(json({ regime: true, results: groups.map((g) => ({ key: g.key })) }));
    }
    throw new Error(`Unhandled fetch in test: ${url}`);
  });
  vi.stubGlobal('fetch', fetcher);
  return fetcher;
}

async function mountWithService(query = 'Re-Service') {
  render(<CreateAppointmentModal
    defaultCustomer={CUSTOMER}
    defaultDate={futureDate()}
    defaultWindowStart="09:00"
    onClose={vi.fn()}
    onCreated={vi.fn()}
    onChange={vi.fn()}
  />);
  fireEvent.change(screen.getByLabelText('Search services'), { target: { value: query } });
  fireEvent.click(await screen.findByRole('button', { name: new RegExp(query, 'i') }));
}

const schedulePosts = (fetcher) => fetcher.mock.calls.filter(([u, o]) => String(u).endsWith('/admin/schedule') && o?.method === 'POST');

const lock = () => screen.findByRole('switch', { name: 'Lock from auto-dispatch' });
async function submitBody(fetcher) {
  const submit = screen.getByRole('button', { name: 'Schedule appointment' });
  await waitFor(() => expect(submit.disabled).toBe(false));
  fireEvent.click(submit);
  await waitFor(() => expect(schedulePosts(fetcher)).toHaveLength(1));
  return JSON.parse(schedulePosts(fetcher)[0][1].body);
}

describe('the New Appointment lock switch', () => {
  it('starts off, blocks nothing, and sends no field', async () => {
    const fetcher = installFetch();
    await mountWithService();
    expect((await lock()).getAttribute('aria-checked')).toBe('false');
    expect(await submitBody(fetcher)).not.toHaveProperty('customerAskedTime');
  });

  it('one press turns it on and sends customerAskedTime: true', async () => {
    const fetcher = installFetch();
    await mountWithService();
    fireEvent.click(await lock());
    expect((await lock()).getAttribute('aria-checked')).toBe('true');
    expect((await submitBody(fetcher)).customerAskedTime).toBe(true);
  });

  it('a second press turns it off again', async () => {
    const fetcher = installFetch();
    await mountWithService();
    fireEvent.click(await lock());
    fireEvent.click(await lock());
    expect(await submitBody(fetcher)).not.toHaveProperty('customerAskedTime');
  });

  it('shows no day-only choice and no text preview', async () => {
    installFetch();
    await mountWithService();
    await lock();
    expect(screen.queryByText(/day only|time promise|text preview/i)).toBeNull();
  });
});
