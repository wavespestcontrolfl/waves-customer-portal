// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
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
      date: '2026-11-28',
      stopCount: 4,
      totalLawnSqft: 12000,
      estimatedRigLoads: {
        tank_110_1: { gallons: 24, fullTanks: 0.22 },
        tank_110_2: { gallons: null, treeShrubStops: 1 },
        flowzone_4_gal: { gallons: 3, fills: 1 },
        bg_1_gal: { gallons: 0.5, fills: 1 },
      },
      walesOrder: [{ step: 1, code: 'PREFILL', label: 'Pre-fill tank 25-50%' }],
      rinsateRules: ['Never dump on storm drains.'],
      routeWarnings: [],
      calculators: {
        spreaderCatalog: {
          spreader: 'LESCO rotary',
          firstUseRule: 'First-use weigh test: weigh product in and out.',
          handheldRule: 'LESCO 5 lb handheld uses a 1-5 dial.',
          rows: [
            { productMatch: 'LESCO 10-0-22', lbPer1000: 4.5, setting: 12, settingLabel: '#12', basis: 'tested', basisLabel: 'Field tested' },
            { productMatch: 'Heritage G', lbPer1000: 2, setting: 10.5, settingLabel: '#10½', basis: 'label_number', basisLabel: 'Label number' },
            { productMatch: 'Heritage G', lbPer1000: 3, setting: 13.5, settingLabel: '#13½', basis: 'label_number', basisLabel: 'Label number' },
          ],
          weighTestOnly: [{ productMatch: 'Snapshot 2.5TG', reason: 'Weigh bed dose (1 lb = 3 cups).' }],
          noNumber: [{ productMatch: 'Advion Insect Granule', reason: 'Hand shaker on tunnel spots only.' }],
        },
      },
      products: [
        { id: 'p1', name: 'CrossCheck Plus', epaRegNumber: '279-3206', signalWord: 'CAUTION', activeIngredient: 'Bifenthrin', sdsUrl: '/labels/crosscheck-sds.pdf' },
        { id: 'p2', name: 'TruFuel 50:1 Pre-Mixed Fuel + Oil (2-cycle)', category: 'supplies', epaRegNumber: null, signalWord: 'DANGER', activeIngredient: null, sdsUrl: null },
      ],
    }),
  }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function renderFieldShell() {
  return render(
    <TechNavigationLock>
      <MemoryRouter initialEntries={['/admin/today']}>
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
  expect(screen.getByRole('dialog', { name: 'Emergency SOS' })).toBeInTheDocument();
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
  expect(screen.getByRole('dialog', { name: 'Emergency SOS' })).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Call 911' })).toHaveAttribute('href', 'tel:911');
  expect(screen.getByText('Lakewood Ranch Medical Center')).toBeInTheDocument();
  expect(screen.getByText('Sarasota Memorial Hospital – Sarasota')).toBeInTheDocument();
  expect(screen.getByText('AdventHealth Port Charlotte')).toBeInTheDocument();
});

it('keeps a single keyboard stop and follows the selected Mix tool across both ends', async () => {
  renderFieldShell();
  fireEvent.click(screen.getByRole('button', { name: 'Mix' }));
  await screen.findByText(/12,000 measured lawn sq ft/i);
  const tabs = screen.getAllByRole('tab');
  expect(tabs).toHaveLength(5);
  tabs[0].focus();
  for (const [key, index] of [['ArrowLeft', 4], ['ArrowRight', 0], ['End', 4], ['Home', 0], ['ArrowRight', 1]]) {
    fireEvent.keyDown(document.activeElement, { key });
    expect(tabs[index]).toHaveFocus();
    expect(screen.getByRole('tab', { selected: true })).toBe(tabs[index]);
    expect(tabs.filter((tab) => tab.tabIndex === 0)).toEqual([tabs[index]]);
  }
});

it('opens the Mix drawer with morning route loads and offline top-off/spreader tabs', async () => {
  renderFieldShell();
  fireEvent.click(screen.getByRole('button', { name: 'Mix' }));
  expect(screen.getByRole('dialog', { name: 'Mix and Calculators' })).toBeInTheDocument();
  await waitFor(() => expect(screen.getByText(/12,000 measured lawn sq ft/i)).toBeInTheDocument());

  fireEvent.click(screen.getByRole('tab', { name: 'Top-Off' }));
  expect(screen.getByText(/Add 60 gal water \+ 45 units product/i)).toBeInTheDocument();

  fireEvent.click(screen.getByRole('tab', { name: 'Spreader & T&S' }));
  expect(screen.getByText(/135 lb total → 3 whole 50-lb bag/i)).toBeInTheDocument();
  expect(screen.getByText(/LESCO #12 \(field tested\)/i)).toBeInTheDocument();
  expect(screen.getByText(/1\.3 lb/i)).toBeInTheDocument();

  const prodSelect = screen.getByLabelText('Granular product');
  fireEvent.change(prodSelect, { target: { value: 'Snapshot 2.5TG' } });
  expect(screen.getByText(/Weigh bed dose \(1 lb = 3 cups\)/i)).toBeInTheDocument();

  fireEvent.change(prodSelect, { target: { value: 'Heritage G' } });
  expect(screen.getByText(/No dial number at 4\.5 lb\/1,000/i)).toBeInTheDocument();
  expect(screen.getByText(/#10½ at 2 lb \(Label number\)/i)).toBeInTheDocument();
});

it('opens the Walk-up Quote QR drawer from the 1-tap Quote QR pill', async () => {
  renderFieldShell();
  fireEvent.click(screen.getByRole('button', { name: 'Quote QR' }));
  expect(screen.getByRole('dialog', { name: 'Walk-up Quote QR' })).toBeInTheDocument();
  await waitFor(() => {
    expect(screen.getByRole('img', { name: 'QR code for walk-up quote form' })).toHaveAttribute(
      'src',
      'data:image/png;base64,MOCKQR',
    );
  });
});
