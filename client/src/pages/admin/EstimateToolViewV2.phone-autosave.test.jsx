// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { MemoryRouter } from 'react-router-dom';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import EstimateToolViewV2 from './EstimateToolViewV2';
import { QUOTE_DRAFT_KEY_PREFIX, saveQuoteDraft } from '../../lib/quoteDraftAutosave';

vi.mock('../../components/admin/EstimateSendDialog', () => ({
  useEstimateSend: () => vi.fn(),
}));

const json = (data, status = 200) => Promise.resolve({
  ok: status < 400,
  status,
  json: async () => data,
  clone() { return this; },
  text: async () => JSON.stringify(data),
});

let fetcher;

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem('waves_admin_token', 'test-token');
  localStorage.setItem('waves_admin_user', JSON.stringify({ id: 'adam-1', role: 'admin' }));
  fetcher = vi.fn((url, opts = {}) => {
    if (String(url) === '/api/admin/estimator/property-lookup') {
      return json({
        enriched: {
          homeSqFt: 2100,
          lotSqFt: 9000,
          stories: 1,
          storiesSource: 'county',
          propertyType: 'Single Family',
          fieldEvidence: {
            squareFootage: { value: 2100, sourceLabel: 'county record' },
            lotSize: { value: 9000, sourceLabel: 'county record' },
            stories: { value: 1, sourceLabel: 'county record' },
            propertyType: { value: 'Single Family', sourceLabel: 'county record' },
          },
          propertyDataQuality: { score: 100, missingCriticalFields: [] },
        },
        errors: [],
      });
    }
    if (String(url).endsWith('/calculate-estimate')) {
      return json({
        recurring: {
          tier: 'Bronze',
          grandTotal: 55,
          annualAfterDiscount: 660,
          services: [{ service: 'pest_control', name: 'Pest Control', mo: 55, annual: 660 }],
        },
        oneTime: { total: 0, items: [] },
        results: {},
        totals: { year2mo: 55, year1: 660 },
      });
    }
    if (String(url) === '/api/admin/estimates' && opts.method === 'POST') {
      return json({ id: 'est-saved-1', status: 'draft', editVersion: 'v1', token: 'tok-1' });
    }
    if (String(url).includes('/discounts')) return json([]);
    return json({});
  });
  vi.stubGlobal('fetch', fetcher);
});

afterEach(() => {
  cleanup();
  delete window.google;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe('EstimateToolViewV2 phone autosave, quick plans, and auto-GIS', () => {
  it('toggles top plans via quick-tap buttons, autosaves to localStorage, and restores/discards cleanly', async () => {
    const { unmount } = render(
      <MemoryRouter>
        <EstimateToolViewV2 />
      </MemoryRouter>,
    );

    const addressInput = screen.getByLabelText('Service address');
    fireEvent.change(addressInput, { target: { value: '123 Palm Ave, Bradenton, FL 34203' } });
    fireEvent.click(screen.getByRole('button', { name: 'General Pest' }));

    expect(screen.getByRole('checkbox', { name: 'Pest Control', exact: true })).toBeChecked();
    expect(screen.getByRole('button', { name: 'General Pest' })).toHaveAttribute('aria-pressed', 'true');

    await waitFor(() => {
      const stored = localStorage.getItem(`${QUOTE_DRAFT_KEY_PREFIX}adam-1`);
      expect(stored).toContain('123 Palm Ave, Bradenton, FL 34203');
      expect(stored).toContain('"svcPest":true');
    });

    unmount();

    render(
      <MemoryRouter>
        <EstimateToolViewV2 />
      </MemoryRouter>,
    );

    expect(await screen.findByText('Restored unsent quote draft from this device.')).toBeInTheDocument();
    expect(screen.getByLabelText('Service address')).toHaveValue('123 Palm Ave, Bradenton, FL 34203');
    expect(screen.getByRole('checkbox', { name: 'Pest Control', exact: true })).toBeChecked();

    fireEvent.click(screen.getByRole('button', { name: 'Discard draft' }));
    expect(screen.getByLabelText('Service address')).toHaveValue('');
    expect(screen.getByRole('checkbox', { name: 'Pest Control', exact: true })).not.toBeChecked();
    expect(localStorage.getItem(`${QUOTE_DRAFT_KEY_PREFIX}adam-1`)).toBeNull();
  });

  it('clears the saved draft when a new estimate saves to the server', async () => {
    saveQuoteDraft('adam-1', {
      customerName: 'Pat Sample',
      address: '456 Oak Dr, Sarasota, FL 34232',
      homeSqFt: '2000',
      svcPest: true,
    });

    render(
      <MemoryRouter>
        <EstimateToolViewV2 />
      </MemoryRouter>,
    );

    expect(await screen.findByText('Restored unsent quote draft from this device.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Generate Estimate', exact: true }));
    const saveBtn = await screen.findByRole('button', { name: 'Save draft', exact: true });
    fireEvent.click(saveBtn);

    await screen.findByText(/Draft saved/);
    expect(localStorage.getItem(`${QUOTE_DRAFT_KEY_PREFIX}adam-1`)).toBeNull();
    expect(screen.queryByText('Restored unsent quote draft from this device.')).not.toBeInTheDocument();
  });

  it('auto-runs GIS property lookup when an address is picked from Google Places autocomplete', async () => {
    let placeChangedHandler = null;
    window.google = {
      maps: {
        places: {
          Autocomplete: function MockAutocomplete() {
            this.addListener = (evt, cb) => {
              if (evt === 'place_changed') placeChangedHandler = cb;
            };
            this.getPlace = () => ({
              formatted_address: '789 Gulf Blvd, Sarasota, FL 34242',
              geometry: { location: { lat: () => 27.27, lng: () => -82.55 } },
            });
          },
        },
      },
    };
    vi.stubEnv('VITE_GOOGLE_MAPS_API_KEY', 'test-maps-key');

    render(
      <MemoryRouter>
        <EstimateToolViewV2 />
      </MemoryRouter>,
    );

    await waitFor(() => expect(typeof placeChangedHandler).toBe('function'));
    await act(async () => {
      placeChangedHandler();
    });

    await waitFor(() => {
      expect(fetcher).toHaveBeenCalledWith(
        '/api/admin/estimator/property-lookup',
        expect.objectContaining({ method: 'POST' }),
      );
    });
    await waitFor(() => {
      expect(screen.getByPlaceholderText('2000')).toHaveValue(2100);
    });
    vi.unstubAllEnvs();
  });
});
