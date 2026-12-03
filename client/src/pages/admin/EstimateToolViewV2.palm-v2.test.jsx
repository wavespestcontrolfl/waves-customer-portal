// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { MemoryRouter } from 'react-router-dom';
import { cleanup, configure, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import EstimateToolViewV2, { palmTreatmentOptions } from './EstimateToolViewV2';

configure({ asyncUtilTimeout: 15000 });
vi.setConfig({ testTimeout: 30000 });

vi.mock('../../components/admin/EstimateSendDialog', () => ({ useEstimateSend: () => vi.fn() }));

const ADDRESS = '400 Palm Way, Sarasota, FL 34236';
const HOUSE = { homeSqFt: 2200, lotSqFt: 9000, stories: 1, propertyType: 'Single Family' };

function jsonResponse(body) {
  return {
    ok: true, status: 200, json: async () => body,
    clone() { return this; }, text: async () => JSON.stringify(body),
  };
}

let fetchMock;
let editSource;
let startupRow;
let gateRead;

beforeEach(() => {
  localStorage.setItem('waves_admin_token', 'qa-token');
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  vi.spyOn(window, 'alert').mockImplementation(() => {});
  startupRow = {};
  gateRead = null;
  editSource = null;
  fetchMock = vi.fn((url) => {
    const path = String(url);
    if (path.includes('/pricing-config/lawn_pricing_v2')) {
      return gateRead ? gateRead.then(() => jsonResponse(startupRow)) : Promise.resolve(jsonResponse(startupRow));
    }
    if (path.endsWith('/calculate-estimate')) {
      return Promise.resolve(jsonResponse({
        palmPricingV2: true,
        recurring: { tier: 'Bronze', serviceCount: 1, monthlyTotal: 100, annualAfterDiscount: 1200, services: [] },
        oneTime: { total: 100, items: [{ service: 'palm_lethal_bronzing_lab_test', price: 100, labTestMode: 'pool', palmCount: 5 }] },
        results: { injection: { treatmentType: 'lethalBronzing', palmCount: 5, palmPricingV2: true, labTestMode: 'pool', labTestFee: 100 } },
        totals: { year2mo: 100, year1: 1300 },
      }));
    }
    if (path.endsWith('/edit-source')) return Promise.resolve(jsonResponse(structuredClone(editSource)));
    if (path.includes('/discounts')) return Promise.resolve(jsonResponse([]));
    return Promise.resolve(jsonResponse({}));
  });
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

const treatmentValues = async () => {
  const select = await screen.findByLabelText('Treatment Type');
  return [...select.options].map((o) => o.value);
};

describe('palmTreatmentOptions helper', () => {
  it('hides nutrition only when palmPricingV2 is active and not editing legacy nutrition', () => {
    expect(palmTreatmentOptions(false, false).map((o) => o.value)).toContain('nutrition');
    expect(palmTreatmentOptions(true, false).map((o) => o.value)).not.toContain('nutrition');
    expect(palmTreatmentOptions(true, true).map((o) => o.value)).toContain('nutrition');
  });
});

describe('GATE_PALM_PRICING_V2 treatment selector in EstimateToolViewV2', () => {
  const openFreshWithPalm = () => {
    render(<MemoryRouter><EstimateToolViewV2 /></MemoryRouter>);
    fireEvent.click(screen.getByLabelText('Palm Injection Service'));
  };

  it('offers Palm Nutrition Injection on fresh quotes while GATE_PALM_PRICING_V2 is off', async () => {
    openFreshWithPalm();
    expect(await treatmentValues()).toContain('nutrition');
  });

  it('hides Palm Nutrition Injection on fresh quotes when startup config says palmPricingV2', async () => {
    startupRow = { palmPricingV2: true };
    openFreshWithPalm();
    await waitFor(async () => expect(await treatmentValues()).not.toContain('nutrition'));
  });

  it('coerces a fresh nutrition pick to insecticide once startup config reports palmPricingV2', async () => {
    let release;
    gateRead = new Promise((resolve) => { release = resolve; });
    startupRow = { palmPricingV2: true };
    openFreshWithPalm();
    fireEvent.change(await screen.findByLabelText('Treatment Type'), { target: { value: 'nutrition' } });
    expect(screen.getByLabelText('Treatment Type')).toHaveValue('nutrition');
    release();
    await waitFor(() => expect(screen.getByLabelText('Treatment Type')).toHaveValue('insecticide'));
    expect(await treatmentValues()).not.toContain('nutrition');
  });

  it('keeps Palm Nutrition Injection listed and selected when reopening a pre-V2 legacy nutrition estimate, and drops it on Next estimate', async () => {
    startupRow = { palmPricingV2: true };
    editSource = {
      id: 'qa-legacy-palm-nutrition',
      status: 'draft',
      editable: true,
      editVersion: 'qa-v1',
      customerName: 'QA Homeowner',
      address: ADDRESS,
      palmPricingV2: true,
      inputs: {
        svcInjection: true,
        palmTreatmentType: 'nutrition',
        palmTreatmentCount: '3',
        homeSqFt: '2200',
        lotSqFt: '9000',
        stories: '1',
      },
      engineProfile: HOUSE,
      result: {
        recurring: { tier: 'Bronze', grandTotal: 10, annualAfterDiscount: 105, services: [] },
        oneTime: { total: 0, items: [] },
        results: { injection: { treatmentType: 'nutrition', treatmentLabel: 'Palm Nutrition Injection', palmCount: 3, palmPricingV2: false } },
        pricingMetadata: { palmPricingV2: false },
        totals: { year2mo: 10, year1: 105 },
      },
    };
    render(<MemoryRouter><EstimateToolViewV2 editEstimateId="qa-legacy-palm-nutrition" /></MemoryRouter>);
    await waitFor(async () => expect(await treatmentValues()).toContain('nutrition'));
    expect(screen.getByLabelText('Treatment Type')).toHaveValue('nutrition');

    fireEvent.click(screen.getByRole('button', { name: /Next estimate \(keep services\)/ }));
    await waitFor(() => expect(screen.getByLabelText('Treatment Type')).toHaveValue('insecticide'));
    expect(await treatmentValues()).not.toContain('nutrition');
  });

  it('collects and forwards UF Lethal Bronzing labTestMode when V2 is active, restores it on edit, and keeps blank Palms to treat separate from property palmCount', async () => {
    startupRow = { palmPricingV2: true };
    render(<MemoryRouter><EstimateToolViewV2 /></MemoryRouter>);
    fireEvent.change(screen.getByLabelText('Home Sq Ft'), { target: { value: '2200' } });
    fireEvent.change(screen.getByLabelText('Lot Sq Ft'), { target: { value: '9000' } });
    fireEvent.click(screen.getByLabelText('Palm Injection Service'));
    fireEvent.change(screen.getByLabelText('Palms on property'), { target: { value: '5' } });
    // Leaving Palms to treat blank must not silently auto-fill from property Palm Count.
    expect(screen.getByLabelText('Palms to treat')).toHaveValue(null);

    await waitFor(async () => expect(await treatmentValues()).not.toContain('nutrition'));
    fireEvent.change(screen.getByLabelText('Treatment Type'), { target: { value: 'lethalBronzing' } });
    const labSelect = await screen.findByLabelText('UF Lethal Bronzing Lab Test');
    expect(labSelect).toHaveValue('none');
    fireEvent.change(labSelect, { target: { value: 'pool' } });
    expect(labSelect).toHaveValue('pool');

    fireEvent.click(screen.getByRole('button', { name: /^(Generate Estimate|Regenerate)$/ }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith('/calculate-estimate'))).toBe(true));
    const calcCall = fetchMock.mock.calls.find(([url]) => String(url).endsWith('/calculate-estimate'));
    const body = JSON.parse(calcCall[1].body);
    expect(body.profile.palmCount).toBe(5);
    expect(body.options.palmInjection.labTestMode).toBe('pool');
    expect(body.options.palmInjection.palmCount).toBeUndefined();
    expect(body.options.palmInjection.measurements).toBeUndefined();

    // Reopening an estimate with a saved labTestMode restores it in the selector.
    cleanup();
    editSource = {
      id: 'qa-lb-lab-restore',
      status: 'draft',
      editable: true,
      editVersion: 'qa-v2',
      customerName: 'QA Homeowner',
      address: ADDRESS,
      palmPricingV2: true,
      inputs: {
        svcInjection: true,
        palmTreatmentType: 'lethalBronzing',
        palmTreatmentCount: '3',
        homeSqFt: '2200',
        lotSqFt: '9000',
        stories: '1',
      },
      engineRequest: {
        profile: HOUSE,
        selectedServices: ['PALM_INJECTION'],
        options: { palmInjection: { treatmentType: 'lethalBronzing', palmCount: 3, labTestMode: 'individual' } },
      },
      engineProfile: HOUSE,
      result: {
        recurring: { tier: 'Bronze', grandTotal: 100, annualAfterDiscount: 1200, services: [] },
        oneTime: { total: 180, items: [{ service: 'palm_lethal_bronzing_lab_test', price: 180, labTestMode: 'individual', palmCount: 3 }] },
        results: { injection: { treatmentType: 'lethalBronzing', palmCount: 3, palmPricingV2: true, labTestMode: 'individual', labTestFee: 180 } },
        pricingMetadata: { palmPricingV2: true },
        totals: { year2mo: 100, year1: 1380 },
      },
    };
    render(<MemoryRouter><EstimateToolViewV2 editEstimateId="qa-lb-lab-restore" /></MemoryRouter>);
    await waitFor(() => expect(screen.getByLabelText('UF Lethal Bronzing Lab Test')).toHaveValue('individual'));

    // Reopening a saved pre-V2 Lethal Bronzing quote hides the V2 lab test selector so staff cannot select a fee replay would drop.
    cleanup();
    editSource = {
      id: 'qa-legacy-v1-lb',
      status: 'draft',
      editable: true,
      editVersion: 'qa-v3',
      customerName: 'QA Legacy',
      address: ADDRESS,
      palmPricingV2: true,
      inputs: {
        svcInjection: true,
        palmTreatmentType: 'lethalBronzing',
        palmTreatmentCount: '2',
        homeSqFt: '2200',
        lotSqFt: '9000',
        stories: '1',
      },
      engineProfile: HOUSE,
      result: {
        recurring: { tier: 'Bronze', grandTotal: 50, annualAfterDiscount: 600, services: [] },
        oneTime: { total: 0, items: [] },
        results: { injection: { treatmentType: 'lethalBronzing', palmCount: 2, palmPricingV2: false } },
        pricingMetadata: { palmPricingV2: false },
        totals: { year2mo: 50, year1: 600 },
      },
    };
    render(<MemoryRouter><EstimateToolViewV2 editEstimateId="qa-legacy-v1-lb" /></MemoryRouter>);
    await waitFor(() => expect(screen.getByLabelText('Palm status')).toBeInTheDocument());
    expect(screen.queryByLabelText('UF Lethal Bronzing Lab Test')).not.toBeInTheDocument();

    // Reopening a saved V2 Lethal Bronzing quote (even with labTestMode 'none') after GATE_PALM_PRICING_V2 is unset
    // still honors the saved V2 stamp: hides nutrition and keeps the UF lab selector visible.
    cleanup();
    startupRow = {};
    editSource = {
      id: 'qa-saved-v2-lb-gate-off',
      status: 'draft',
      editable: true,
      editVersion: 'qa-v4',
      customerName: 'QA V2 Rollback',
      address: ADDRESS,
      inputs: {
        svcInjection: true,
        palmTreatmentType: 'lethalBronzing',
        palmTreatmentCount: '2',
        palmLabTestMode: 'none',
        homeSqFt: '2200',
        lotSqFt: '9000',
        stories: '1',
      },
      engineProfile: HOUSE,
      result: {
        recurring: { tier: 'Bronze', grandTotal: 83.33, annualAfterDiscount: 1000, services: [] },
        oneTime: { total: 0, items: [] },
        results: { injection: { treatmentType: 'lethalBronzing', palmCount: 2, palmPricingV2: true } },
        pricingMetadata: { palmPricingV2: true },
        totals: { year2mo: 83.33, year1: 1000 },
      },
    };
    render(<MemoryRouter><EstimateToolViewV2 editEstimateId="qa-saved-v2-lb-gate-off" /></MemoryRouter>);
    await waitFor(() => expect(screen.getByLabelText('UF Lethal Bronzing Lab Test')).toHaveValue('none'));
    expect(await treatmentValues()).not.toContain('nutrition');
  });
});
