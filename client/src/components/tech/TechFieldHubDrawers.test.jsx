// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import TechFieldShell from './TechFieldShell';
import TechNavigationLock from './TechNavigationLock';

vi.mock('qrcode', () => ({
  default: { toDataURL: vi.fn().mockResolvedValue('data:image/png;base64,MOCKQR') },
}));

beforeEach(() => {
  window.localStorage.clear();
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
    ok: true,
    json: async () => ({
      stopServiceLines: { 'row:two': 'mosquito' },
      walesOrder: [{ step: 1, code: 'PREFILL', label: 'Pre-fill tank 25-50%' }],
      rinsateRules: ['Never dump on storm drains.'],
      calculators: { bedGranularProducts: {}, soilDrenchProducts: {} },
      products: [
        {
          id: 'p1', name: 'CrossCheck Plus', epaRegNumber: '279-3206', signalWord: 'CAUTION', activeIngredient: 'Bifenthrin', sdsUrl: '/labels/crosscheck-sds.pdf',
          useSiteRates: [
            { site: 'pest', siteLabel: 'Pest band', serviceLines: ['pest'], basis: 'per_gallon', unit: 'fl oz', defaultRate: 0.5 },
            { site: 'mosquito', siteLabel: 'Mosquito leaves', serviceLines: ['mosquito'], basis: 'per_gallon', unit: 'fl oz', defaultRate: 0.5 },
          ],
        },
        { id: 'p2', name: 'TruFuel 50:1 Pre-Mixed Fuel + Oil (2-cycle)', category: 'supplies', epaRegNumber: null, signalWord: 'DANGER', activeIngredient: null, sdsUrl: null },
      ],
    }),
  }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function renderFieldShell(path = '/admin/today') {
  return render(
    <TechNavigationLock>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/admin/today" element={<TechFieldShell techRole="technician" />}>
            <Route index element={<div>Today route</div>} />
          </Route>
        </Routes>
      </MemoryRouter>
    </TechNavigationLock>,
  );
}

it('opens the Emergency SOS drawer with two-vehicle eye flush wording, 1-tap calls, and loud missing-SDS fallback', async () => {
  renderFieldShell();
  fireEvent.click(screen.getByRole('button', { name: 'SOS' }));
  expect(screen.getByRole('dialog', { name: 'Emergency' })).toBeInTheDocument();
  expect(screen.getAllByText(/fresh-water tank or nearest hose spigot/i).length).toBeGreaterThanOrEqual(2);
  expect(screen.queryByText(/eyewash|65-gal/i)).not.toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Call 911' })).toHaveAttribute('href', 'tel:911');
  expect(screen.getByRole('link', { name: /Poison Control/i })).toHaveAttribute('href', 'tel:18002221222');
  await waitFor(() => expect(screen.getByText('CrossCheck Plus')).toBeInTheDocument());
  expect(screen.getByText('TruFuel 50:1 Pre-Mixed Fuel + Oil (2-cycle)')).toBeInTheDocument();
  expect(screen.getByText(/No SDS link — use truck binder/i)).toBeInTheDocument();
});

it('renders verified 24/7 hospitals and core emergency contacts in Today SOS when offline', () => {
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
  renderFieldShell();
  fireEvent.click(screen.getByRole('button', { name: 'SOS' }));
  expect(screen.getByRole('dialog', { name: 'Emergency' })).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Call 911' })).toHaveAttribute('href', 'tel:911');
  expect(screen.getByText('Lakewood Ranch Medical Center')).toBeInTheDocument();
  expect(screen.getByText('Sarasota Memorial Hospital – Sarasota')).toBeInTheDocument();
  expect(screen.getByText('AdventHealth Port Charlotte')).toBeInTheDocument();
});

it('opens the same Mix pop-up as SOPs, on the open visit\'s own service', async () => {
  renderFieldShell('/admin/today?visit=row%3Atwo');
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Mix' }));
  const mix = await screen.findByRole('dialog', { name: 'Mix' });
  await within(mix).findByRole('region', { name: 'Guides' });
  fireEvent.change(within(mix).getByRole('combobox', { name: 'Product' }), { target: { value: 'p1' } });
  expect(within(mix).getByRole('combobox', { name: 'Use' })).toHaveDisplayValue('Mosquito leaves');
  fireEvent.click(within(mix).getByRole('button', { name: 'Close' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
});
