// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { _resetAdminReadCacheForTests } from '../../lib/adminReadCache';

vi.mock('../../components/AddressAutocomplete', () => ({ default: () => null }));

import { TeamTab } from './staff/TeamTab';
import { openPerson, personButton } from './staff/rosterTestKit';

const BASE_TECH = {
  id: 'tech-1',
  name: 'Alex NewTech',
  email: 'alex@example.com',
  role: 'technician',
  active: true,
  employment_status: 'active',
  field_dispatchable: true,
  ramp_extra_minutes: 0,
};

function setup(tech) {
  const writes = [];
  const showToast = vi.fn();
  vi.stubGlobal('fetch', vi.fn((_url, options = {}) => {
    if (options.method === 'PUT' || options.method === 'POST') {
      writes.push({ method: options.method, body: JSON.parse(options.body) });
      return Promise.resolve({
        ok: true,
        json: async () => ({
          success: true,
          futureAssignedVisits: [],
          ...(options.method === 'POST' ? { technician: { id: 'tech-new' } } : {}),
        }),
      });
    }
    return Promise.resolve({
      ok: true,
      json: async () => ({ technicians: [tech] }),
    });
  }));
  render(<TeamTab showToast={showToast} />);
  return { writes, showToast };
}

describe('TeamTab Month-1 ramp buffer', () => {
  beforeEach(() => {
    _resetAdminReadCacheForTests();
    localStorage.clear();
    localStorage.setItem('waves_admin_token', 'admin-token');
    localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'admin' }));
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('shows +min/stop ramp summary when > 0 and omits it at 0', async () => {
    setup({ ...BASE_TECH, ramp_extra_minutes: 20 });
    await openPerson();
    expect(screen.getByText('20 min per stop')).toBeInTheDocument();

    cleanup();
    setup({ ...BASE_TECH, ramp_extra_minutes: 0 });
    await openPerson('Alex NewTech');
    expect(screen.queryByText(/min per stop/)).not.toBeInTheDocument();
  });

  it('loads ramp_extra_minutes, validates 0..60 bounds, and sends rampExtraMinutes on save', async () => {
    const { writes } = setup({ ...BASE_TECH, ramp_extra_minutes: 15 });
    fireEvent.click(await personButton('Edit'));

    const input = screen.getByLabelText('Extra minutes per stop, first month (0 to 60)');
    expect(input).toHaveValue(15);

    fireEvent.change(input, { target: { value: '75' } });
    expect(screen.getByRole('alert')).toHaveTextContent('Enter a whole number from 0 to 60');
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();

    fireEvent.change(input, { target: { value: '25' } });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(writes).toHaveLength(1));
    expect(writes[0].body.rampExtraMinutes).toBe(25);
  });
});
