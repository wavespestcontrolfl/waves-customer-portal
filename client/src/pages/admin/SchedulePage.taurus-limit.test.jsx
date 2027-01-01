// @vitest-environment jsdom
//
// CompletionPanel-level coverage for Taurus SC's yearly label limit (owner
// 2026-11-19): /default-products carries the server's answer (whether another
// 0.06% application fits); when none fits the pest house mix seeds without Taurus, a manual Taurus warns (never
// blocks), and an unknown count (failed request, or no key) leaves Taurus out too and says so.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CompletionPanel } from './SchedulePage';

const FULL = { high: 2, low: 0, count: 2, eligible: false, eligibleHigh: false, year: 2026 };
const ROOM = { high: 1, low: 0, count: 1, eligible: true, eligibleHigh: true, year: 2026 };
const UNKNOWN_LINE = 'Skip Navigator and Taurus: yearly count unavailable.';

const pestCatalog = [
  { id: 'p0', name: 'Navigator SC', category: 'Insecticide' },
  { id: 'p1', name: 'Taurus SC', category: 'Insecticide' },
  { id: 'p2', name: 'LESCO Crosscheck Plus', category: 'Insecticide' },
  { id: 'p3', name: 'LESCO 90/10 Nonionic Surfactant', category: 'Adjuvant' },
];

const pestService = () => ({
  id: 'pest-visit-1',
  customerId: 'pest-customer-1',
  customerName: 'Synthetic Pest Customer',
  serviceType: 'General Pest Control (Quarterly)',
  status: 'confirmed',
  scheduledDate: '2099-01-01',
  estimatedPrice: 120,
  completionProfile: { serviceKey: 'pest_general_quarterly', requiresProducts: true },
});

// `defaults`: the /default-products body extras; 'fail': the request rejects.
function stubFetch(defaults) {
  vi.stubGlobal('fetch', vi.fn(async (url) => {
    if (String(url).includes('/default-products')) {
      if (defaults === 'fail') throw new Error('network down');
      return {
        ok: true,
        json: async () => ({
          serviceId: 'pest-visit-1', programKey: 'pest',
          matchedVisit: { visit: 1, reason: 'pest_general', matched: true },
          source: 'none', products: [], unresolved: [], ...defaults,
        }),
      };
    }
    return { ok: true, json: async () => ({ customer: {}, actions: [], available: false }) };
  }));
}

async function openPanel(defaults) {
  stubFetch(defaults);
  await act(async () => {
    render(<CompletionPanel service={pestService()} products={pestCatalog} onClose={() => {}} onSubmit={vi.fn().mockResolvedValue({})} />);
  });
}

beforeEach(() => {
  localStorage.clear();
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1024 });
  vi.stubGlobal('scrollTo', vi.fn());
  vi.stubGlobal('alert', vi.fn());
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

// Owner 2026-12-28: the Job tab not opened, the full form still starts on this home's own tanks, not a 240 ft home's.
it.each([[150, '0.2', '0.781', false], [null, '0.6', '1.25', true]])('starts the outside tanks on the home\'s feet (%s)', async (feet, taurus, crosscheck, warns) => {
  const pestBand = { status: 'target', galPer1000: 1.5, crosscheckPerGal: 0.625 };
  await openPanel({ taurusYearly: ROOM, pestBand, pestSizing: { linearFtPerimeter: feet, linearFtSource: feet && 'property' } });
  await screen.findByText('LESCO Crosscheck Plus');
  const amounts = [...document.querySelectorAll('input')].map((input) => input.value);
  expect(amounts).toEqual(expect.arrayContaining([taurus, crosscheck]));
  expect(Boolean(screen.queryByText('Linear feet missing. Amounts are for 240 ft.'))).toBe(warns);
});

it('no application fits: seeds the mix without Navigator, keeps Crosscheck and the surfactant, and says why', async () => {
  await openPanel({ taurusYearly: FULL });
  await screen.findByText('LESCO Crosscheck Plus');
  expect(screen.getByText('LESCO 90/10 Nonionic Surfactant')).toBeTruthy();
  expect(screen.queryByText('Navigator SC')).toBeNull();
  expect(screen.getByText("Skip Navigator and Taurus: yearly label limit reached (2 this year).")).toBeTruthy();
});

it('phone layout: shows the same left-out line beside the products', async () => {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
  await openPanel({ taurusYearly: FULL });
  await screen.findByText('LESCO Crosscheck Plus');
  expect(screen.queryByText('Navigator SC')).toBeNull();
  expect(screen.getByText("Skip Navigator and Taurus: yearly label limit reached (2 this year).")).toBeTruthy();
});

it('room under the label: seeds the whole mix and says nothing', async () => {
  await openPanel({ taurusYearly: ROOM });
  await screen.findByText('Navigator SC');
  expect(screen.queryByText('Taurus SC')).toBeNull();
  expect(screen.getByText('LESCO Crosscheck Plus')).toBeTruthy();
  expect(screen.queryByText(/yearly (Navigator )?limit/)).toBeNull();
});

it('unknown count (no key, null, or a failed request): seeds the mix without Navigator and says the count is unavailable', async () => {
  for (const defaults of [{}, { taurusYearly: null }, 'fail']) {
    await openPanel(defaults);
    await screen.findByText('LESCO Crosscheck Plus');
    expect(screen.getByText('LESCO 90/10 Nonionic Surfactant')).toBeTruthy();
    expect(screen.queryByText('Navigator SC')).toBeNull();
    expect(screen.getByText(UNKNOWN_LINE)).toBeTruthy();
    cleanup();
  }
});

it('adding Taurus back by hand when none fits warns (the left-out line gives way to the warning)', async () => {
  await openPanel({ taurusYearly: FULL });
  await screen.findByText('LESCO Crosscheck Plus');
  fireEvent.change(screen.getByLabelText('Search products'), { target: { value: 'Taurus' } });
  fireEvent.click(await screen.findByText('Taurus SC'));
  await waitFor(() => expect(screen.getByText("Over the label's yearly Navigator limit at this home. Navigator, Taurus and Termidor SC share one yearly count.")).toBeTruthy());
  expect(screen.queryByText(/Skip Navigator/)).toBeNull();
});

it('adding Taurus back by hand when the count is unknown keeps a warn-only unknown-history notice', async () => {
  await openPanel({ taurusYearly: null });
  await screen.findByText('LESCO Crosscheck Plus');
  fireEvent.change(screen.getByLabelText('Search products'), { target: { value: 'Taurus' } });
  fireEvent.click(await screen.findByText('Taurus SC'));
  await waitFor(() => expect(screen.getByText("This year's Navigator count is unavailable. Confirm this home is still within the label's yearly limit before applying. Navigator, Taurus and Termidor SC share one yearly count.")).toBeTruthy());
});

it('termite treatment visit does not show perimeter-pest Taurus warnings when Taurus SC is selected', async () => {
  stubFetch({ taurusYearly: FULL, programKey: 'termite', matchedVisit: { visit: 3, reason: 'termite_liquid', matched: true } });
  await act(async () => {
    render(<CompletionPanel
      service={{ ...pestService(), serviceType: 'Subterranean Termite Liquid Treatment', completionProfile: { serviceKey: 'termite_liquid_perimeter', requiresProducts: true } }}
      products={pestCatalog}
      onClose={() => {}}
      onSubmit={vi.fn().mockResolvedValue({})}
    />);
  });
  fireEvent.change(screen.getByLabelText('Search products'), { target: { value: 'Taurus' } });
  fireEvent.click(await screen.findByText('Taurus SC'));
  expect(screen.queryByText(/yearly Navigator limit/i)).toBeNull();
  expect(screen.queryByText(/Navigator count is unavailable/i)).toBeNull();
});

// serviceType, serviceKey, the method the row starts with
it.each([
  ['Termite Spot Treatment Service', 'termite_spot_treatment', 'Spot treatment'],
  ['Subterranean Termite Liquid Treatment', 'termite_liquid', 'Soil drench'],
  ['Drill-and-Foam Termite', 'foam_drill', 'Spot treatment'],
  ['Recurring Foam Treatment', 'foam_recurring', 'Spot treatment'],
  ['Recurring Termite Foam Service', undefined, 'Spot treatment'],
])('%s opens Navigator SC at 0.8 fl oz per gallon (0.06%%, the least its label allows)', async (serviceType, serviceKey, method) => {
  stubFetch({ taurusYearly: FULL, programKey: 'termite', matchedVisit: { visit: 3, reason: 'termite_liquid', matched: true } });
  await act(async () => {
    render(<CompletionPanel
      service={{ ...pestService(), serviceType, completionProfile: { serviceKey, requiresProducts: true } }}
      products={[{ id: 'n1', name: 'Navigator SC', category: 'termiticide / insecticide', epa_reg_number: '93182-23', default_rate: '0.4-0.8', default_unit: 'fl_oz/gal' }]}
      onClose={() => {}}
      onSubmit={vi.fn().mockResolvedValue({})}
    />);
  });
  fireEvent.change(screen.getByLabelText('Search products'), { target: { value: 'Navigator' } });
  fireEvent.click(await screen.findByText('Navigator SC'));
  await waitFor(() => expect(screen.getByDisplayValue('0.8')).toBeTruthy());
  expect(screen.getByDisplayValue(method)).toBeTruthy();
  for (const wrong of ['0.4', '0.292', 'Station check', 'Perimeter spray']) expect(screen.queryByDisplayValue(wrong)).toBeNull();
  expect(screen.queryByText(/share one yearly count/)).toBeNull();
  const most = method === 'Soil drench' ? '1.6' : '0.8';
  fireEvent.change(screen.getByDisplayValue('0.8'), { target: { value: most } });
  expect(screen.queryByText(/the most its label allows/)).toBeNull();
  fireEvent.change(screen.getByDisplayValue(most), { target: { value: '2' } });
  expect(screen.getByText(new RegExp(`Navigator SC is over ${most} fl oz per gallon`))).toBeTruthy();
});
