// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import TechMixCalcDrawer from './TechMixCalcDrawer';
import TechProductMixTab from './TechProductMixTab';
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
    expect(screen.queryByText(/^Add /)).toBeNull(); // a shrub rate on a lawn visit waits for a pick
    fireEvent.change(screen.getByLabelText('Use site'), { target: { value: 'shrub' } });
    expect(screen.getByText(/Add 1 fl oz/i)).toBeTruthy();

    // Searching for another product after selecting must resolve against filtered options, not stale selection
    const search = screen.getByRole('searchbox', { name: 'Search chemical' });
    expect(search.placeholder).toBe('');
    fireEvent.change(search, { target: { value: 'does-not-exist-xyz' } });
    expect(screen.queryByText(/Add 32 fl oz/i)).toBeNull();
    expect(screen.getByText(/No matching products/i)).toBeTruthy();
  });

  it('derives active visit serviceLine from serviceId and plan.stopServiceLines', async () => {
    render(<TechMixCalcDrawer open onClose={() => {}} serviceId="row:svc-mosq" />);
    await waitFor(() => expect(fetchSpy).toHaveBeenCalledWith(expect.stringContaining('/tech/mix-plan'), expect.anything()));
    fireEvent.click(screen.getByRole('tab', { name: 'Product Mix' }));
    await waitFor(() => expect(fetchSpy).toHaveBeenCalledWith(expect.stringContaining('/tech/knowledge/reference?section=products&serviceLine=mosquito'), expect.anything()));
  });

  it('keeps 1-line mixing, rinsate, Atrazine, handheld, and drench safety cues visible while collapsing full essays behind 1-tap toggles', async () => {
    fetchSpy.mockImplementation(async (url) => {
      if (String(url).includes('/tech/mix-plan')) {
        return {
          ok: true,
          json: async () => ({
            date: '2026-12-19',
            stopCount: 4,
            totalLawnSqft: 20000,
            estimatedRigLoads: { tank_110_1: { gallons: 40 }, tank_110_2: { treeShrubStops: 1 }, flowzone_4_gal: { gallons: 2, fills: 1 }, bg_1_gal: { gallons: 0.5 } },
            walesOrder: [
              { step: 1, code: 'PREFILL', label: 'Pre-fill tank 25–50% with clean water and start agitation.' },
              { step: 2, code: 'W', label: 'Water conditioner / defoamer first.' },
              { step: 3, code: 'A', label: 'Dry powders & granules.' },
              { step: 4, code: 'L', label: 'Liquid flowables.' },
              { step: 5, code: 'S', label: 'Solutions (SL) and soluble fertilizers / micros.' },
              { step: 6, code: 'E', label: 'Emulsifiable concentrates & spray oils.' },
              { step: 7, code: 'ADJ', label: 'Surfactants last.' },
            ],
            rinsateRules: [
              'Spray remaining compatible mix on labeled border areas first.',
              'Never dump mix or rinsate on driveways, curbs, swales, or storm drains.',
            ],
            routeWarnings: [],
            calculators: {
              spreaderCatalog: {
                spreader: 'LESCO rotary',
                firstUseRule: 'First-use weigh test: weigh product in and out over 4,000+ sq ft; adjust by (target - measured) / 0.6 notches. Never re-treat a lean Atrazine lawn.',
                handheldRule: 'LESCO 5 lb handheld (model 1235445) uses a 1-5 dial. Weigh dose and spread in two crossing passes.',
                rows: [{ productMatch: 'LESCO 10-0-22', lbPer1000: 4.5, setting: 12, settingLabel: '#12', basis: 'tested', basisLabel: 'Field tested', bagWeightLb: 50 }],
                weighTestOnly: [],
                noNumber: [],
              },
            },
          }),
        };
      }
      return { ok: false, json: async () => ({}) };
    });

    render(<TechMixCalcDrawer open onClose={() => {}} />);

    // Morning Mix: truthful Solubles-Before-Oils heading + 1-line visible cues; full lists collapsed by default
    expect(await screen.findByRole('heading', { name: 'Tank Mixing Order (Solubles Before Oils)' })).toBeTruthy();
    expect(screen.getByText(/Pre-fill → W → A → L → S \(Solubles\) → E \(EC\/Oils\) → Surfactant/)).toBeTruthy();
    expect(screen.queryByText(/Water conditioner \/ defoamer first/i)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Show steps' }));
    expect(screen.getByText(/Water conditioner \/ defoamer first/i)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Hide steps' }));
    expect(screen.queryByText(/Water conditioner \/ defoamer first/i)).toBeNull();

    expect(screen.getByText(/Reuse rinsate in next compatible batch/i)).toBeTruthy();
    expect(screen.queryByText(/Spray remaining compatible mix on labeled border/i)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Show rules' }));
    expect(screen.getByText(/Spray remaining compatible mix on labeled border/i)).toBeTruthy();

    // Spreader & T&S: 1-line Atrazine, LESCO handheld, and soil-drench cues visible; full text behind 1-tap toggles
    fireEvent.click(screen.getByRole('tab', { name: 'Spreader & T&S' }));
    expect(screen.getByText(/Never re-treat a lean Atrazine lawn/i)).toBeTruthy();
    expect(screen.getByText(/LESCO 5 lb handheld \(1–5 dial\) never maps to 0–24 push scale/i)).toBeTruthy();
    expect(screen.queryByText(/adjust by \(target - measured\)/i)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Calibration steps' }));
    expect(screen.getByText(/adjust by \(target - measured\)/i)).toBeTruthy();
    expect(screen.getByText(/model 1235445/i)).toBeTruthy();

    expect(screen.getByText(/verify DBH vs height label rules/i)).toBeTruthy();
    expect(screen.queryByText(/Merit 2F 0\.1–0\.2 fl oz/i)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Soil drench rates' }));
    expect(screen.getByText(/Merit 2F 0\.1–0\.2 fl oz/i)).toBeTruthy();
  });

  it("opens no rate from another service, and shows one only when it is picked", async () => {
    render(<TechProductMixTab serviceLine="pest" />);
    fireEvent.change(await screen.findByLabelText('Search chemical'), { target: { value: 'Strobe' } });
    const picker = await screen.findByLabelText('Use site');
    expect(picker.value).toBe('');
    expect(screen.getByText(/No rate on file for this kind of visit/)).toBeTruthy();
    expect(screen.queryByText(/^Add /)).toBeNull();
    fireEvent.change(picker, { target: { value: 'turf_handheld_spot' } });
    expect(await screen.findByText(/^Add /)).toBeTruthy();
    expect(screen.getByText(/outside this visit's pest service line/)).toBeTruthy();
  });
});
