// @vitest-environment jsdom
// The Pets form's kinds (owner 2026-12-18): main row shows Dog, Cat and Other only;
// picking Other reveals optional sub-choices whose four specialty values (owner 2026-11-15)
// stay exact so the technician's lawn visit brief keeps reading them (server/services/lawn-label-animal-lines.js).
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
const blankPet = { name: '', type: '', breed: '', indoor: '', temperament: '' };

beforeEach(() => {
  window.history.replaceState(null, '', '/?tab=property#pets'); // opens that section
  vi.clearAllMocks();
  api.getWateringPlan.mockResolvedValue({ available: false });
  api.getServicePreferences.mockResolvedValue({ preferences: {} });
  api.updatePropertyPreferences.mockResolvedValue({ preferences: {}, saved: true });
  api.getPropertyPreferences.mockResolvedValue({ preferences: { petCount: 1, petsStructured: [{ ...blankPet }] }, hasLawnCare: false });
});
afterEach(() => {  window.history.replaceState(null, '', '/'); cleanup(); vi.restoreAllMocks(); });

const TOP_KINDS = [
  ['Dog', 'Dog'],
  ['Cat', 'Cat'],
  ['Other', 'Other'],
];

const OTHER_SUBKINDS = [
  ['Other', 'Other pet'],
  ['Birds', 'Chickens or other birds'],
  ['Grass eater', 'Rabbit, tortoise or other grass eater'],
  ['Fish pond', 'Fish pond'],
  ['Beehives', 'Beehives'],
];

describe('Pets form kinds', () => {
  it('shows only Dog, Cat and Other until Other is chosen', async () => {
    render(<PropertyTab customer={customer} />);
    await screen.findByText('Pet 1');
    for (const [, label] of TOP_KINDS) expect(screen.getByRole('button', { name: label })).toBeInTheDocument();
    for (const [, label] of OTHER_SUBKINDS) expect(screen.queryByRole('button', { name: label })).not.toBeInTheDocument();
  });

  it.each(TOP_KINDS)('choosing top-level %s saves that stable value', async (value, label) => {
    render(<PropertyTab customer={customer} />);
    await screen.findByText('Pet 1');
    fireEvent.click(screen.getByRole('button', { name: label }));
    expect(screen.getByRole('button', { name: label })).toHaveAttribute('aria-pressed', 'true');
    await waitFor(() => expect(api.updatePropertyPreferences).toHaveBeenCalled(), { timeout: 3000 });
    const sent = api.updatePropertyPreferences.mock.calls.at(-1)[0];
    expect(sent.petsStructured[0]).toMatchObject({ type: value });
  });

  it.each(OTHER_SUBKINDS.slice(1))('choosing %s under Other saves that stable value', async (value, label) => {
    render(<PropertyTab customer={customer} />);
    await screen.findByText('Pet 1');
    fireEvent.click(screen.getByRole('button', { name: 'Other' }));
    expect(screen.getByRole('button', { name: 'Other pet' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText('Helps technicians plan treatments around ponds, hives, and backyard animals.')).toBeInTheDocument();
    expect(screen.queryByText(/safe treatments/i)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: label }));
    expect(screen.getByRole('button', { name: 'Other' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: label })).toHaveAttribute('aria-pressed', 'true');
    await waitFor(() => expect(api.updatePropertyPreferences).toHaveBeenCalled(), { timeout: 3000 });
    const sent = api.updatePropertyPreferences.mock.calls.at(-1)[0];
    expect(sent.petsStructured[0]).toMatchObject({ type: value });
  });

  it('clicking already-active Other keeps a chosen sub-kind, and switching back to Other pet or Dog updates cleanly', async () => {
    api.getPropertyPreferences.mockResolvedValue({ preferences: { petCount: 1, petsStructured: [{ ...blankPet, name: 'Henny', type: 'Birds' }] }, hasLawnCare: false });
    render(<PropertyTab customer={customer} />);
    await screen.findByText('Pet 1');
    fireEvent.click(screen.getByRole('button', { name: 'Other' }));
    expect(screen.getByRole('button', { name: 'Chickens or other birds' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(screen.getByRole('button', { name: 'Other pet' }));
    expect(screen.getByRole('button', { name: 'Other pet' })).toHaveAttribute('aria-pressed', 'true');
    await waitFor(() => expect(api.updatePropertyPreferences).toHaveBeenCalled(), { timeout: 3000 });
    expect(api.updatePropertyPreferences.mock.calls.at(-1)[0].petsStructured[0]).toMatchObject({ type: 'Other' });

    fireEvent.click(screen.getByRole('button', { name: 'Dog' }));
    expect(screen.queryByRole('button', { name: 'Chickens or other birds' })).not.toBeInTheDocument();
    await waitFor(() => expect(api.updatePropertyPreferences.mock.calls.at(-1)[0].petsStructured[0]).toMatchObject({ type: 'Dog' }), { timeout: 3000 });
  });

  it('a saved specialty kind opens Other with that sub-choice active, and other fields stay available', async () => {
    api.getPropertyPreferences.mockResolvedValue({ preferences: { petCount: 1, petsStructured: [{ ...blankPet, name: 'Shelly', type: 'Grass eater', breed: 'Gopher tortoise' }] }, hasLawnCare: false });
    render(<PropertyTab customer={customer} />);
    await screen.findByText('Pet 1');
    expect(screen.getByRole('button', { name: 'Other' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'Rabbit, tortoise or other grass eater' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByLabelText('Pet 1 name')).toHaveValue('Shelly');
    expect(screen.getByLabelText('Pet 1 breed')).toBeInTheDocument();
  });

  it('matches lowercase saved specialty values case-insensitively', async () => {
    api.getPropertyPreferences.mockResolvedValue({ preferences: { petCount: 1, petsStructured: [{ ...blankPet, name: 'Koi', type: 'fish pond' }] }, hasLawnCare: false });
    render(<PropertyTab customer={customer} />);
    await screen.findByText('Pet 1');
    expect(screen.getByRole('button', { name: 'Other' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'Fish pond' })).toHaveAttribute('aria-pressed', 'true');
  });
});
