// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import TechMixCalcDrawer from './TechMixCalcDrawer';
import { formatFieldAmount, calcBagBreakdown, computeSiteMix } from '../../lib/product-use-rates';

vi.mock('../../lib/adminAuth', () => ({ getAdminAuthToken: () => 'test-token' }));

describe('product-use-rates client helper', () => {
  it('never outputs mL for sprays and computes teaspoons, % v/v surfactant, and real bag leftover lb', () => {
    expect(formatFieldAmount(0.042, 'fl oz')).toBe('1/4 tsp (0.042 fl oz)');
    expect(formatFieldAmount(5, 'ml')).toBe('');
    expect(calcBagBreakdown(50, 30)).toEqual({ totalLb: 50, bagWeightLb: 30, wholeBags: 2, leftoverLb: 10 });

    const surfac = { name: 'Surf-AC 910' };
    const site = { site: 'nis', siteLabel: 'Herbicide NIS', basis: 'pct_tank_volume', defaultRate: 0.25, rateMin: 0.25, rateMax: 0.5, unit: '% v/v' };
    expect(computeSiteMix({ product: surfac, site, rate: 0.25, gallons: 4 }).formatted).toBe('1.28 fl oz');
  });
});

describe('TechMixCalcDrawer All-Inventory Mix & real bag-weight spreader', () => {
  let fetchSpy;

  beforeEach(() => {
    window.localStorage.clear();
    fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      if (String(url).includes('/tech/mix-plan')) {
        return {
          ok: true,
          json: async () => ({
            date: '2026-12-19',
            stopCount: 3,
            stopServiceLines: { 'row:svc-mosq': 'mosquito' },
            totalLawnSqft: 25000,
            estimatedRigLoads: { tank_110_1: { gallons: 50 }, tank_110_2: { treeShrubStops: 0 }, flowzone_4_gal: { gallons: 0, fills: 0 }, bg_1_gal: { gallons: 0 } },
            walesOrder: [],
            rinsateRules: [],
            routeWarnings: [],
            calculators: {
              spreaderCatalog: {
                spreader: 'LESCO rotary',
                rows: [
                  { productMatch: 'LESCO 10-0-22', lbPer1000: 4.5, setting: 12, settingLabel: '#12', basis: 'tested', basisLabel: 'Field tested', bagWeightLb: 50 },
                  { productMatch: 'Heritage G', lbPer1000: 2, setting: 10.5, settingLabel: '#10½', basis: 'label_number', basisLabel: 'Label number', bagWeightLb: 30 },
                ],
                weighTestOnly: [],
                noNumber: [],
              },
            },
          }),
        };
      }
      if (String(url).includes('/tech/knowledge/reference')) {
        return {
          ok: true,
          json: async () => ({
            products: [
              {
                id: 'p-surfac',
                name: 'Surf-AC 910 Nonionic Surfactant',
                inStock: true,
                labelVerified: true,
                useSiteRates: [
                  { site: 'herbicide_nis_pct', siteLabel: 'Herbicide / weed tank mix (0.25% v/v)', serviceLines: ['lawn'], basis: 'pct_tank_volume', rateMin: 0.25, rateMax: 0.5, defaultRate: 0.25, unit: '% v/v' },
                ],
              },
              {
                id: 'p-strobe',
                name: 'Quali-Pro Strobe Pro SC',
                inStock: true,
                labelVerified: true,
                burnOrSiteWarning: null,
                useSiteRates: [
                  { site: 'turf_handheld_spot', siteLabel: 'Lawn handheld spot (5 gal/1k)', serviceLines: ['lawn'], basis: 'per_1000', rateMin: 0.75, rateMax: 3, defaultRate: 3, unit: 'fl oz', carrierGalPer1000: 5 },
                ],
              },
              {
                id: 'p-zylam',
                name: 'Zylam Insecticide',
                inStock: true,
                labelVerified: true,
                useSiteRates: [{ site: 'shrub', siteLabel: 'Shrub / Sago Drench', serviceLines: ['tree_shrub'], basis: 'per_shrub_ft', rateMin: 0.18, rateMax: 0.4, defaultRate: 0.25, unit: 'fl oz' }],
              },
            ],
          }),
        };
      }
      return { ok: false, json: async () => ({}) };
    });
  });

  afterEach(() => {
    cleanup();
    fetchSpy.mockRestore();
  });

  it('uses real 30-lb bag weight and prints leftover lb on Spreader tab', async () => {
    render(<TechMixCalcDrawer open onClose={() => {}} />);
    fireEvent.click(screen.getByRole('tab', { name: 'Spreader & T&S' }));
    await waitFor(() => expect(screen.getByRole('option', { name: 'Heritage G' })).toBeTruthy());

    fireEvent.change(screen.getByLabelText('Granular product'), { target: { value: 'Heritage G' } });
    fireEvent.change(screen.getByLabelText('Total sq ft'), { target: { value: '25000' } });

    expect(screen.getByText(/50 lb total → 2 whole 30-lb bag\(s\) \(10 lb leftover\)/i)).toBeTruthy();
  });

  it('computes % v/v surfactant dose in Product Mix tab with sprayer presets', async () => {
    render(<TechMixCalcDrawer open onClose={() => {}} serviceLine="lawn" />);
    fireEvent.click(screen.getByRole('tab', { name: 'Product Mix' }));
    await waitFor(() => expect(screen.getByLabelText('Inventory product')).toBeTruthy());
    await waitFor(() => expect(screen.getByRole('option', { name: /Surf-AC 910/i })).toBeTruthy());

    fireEvent.change(screen.getByLabelText('Inventory product'), { target: { value: 'p-surfac' } });
    expect(screen.getByText(/Add 1\.28 fl oz/i)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '100-gal Rig' }));
    expect(screen.getByText(/Add 32 fl oz/i)).toBeTruthy();

    // Selecting a shrub-height (per_shrub_ft) site must ignore inactive DBH input and compute dose
    fireEvent.change(screen.getByLabelText('Inventory product'), { target: { value: 'p-zylam' } });
    expect(screen.getByText(/Add 1 fl oz/i)).toBeTruthy();

    // Searching for another product after selecting must resolve against filtered options, not stale selection
    fireEvent.change(screen.getByLabelText(/Search chemical/i), { target: { value: 'does-not-exist-xyz' } });
    expect(screen.queryByText(/Add 32 fl oz/i)).toBeNull();
    expect(screen.getByText(/No matching products/i)).toBeTruthy();
  });

  it('derives active visit serviceLine from serviceId and plan.stopServiceLines', async () => {
    render(<TechMixCalcDrawer open onClose={() => {}} serviceId="row:svc-mosq" />);
    await waitFor(() => expect(fetchSpy).toHaveBeenCalledWith(expect.stringContaining('/tech/mix-plan'), expect.anything()));
    fireEvent.click(screen.getByRole('tab', { name: 'Product Mix' }));
    await waitFor(() => expect(fetchSpy).toHaveBeenCalledWith(expect.stringContaining('/tech/knowledge/reference?section=products&serviceLine=mosquito'), expect.anything()));
  });
});
