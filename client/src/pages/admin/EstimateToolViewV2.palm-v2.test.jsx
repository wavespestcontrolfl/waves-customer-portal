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
});
