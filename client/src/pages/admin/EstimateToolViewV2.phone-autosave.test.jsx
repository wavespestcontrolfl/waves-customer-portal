// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { MemoryRouter } from 'react-router-dom';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import EstimateToolViewV2 from './EstimateToolViewV2';
import { QUOTE_DRAFT_KEY_PREFIX, saveQuoteDraft } from '../../lib/quoteDraftAutosave';
import { clearStaffDeviceData } from '../../lib/adminAuth';
import { saveOfflineQuoteNote } from '../../lib/adminOfflineCore';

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
let lookupHandler;

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem('waves_admin_token', 'test-token');
  localStorage.setItem('waves_admin_user', JSON.stringify({ id: 'adam-1', role: 'admin' }));
  lookupHandler = () => json({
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
  fetcher = vi.fn((url, opts = {}) => {
    if (String(url) === '/api/admin/estimator/property-lookup') {
      return lookupHandler(JSON.parse(opts.body || '{}'));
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
    if (String(url).endsWith('/edit-source')) {
      return json({
        id: 'existing-est-1',
        status: 'draft',
        editable: true,
        editVersion: 'v1',
        customerName: 'Existing Contact',
        address: '10 Existing Way, Bradenton, FL 34203',
        inputs: { svcPest: true, homeSqFt: '1800', lotSqFt: '6000' },
        engineRequest: { profile: { homeSqFt: 1800, lotSqFt: 6000 }, selectedServices: ['PEST'], options: { pestTier: 'quarterly' } },
        result: {
          recurring: { tier: 'Bronze', grandTotal: 50, annualAfterDiscount: 600, services: [{ service: 'pest_control', name: 'Pest Control', mo: 50, annual: 600 }] },
          oneTime: { total: 0, items: [] },
          results: {},
          totals: { year2mo: 50, year1: 600 },
        },
        token: 'tok-existing',
      });
    }
    if (String(url) === '/api/admin/estimates/existing-est-1' && opts.method === 'PUT') {
      return json({ id: 'existing-est-1', status: 'draft', editVersion: 'v2', token: 'tok-existing' });
    }
    if (String(url) === '/api/admin/estimates' && opts.method === 'POST') {
      return json({ id: 'est-saved-1', status: 'draft', editVersion: 'v1', token: 'tok-1' });
    }
    if (String(url).includes('/api/admin/customers?search=')) {
      return json({
        customers: [
          {
            id: 'cust-new-2',
            firstName: 'Jordan',
            lastName: 'Customer',
            phone: '941-555-0202',
            email: '',
            address: '555 Bay St, Bradenton, FL 34203',
          },
        ],
      });
    }
    if (String(url).includes('/api/admin/leads?search=')) return json({ leads: [] });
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
  it('flushes pending edits on unmount, restores with fresh property lookup, and honors cancel on discard', async () => {
    const { unmount } = render(
      <MemoryRouter>
        <EstimateToolViewV2 />
      </MemoryRouter>,
    );

    fireEvent.change(screen.getByLabelText('Service address'), { target: { value: '123 Palm Ave, Bradenton, FL 34203' } });
    fireEvent.click(screen.getByRole('button', { name: 'General Pest' }));

    expect(screen.getByRole('checkbox', { name: 'Pest Control', exact: true })).toBeChecked();
    expect(screen.getByRole('button', { name: 'General Pest' })).toHaveAttribute('aria-pressed', 'true');

    // Unmount inside the 200ms debounce window to verify unmount flush.
    unmount();
    const storedAfterUnmount = localStorage.getItem(`${QUOTE_DRAFT_KEY_PREFIX}adam-1`);
    expect(storedAfterUnmount).toContain('123 Palm Ave, Bradenton, FL 34203');
    expect(storedAfterUnmount).toContain('"svcPest":true');

    render(
      <MemoryRouter>
        <EstimateToolViewV2 />
      </MemoryRouter>,
    );

    expect(await screen.findByText('Restored unsent quote draft from this device.')).toBeInTheDocument();
    expect(screen.getByLabelText('Service address')).toHaveValue('123 Palm Ave, Bradenton, FL 34203');
    expect(screen.getByRole('checkbox', { name: 'Pest Control', exact: true })).toBeChecked();

    await waitFor(() => {
      expect(screen.getByPlaceholderText('2000')).toHaveValue(2100);
    });

    fireEvent.click(screen.getByRole('button', { name: 'Discard draft' }));
    await act(async () => { fireEvent.click(within(screen.getByRole('dialog', { name: 'Confirmation' })).getByRole('button', { name: 'Cancel' })); });
    expect(screen.getByLabelText('Service address')).toHaveValue('123 Palm Ave, Bradenton, FL 34203');
    expect(localStorage.getItem(`${QUOTE_DRAFT_KEY_PREFIX}adam-1`)).not.toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Discard draft' }));
    await act(async () => { fireEvent.click(within(screen.getByRole('dialog', { name: 'Confirmation' })).getByRole('button', { name: 'Discard changes' })); });
    expect(screen.getByLabelText('Service address')).toHaveValue('');
    expect(screen.getByRole('checkbox', { name: 'Pest Control', exact: true })).not.toBeChecked();
    expect(localStorage.getItem(`${QUOTE_DRAFT_KEY_PREFIX}adam-1`)).toBeNull();
  });

  it('never recreates a cleared draft on unmount after logout inside the debounce window', () => {
    const { unmount } = render(
      <MemoryRouter>
        <EstimateToolViewV2 />
      </MemoryRouter>,
    );
    fireEvent.change(screen.getByLabelText('Service address'), { target: { value: '999 Logout Ln' } });
    // Simulate AdminLayoutV2.handleLogout(): clear staff data + remove token before unmount.
    clearStaffDeviceData();
    localStorage.removeItem('waves_admin_token');
    localStorage.removeItem('waves_admin_user');
    unmount();
    expect(localStorage.getItem(`${QUOTE_DRAFT_KEY_PREFIX}adam-1`)).toBeNull();
  });

  it('restores search-pick lead provenance so switching to another customer drops the old leadId and email', async () => {
    saveQuoteDraft(
      'adam-1',
      {
        leadId: 'lead-old-1',
        customerName: 'Old Lead',
        customerPhone: '941-555-0199',
        customerEmail: 'oldlead@example.invalid',
        address: '101 Old Lead Rd, Bradenton, FL 34203',
        svcPest: true,
      },
      Date.now(),
      {
        linkedLead: { id: 'lead-old-1', name: 'Old Lead' },
        pickedContact: { customerPhone: '941-555-0199', customerEmail: 'oldlead@example.invalid' },
      },
    );

    render(
      <MemoryRouter>
        <EstimateToolViewV2 />
      </MemoryRouter>,
    );

    expect(await screen.findByText('Restored unsent quote draft from this device.')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(/Search customers/), { target: { value: 'Jordan' } });
    const resultBtn = await screen.findByRole('button', { name: /Jordan Customer/ });
    fireEvent.click(resultBtn);

    await waitFor(() => expect(screen.getByLabelText('Service address')).toHaveValue('555 Bay St, Bradenton, FL 34203'));
    fireEvent.change(screen.getByPlaceholderText('2000'), { target: { value: '2100' } });
    fireEvent.change(screen.getByPlaceholderText('8000'), { target: { value: '9000' } });
    fireEvent.click(screen.getByRole('button', { name: 'Generate Estimate', exact: true }));
    const saveBtn = await screen.findByRole('button', { name: 'Save draft', exact: true });
    fireEvent.click(saveBtn);

    await screen.findByText(/Draft saved/);
    const postCall = fetcher.mock.calls.find(([url, opts]) => url === '/api/admin/estimates' && opts?.method === 'POST');
    const body = JSON.parse(postCall[1].body);
    expect(body.customerId).toBe('cust-new-2');
    expect(body.leadId || null).toBeNull();
    expect(body.customerEmail || '').toBe('');
  });

  it('preserves an unrelated local New Quote draft when saving an existing estimate', async () => {
    saveQuoteDraft('adam-1', {
      customerName: 'Unrelated Draft',
      address: '888 Saved Draft Ct',
      svcLawn: true,
    });

    render(
      <MemoryRouter>
        <EstimateToolViewV2 editEstimateId="existing-est-1" />
      </MemoryRouter>,
    );

    await screen.findByDisplayValue('Existing Contact');
    fireEvent.click(screen.getByRole('button', { name: 'Save draft', exact: true }));
    await waitFor(() => expect(fetcher).toHaveBeenCalledWith(
      '/api/admin/estimates/existing-est-1',
      expect.objectContaining({ method: 'PUT' }),
    ));
    expect(localStorage.getItem(`${QUOTE_DRAFT_KEY_PREFIX}adam-1`)).toContain('888 Saved Draft Ct');
  });

  it('keeps an older unsent quote when the next estimate starts, and brings it back when the edit is left', async () => {
    saveQuoteDraft('adam-1', { customerName: 'Older Unsent', svcLawn: true });
    const slot = () => localStorage.getItem(`${QUOTE_DRAFT_KEY_PREFIX}adam-1`);
    const open = async () => {
      const view = render(<MemoryRouter><EstimateToolViewV2 editEstimateId="existing-est-1" /></MemoryRouter>);
      await screen.findByDisplayValue('Existing Contact');
      return view;
    };

    const first = await open();
    fireEvent.click(screen.getByRole('button', { name: 'Next estimate (keep services)' }));
    expect(screen.getByLabelText('Customer name')).toHaveValue('');
    expect(screen.getByRole('checkbox', { name: 'Pest Control', exact: true })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Lawn Care', exact: true })).not.toBeChecked();
    first.unmount();
    expect(slot()).toContain('Older Unsent');

    const second = await open();
    fireEvent.click(screen.getByRole('button', { name: 'Exit edit mode' }));
    expect(await screen.findByText('Restored unsent quote draft from this device.')).toBeInTheDocument();
    expect(screen.getByLabelText('Customer name')).toHaveValue('Older Unsent');
    second.unmount();
    expect(slot()).toContain('Older Unsent');
  });

  it('asks before an offline note replaces unsaved work, then looks its address up once', async () => {
    saveOfflineQuoteNote('adam-1', {
      customerName: 'Sam Neighbor', address: '220 Oak Rd, Bradenton, FL 34203', serviceFlags: ['svcPest'], notes: 'Gate on left side',
    });
    const lookups = () => fetcher.mock.calls.filter(([url]) => String(url).endsWith('/property-lookup'));
    const view = render(<MemoryRouter><EstimateToolViewV2 /></MemoryRouter>);
    fireEvent.change(screen.getByLabelText('Customer name'), { target: { value: 'Typed First' } });

    fireEvent.click(screen.getByRole('button', { name: 'Load into quote' }));
    await act(async () => { fireEvent.click(within(screen.getByRole('dialog', { name: 'Confirmation' })).getByRole('button', { name: 'Cancel' })); });
    expect(screen.getByLabelText('Customer name')).toHaveValue('Typed First');
    expect(lookups()).toHaveLength(0);

    fireEvent.click(screen.getByRole('button', { name: 'Load into quote' }));
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Confirmation' })).getByRole('button', { name: 'Discard changes' }));
    await waitFor(() => expect(screen.getByPlaceholderText('2000')).toHaveValue(2100));
    expect(screen.getByLabelText('Customer name')).toHaveValue('Sam Neighbor');
    expect(screen.getByLabelText('Customer-visible notes')).toHaveValue('Gate on left side');
    expect(screen.getByRole('checkbox', { name: 'Pest Control', exact: true })).toBeChecked();
    expect(screen.getByText('Unsaved changes')).toBeInTheDocument();
    expect(lookups()).toHaveLength(1);
    view.unmount();
    expect(localStorage.getItem(`${QUOTE_DRAFT_KEY_PREFIX}adam-1`) || '').not.toContain('Typed First');
  });

  it('clears prior property occupancy scope before auto-running GIS lookup on a new Places pick', async () => {
    let placeChangedHandler = null;
    let pickedAddress = '789 Gulf Blvd, Sarasota, FL 34242';
    window.google = {
      maps: {
        places: {
          Autocomplete: function MockAutocomplete() {
            this.addListener = (evt, cb) => {
              if (evt === 'place_changed') placeChangedHandler = cb;
            };
            this.getPlace = () => ({
              formatted_address: pickedAddress,
              geometry: { location: { lat: () => 27.27, lng: () => -82.55 } },
            });
          },
        },
      },
    };
    vi.stubEnv('VITE_GOOGLE_MAPS_API_KEY', 'test-maps-key');

    lookupHandler = (body) => json({
      enriched: {
        homeSqFt: 2100,
        lotSqFt: 9000,
        stories: 1,
        storiesSource: 'county',
        propertyType: 'Single Family',
        occupancyAnswer: body.address.startsWith('789') ? 'building' : undefined,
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

    render(
      <MemoryRouter>
        <EstimateToolViewV2 />
      </MemoryRouter>,
    );

    await waitFor(() => expect(typeof placeChangedHandler).toBe('function'));
    await act(async () => { placeChangedHandler(); });
    await waitFor(() => expect(screen.getByPlaceholderText('2000')).toHaveValue(2100));

    // Pick a SECOND address via Places: auto-lookup must NOT send the first property's occupancyAnswer.
    pickedAddress = '400 New Suite Ave, Sarasota, FL 34236';
    await act(async () => { placeChangedHandler(); });
    await waitFor(() => {
      const lookupCalls = fetcher.mock.calls.filter(([url]) => url === '/api/admin/estimator/property-lookup');
      expect(lookupCalls).toHaveLength(2);
      const secondPayload = JSON.parse(lookupCalls[1][1].body);
      expect(secondPayload.address).toBe('400 New Suite Ave, Sarasota, FL 34236');
      expect(secondPayload).not.toHaveProperty('occupancy');
    });
    vi.unstubAllEnvs();
  });
});
