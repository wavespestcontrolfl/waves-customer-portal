// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { _resetAdminReadCacheForTests } from '../../lib/adminReadCache';

vi.mock('../../components/AddressAutocomplete', () => ({ default: () => <div /> }));

import { TeamTab } from './staff/TeamTab';
import { personButton } from './staff/rosterTestKit';

const BASE_TECH = {
  id: 'tech-1', name: 'River Tech', email: 'river@example.com', role: 'technician',
  active: true, employment_status: 'active', field_dispatchable: true,
};

function setup(tech) {
  const puts = [];
  vi.stubGlobal('fetch', vi.fn((url, options = {}) => {
    if (options.method === 'PUT') {
      puts.push(JSON.parse(options.body));
      return Promise.resolve({ ok: true, json: async () => ({ success: true, futureAssignedVisits: [] }) });
    }
    return Promise.resolve({ ok: true, json: async () => ({ technicians: [tech] }) });
  }));
  render(<TeamTab showToast={vi.fn()} />);
  return puts;
}

// The estimate tool's per-technician switch (GATE_TECH_ESTIMATES, 2026-11-09), shown and saved like Can move visits.
describe('TeamTab Can create estimates', () => {
  beforeEach(() => {
    _resetAdminReadCacheForTests();
    localStorage.clear();
    localStorage.setItem('waves_admin_token', 'admin-token');
    localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'admin' }));
  });
  afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  it('shows the saved switch and sends the change on Save', async () => {
    const puts = setup({ ...BASE_TECH, can_create_estimates: false });
    fireEvent.click(await personButton('Edit'));
    const box = screen.getByRole('checkbox', { name: /Can create estimates/ });
    expect(box).not.toBeChecked();
    fireEvent.click(box);
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0].canCreateEstimates).toBe(true);
  });

  it('a technician who has it loads ticked and saves unchanged', async () => {
    const puts = setup({ ...BASE_TECH, can_create_estimates: true });
    fireEvent.click(await personButton('Edit'));
    expect(screen.getByRole('checkbox', { name: /Can create estimates/ })).toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0].canCreateEstimates).toBe(true);
  });

  it('a row without the switch saves without it, so an edit never turns it off', async () => {
    const puts = setup(BASE_TECH);
    fireEvent.click(await personButton('Edit'));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]).not.toHaveProperty('canCreateEstimates');
  });

  it('the add form does not show it: a new technician starts off', async () => {
    setup(BASE_TECH);
    fireEvent.click(await screen.findByRole('button', { name: 'Add technician' }));
    expect(screen.queryByRole('checkbox', { name: /Can create estimates/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('checkbox', { name: /Can raise estimate prices/ })).not.toBeInTheDocument();
  });

  it('shows Can raise estimate prices on Edit, leaves it unsent when unknown, and sends boolean on toggle', async () => {
    const puts = setup({ ...BASE_TECH, can_create_estimates: true, can_raise_estimate_prices: false });
    fireEvent.click(await personButton('Edit'));
    const box = screen.getByRole('checkbox', { name: /Can raise estimate prices/ });
    expect(box).not.toBeChecked();
    fireEvent.click(box);
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0].canRaiseEstimatePrices).toBe(true);
  });

  it('sends Can use office messages only when it changed, so a stale form never hands it back', async () => {
    const puts = setup({ ...BASE_TECH, can_use_office_messages: false });
    const save = async (toggle, n) => {
      fireEvent.click(await personButton('Edit'));
      const box = screen.getByRole('checkbox', { name: 'Can use office messages' });
      expect(box).not.toBeChecked();
      if (toggle) fireEvent.click(box);
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => expect(puts).toHaveLength(n));
      return puts[n - 1];
    };
    expect(await save(false, 1)).not.toHaveProperty('canUseOfficeMessages');
    expect((await save(true, 2)).canUseOfficeMessages).toBe(true);
  });

  it('shows Can buy supplies without approval to the owner login only, and sends it only when it changed', async () => {
    const name = 'Can buy supplies without approval';
    const puts = setup({ ...BASE_TECH, can_buy_supplies: false });
    fireEvent.click(await personButton('Edit'));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]).not.toHaveProperty('canBuySupplies');
    fireEvent.click(await personButton('Edit'));
    expect(screen.getByRole('checkbox', { name })).not.toBeChecked();
    fireEvent.click(screen.getByRole('checkbox', { name }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(puts).toHaveLength(2));
    expect(puts[1].canBuySupplies).toBe(true);
    cleanup();
    setup(BASE_TECH); // any other login: the server does not send it
    fireEvent.click(await personButton('Edit'));
    expect(screen.queryByRole('checkbox', { name })).not.toBeInTheDocument();
  });

  it('shows Can handle billing on Edit and sends it on toggle', async () => {
    const puts = setup({ ...BASE_TECH, can_manage_billing: false });
    fireEvent.click(await personButton('Edit'));
    const box = screen.getByRole('checkbox', { name: /Can handle billing/ });
    expect(box).not.toBeChecked();
    fireEvent.click(box);
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0].canManageBilling).toBe(true);
  });

  it('leaves Can handle billing out of a save that did not change it, so a stale form cannot hand it back', async () => {
    const puts = setup({ ...BASE_TECH, can_manage_billing: true });
    fireEvent.click(await personButton('Edit'));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]).not.toHaveProperty('canManageBilling');
  });
});
