// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { _resetAdminReadCacheForTests } from '../../lib/adminReadCache';

import { TeamTab } from './staff/TeamTab';
import { personButton } from './staff/rosterTestKit';

const BASE_TECH = {
  id: 'tech-1', name: 'River Tech', email: 'river@example.com', role: 'technician',
  active: true, employment_status: 'active', field_dispatchable: true,
};

function setup(tech) {
  const puts = [];
  const fetchMock = vi.fn((url, options = {}) => {
    if (options.method === 'PUT') {
      puts.push(JSON.parse(options.body));
      return Promise.resolve({ ok: true, json: async () => ({ success: true, futureAssignedVisits: [] }) });
    }
    return Promise.resolve({ ok: true, json: async () => ({ technicians: [tech] }) });
  });
  vi.stubGlobal('fetch', fetchMock);
  render(<TeamTab showToast={vi.fn()} />);
  return puts;
}

describe('TeamTab legal name', () => {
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

  it('shows the saved legal name on Edit and sends the typed one on Save', async () => {
    const puts = setup({ ...BASE_TECH, applicator_printed_name: 'River Example' });
    fireEvent.click(await personButton('Edit'));
    const input = screen.getByLabelText('Legal name');
    expect(input).toHaveValue('River Example');
    fireEvent.change(input, { target: { value: 'River Lee Example' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0].legalName).toBe('River Lee Example');
  });
});
