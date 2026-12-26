// @vitest-environment jsdom
// My Property asks a short list (owner 2026-12-26). A question it dropped shows only where the customer had answered
// it, so an old answer that still reaches the technician or the scheduler can be fixed or cleared.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../utils/api', () => ({
  default: {
    getPropertyPreferences: vi.fn(),
    getWateringPlan: vi.fn(),
    updatePropertyPreferences: vi.fn(),
    getServicePreferences: vi.fn(),
    updateServicePreferences: vi.fn(),
  },
}));

import api from '../utils/api';
import { PropertyTab } from './PortalPage';

const customer = { id: 'cust-1', firstName: 'Pat', lastName: 'Customer', phone: '9415551234', email: 'pat@example.com', tier: 'Gold', property: {} };
const open = async (hash, preferences) => {
  window.history.replaceState(null, '', `/?tab=property#${hash}`);
  api.getPropertyPreferences.mockResolvedValue({ preferences, hasLawnCare: true });
  render(<PropertyTab customer={customer} />);
  await waitFor(() => expect(document.getElementById(hash)).not.toBeNull());
  return document.getElementById(hash);
};
const lastSave = async () => {
  await waitFor(() => expect(api.updatePropertyPreferences).toHaveBeenCalled(), { timeout: 3000 });
  return api.updatePropertyPreferences.mock.calls.at(-1)[0];
};

beforeEach(() => {
  vi.clearAllMocks();
  api.getWateringPlan.mockResolvedValue({ available: false });
  api.getServicePreferences.mockResolvedValue({ preferences: {} });
  api.updatePropertyPreferences.mockResolvedValue({ preferences: {}, saved: true });
});
afterEach(() => { cleanup(); window.history.replaceState(null, '', '/'); vi.restoreAllMocks(); });

describe('best day and time', () => {
  it('asks for a half day, has no "Any", and tapping the picked one again goes back to any time', async () => {
    const section = await open('best-time', { preferredTime: 'no_preference' });
    expect(section).not.toHaveTextContent(/\bAny\b(?! day)/);
    fireEvent.click(screen.getByRole('button', { name: 'Afternoon' }));
    expect(await lastSave()).toMatchObject({ preferredTime: 'afternoon' });
    fireEvent.click(screen.getByRole('button', { name: 'Afternoon' }));
    await waitFor(() => expect(api.updatePropertyPreferences.mock.calls.at(-1)[0]).toMatchObject({ preferredTime: 'no_preference' }), { timeout: 3000 });
  });

  it('offers all seven days, and a weekend day saves', async () => {
    await open('best-time', { preferredDay: 'no_preference' });
    for (const day of ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']) expect(screen.getByRole('button', { name: day })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Sat' }));
    await waitFor(() => expect(api.updatePropertyPreferences).toHaveBeenCalledWith(expect.objectContaining({ preferredDay: 'saturday' })), { timeout: 4000 });
  });

  it.each([['early_morning', 'Morning'], ['midday', 'Afternoon']])('a saved %s shows as %s, and one tap clears it', async (saved, label) => {
    await open('best-time', { preferredTime: saved });
    expect(screen.getByRole('button', { name: label })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(screen.getByRole('button', { name: label }));
    expect(await lastSave()).toMatchObject({ preferredTime: 'no_preference' });
  });
});

describe('dropped questions', () => {
  it('a customer who never answered them does not see them', async () => {
    const preferences = { petCount: 1, petsStructured: [{ name: 'Max', type: 'Dog', breed: '', indoor: '', temperament: '' }], rainSensor: false, irrigationZones: 0 };
    for (const hash of ['irrigation', 'mowing', 'hoa', 'pets']) {
      const section = await open(hash, preferences);
      expect(section).not.toHaveTextContent(/Rain sensor|Number of zones|Controller location|Known issues|Typical time|HOA name|Management company|Breed|Temperament/);
      cleanup();
    }
  });

  it('a saved mowing time still shows, and can be cleared', async () => {
    await open('mowing', { mowingDays: ['Wed'], mowingTimeOfDay: 'morning' });
    fireEvent.click(screen.getByRole('button', { name: 'Morning' }));
    expect(await lastSave()).toMatchObject({ mowingTimeOfDay: '' });
  });

  it('a saved HOA answer still shows, and the field stays while it is emptied', async () => {
    await open('hoa', { hoaPhone: '(941) 555-0100' });
    expect(screen.queryByLabelText('HOA name')).toBeNull();
    fireEvent.change(screen.getByLabelText('Contact phone'), { target: { value: '' } });
    expect(screen.getByLabelText('Contact phone')).toBeInTheDocument();
    expect(await lastSave()).toMatchObject({ hoaPhone: '' });
  });

  it('asks for weekly inches by itself only when mixed heads leave them impossible to work out', async () => {
    const schedule = { irrigationRunMinutes: 20, wateringDays: ['Mon', 'Thu'] };
    await open('irrigation', { ...schedule, irrigationSystemType: ['spray'] });
    expect(screen.queryByLabelText('Weekly irrigation inches')).toBeNull();
    cleanup();
    await open('irrigation', { ...schedule, irrigationSystemType: ['spray', 'rotor'] });
    expect(screen.getByLabelText('Weekly irrigation inches')).toBeInTheDocument();
  });
});
