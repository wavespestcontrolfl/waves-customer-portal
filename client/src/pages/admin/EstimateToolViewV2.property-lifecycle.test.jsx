// @vitest-environment jsdom
import React, { useState } from 'react';
import '@testing-library/jest-dom/vitest';
import { MemoryRouter } from 'react-router-dom';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import EstimateToolViewV2 from './EstimateToolViewV2';

const { openMessages } = vi.hoisted(() => ({ openMessages: vi.fn() }));
vi.mock('../../components/admin/customer360/CustomerSmsPanel', async (importOriginal) => ({ ...await importOriginal(), useCustomerSms: () => openMessages }));

vi.mock('../../components/admin/EstimateSendDialog', () => ({ useEstimateSend: () => vi.fn() }));

const ADDRESS_A = '100 Example Court, Venice, FL 34285';
const ADDRESS_B = '200 Example Court, Venice, FL 34285';
const OWNER = {
  id: 'qa-property-owner', firstName: 'QA', lastName: 'Contact',
  address: ADDRESS_B, email: 'qa@example.invalid', phone: '+19415550100',
  tier: null, monthlyRate: 0,
};
const PROPERTY_B = {
  id: 'qa-property-b', address_line1: '200 Example Court',
  city: 'Venice', state: 'FL', zip: '34285',
};
const RESULT = {
  recurring: {
    tier: 'Bronze', grandTotal: 50, annualAfterDiscount: 600,
    services: [{ service: 'pest_control', name: 'Pest Control', mo: 50, annual: 600 }],
  },
  oneTime: { total: 99, items: [] }, results: {}, totals: { year2mo: 50, year1: 699 },
};
const ENRICHED = {
  homeSqFt: 4200, lotSqFt: 9000, stories: 1, estimatedBedAreaSf: 900,
  estimatedPalmCount: 12, palmCountTrusted: true,
};
const SOURCE = {
  id: 'qa-anchor-estimate', status: 'draft', editable: true, editVersion: 'qa-version',
  customerId: OWNER.id, customerName: 'QA Contact', customerPhone: OWNER.phone,
  customerEmail: OWNER.email, address: ADDRESS_A, propertyId: 'qa-property-a',
  inputs: { svcPest: true, homeSqFt: '2000', lotSqFt: '6000' },
  engineRequest: { profile: { homeSqFt: 2000 }, selectedServices: ['PEST'], options: {} },
  result: RESULT, token: 'qa-estimate-token',
};

function jsonResponse(body) {
  return {
    ok: true, status: 200, json: async () => body,
    clone() { return this; }, text: async () => JSON.stringify(body),
  };
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

let fetchMock;
let lookupReply;
beforeEach(() => {
  openMessages.mockClear();
  localStorage.setItem('waves_admin_token', 'qa-token');
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  vi.spyOn(window, 'alert').mockImplementation(() => {});
  lookupReply = () => Promise.resolve(jsonResponse({ enriched: structuredClone(ENRICHED), errors: [] }));
  fetchMock = vi.fn((url, options = {}) => {
    const path = String(url);
    if (path.endsWith('/estimator/property-lookup')) return lookupReply(options);
    if (path.endsWith('/calculate-estimate')) return Promise.resolve(jsonResponse(structuredClone(RESULT)));
    if (path.endsWith('/edit-source')) return Promise.resolve(jsonResponse(structuredClone(SOURCE)));
    if (path.includes('/customers?')) return Promise.resolve(jsonResponse({ customers: [OWNER] }));
    if (path.endsWith('/properties')) return Promise.resolve(jsonResponse({ properties: [PROPERTY_B] }));
    if (path.includes('/discounts')) return Promise.resolve(jsonResponse([]));
    if (path === '/api/admin/estimates' && options.method === 'POST') {
      const body = JSON.parse(options.body);
      return Promise.resolve(jsonResponse({
        id: body.clientDraftId, status: 'draft', editVersion: 'qa-saved-version', token: 'qa-new-token',
        monthlyTotal: 50, annualTotal: 600, onetimeTotal: 99,
      }));
    }
    return Promise.resolve(jsonResponse({}));
  });
  // Every request, including lookup/pricing, stays inside this mock.
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  localStorage.clear();
});

const change = (label, value) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const selectService = (name) => fireEvent.click(screen.getByRole('checkbox', { name, exact: true }));
const lookUp = () => fireEvent.click(screen.getByRole('button', { name: 'Property Lookup', exact: true }));
const callsTo = (suffix) => fetchMock.mock.calls.filter(([url]) => String(url).endsWith(suffix));
const lastBody = (suffix) => JSON.parse(callsTo(suffix).at(-1)[1].body);

function renderEditor(props = {}) {
  return render(<MemoryRouter><EstimateToolViewV2 initialAddress={ADDRESS_A} {...props} /></MemoryRouter>);
}

async function generateAndSave() {
  fireEvent.click(screen.getByRole('button', { name: 'Generate Estimate', exact: true }));
  const save = await screen.findByRole('button', { name: 'Save', exact: true });
  fireEvent.click(save);
  await waitFor(() => expect(callsTo('/api/admin/estimates')).toHaveLength(1));
  return lastBody('/api/admin/estimates');
}

describe('estimate property input ownership', () => {
  it('preserves edits made during a same-property lookup, including a deliberately cleared palm count', async () => {
    const pending = deferred();
    lookupReply = () => pending.promise;
    renderEditor();
    selectService('Pest Control');
    selectService('Tree & Shrub');
    lookUp();
    change('Home Sq Ft', '2222');
    change('Stories', '2');
    change('Bed Area (sq ft)', '375');
    change('Palms on property', '3');
    change('Palms on property', '');
    await act(async () => pending.resolve(jsonResponse({ enriched: structuredClone(ENRICHED), errors: [] })));

    expect(screen.getByLabelText('Home Sq Ft')).toHaveValue(2222);
    expect(screen.getByLabelText('Stories')).toHaveValue(2);
    expect(screen.getByLabelText('Bed Area (sq ft)')).toHaveValue(375);
    expect(screen.getByLabelText('Palms on property')).toHaveValue(null);
    expect(screen.getByLabelText('Lot Sq Ft')).toHaveValue(9000);
    const saved = await generateAndSave();
    const calculated = lastBody('/calculate-estimate');
    expect(calculated.profile).toMatchObject({ homeSqFt: 2222, lotSqFt: 9000, stories: 2, estimatedBedAreaSf: 375, bedAreaSource: 'manual' });
    expect(calculated.profile.palmCount).toBeUndefined();
    expect(calculated.profile.estimatedPalmCount).toBeUndefined();
    expect(calculated.profile.palmInventory?.palmCount).toBeUndefined();
    expect(saved.estimateData.engineRequest).toEqual(calculated);
    expect(saved.estimateData.inputs).toMatchObject({ palmCount: '', _palmCountAuto: false });
  });

  it.each(['typed address', 'customer selection', 'saved property', 'incoming prefill', 'autocomplete'])(
    'clears old manual inputs on %s replacement so the new lookup can populate the new property',
    async (replacement) => {
      let placeChanged;
      if (replacement === 'autocomplete') {
        vi.stubEnv('VITE_GOOGLE_MAPS_API_KEY', 'qa-maps-key');
        vi.stubGlobal('google', { maps: { places: { Autocomplete: function Autocomplete() {
          this.addListener = (_event, listener) => { placeChanged = listener; };
          this.getPlace = () => ({ formatted_address: ADDRESS_B });
        } } } });
      }
      const props = replacement === 'saved property' ? { initialCustomerId: OWNER.id } : {};
      const view = renderEditor(props);
      selectService('Pest Control');
      selectService('Tree & Shrub');
      change('Home Sq Ft', '2222');
      change('Stories', '2');
      change('Bed Area (sq ft)', '375');
      change('Palms on property', '3');
      if (replacement === 'customer selection') {
        fireEvent.change(screen.getByRole('searchbox', { name: /Search customers/ }), { target: { value: 'QA Contact' } });
        fireEvent.click(await screen.findByRole('button', { name: /QA Contact/ }));
      } else if (replacement === 'saved property') {
        await screen.findByRole('option', { name: /200 Example Court/ });
        change('Customer property', PROPERTY_B.id);
      } else if (replacement === 'incoming prefill') {
        view.rerender(<MemoryRouter><EstimateToolViewV2 initialAddress={ADDRESS_B} /></MemoryRouter>);
        // A new link is a new quote: the services are chosen again.
        selectService('Pest Control');
        selectService('Tree & Shrub');
      } else if (replacement === 'autocomplete') {
        expect(placeChanged).toBeTypeOf('function');
        act(() => placeChanged());
      } else {
        change('Service address', ADDRESS_B);
      }

      expect(screen.getByLabelText('Service address')).toHaveValue(ADDRESS_B);
      expect(screen.getByLabelText('Home Sq Ft')).toHaveValue(null);
      expect(screen.getByLabelText('Stories')).toHaveValue(1);
      expect(screen.getByLabelText('Bed Area (sq ft)')).toHaveValue(null);
      expect(screen.getByLabelText('Palms on property')).toHaveValue(null);
      lookUp();
      await waitFor(() => expect(screen.getByLabelText('Home Sq Ft')).toHaveValue(4200));
      expect(screen.getByLabelText('Bed Area (sq ft)')).toHaveValue(900);
      expect(screen.getByLabelText('Palms on property')).toHaveValue(12);
      const saved = await generateAndSave();
      expect(saved).toMatchObject({ address: ADDRESS_B, propertyId: replacement === 'saved property' ? PROPERTY_B.id : null });
      expect(saved.estimateData.engineRequest.profile).toMatchObject({ homeSqFt: 4200, stories: 1, estimatedBedAreaSf: 900, palmCount: 12 });
      expect(saved.estimateData.inputs._manualFields || []).not.toContain('homeSqFt');
      if (replacement === 'customer selection' || replacement === 'saved property') expect(saved.customerId).toBe(OWNER.id);
    },
  );

  it('ignores a delayed old-address response after the next property has already populated', async () => {
    const pending = deferred();
    lookupReply = vi.fn()
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce(jsonResponse({ enriched: structuredClone(ENRICHED), errors: [] }));
    renderEditor();
    selectService('Pest Control');
    lookUp();
    const oldSignal = callsTo('/estimator/property-lookup')[0][1].signal;
    change('Service address', ADDRESS_B);
    lookUp();
    await waitFor(() => expect(screen.getByLabelText('Home Sq Ft')).toHaveValue(4200));
    await act(async () => pending.resolve(jsonResponse({ enriched: { homeSqFt: 1111, lotSqFt: 3000 }, errors: [] })));
    expect(oldSignal.aborted).toBe(true);
    expect(screen.getByLabelText('Home Sq Ft')).toHaveValue(4200);
    const saved = await generateAndSave();
    expect(saved.address).toBe(ADDRESS_B);
    expect(saved.estimateData.engineRequest.profile.homeSqFt).toBe(4200);
  });
});

it('starts a sibling from a reopened draft, clears parent edit identity, and saves with the original group anchor', async () => {
  const started = vi.fn();
  function Workspace() {
    const [editId, setEditId] = useState(SOURCE.id);
    return <EstimateToolViewV2 editEstimateId={editId} onStartNew={() => { started(); setEditId(''); }} />;
  }
  render(<MemoryRouter><Workspace /></MemoryRouter>);
  await screen.findByDisplayValue('QA Contact');
  fireEvent.click(screen.getByRole('button', { name: 'Add another property for this customer', exact: true }));
  expect(started).toHaveBeenCalledTimes(1);
  expect(screen.getByLabelText('Customer name')).toHaveValue('QA Contact');
  expect(screen.getByLabelText('Service address')).toHaveValue('');
  expect(screen.getByLabelText('Home Sq Ft')).toHaveValue(null);
  change('Service address', ADDRESS_B);
  change('Home Sq Ft', '2400');
  selectService('Pest Control');
  const saved = await generateAndSave();
  expect(saved).toMatchObject({
    groupWithEstimateId: SOURCE.id, customerId: OWNER.id, leadId: null,
    address: ADDRESS_B, propertyId: null, customerName: 'QA Contact',
  });
  expect(saved.clientDraftId).toMatch(/^[a-f0-9-]{36}$/);
  expect(saved.clientDraftId).not.toBe(SOURCE.id);
  expect(fetchMock.mock.calls.filter(([, options]) => options?.method === 'PUT')).toHaveLength(0);
});

it('clears the previous property and customer identity when starting the next estimate', async () => {
  function Workspace() {
    const [editId, setEditId] = useState(SOURCE.id);
    return <EstimateToolViewV2 editEstimateId={editId} onStartNew={() => setEditId('')} />;
  }
  render(<MemoryRouter><Workspace /></MemoryRouter>);
  await screen.findByDisplayValue('QA Contact');
  fireEvent.click(screen.getByRole('button', { name: 'Next estimate (keep services)' }));
  expect(screen.getByLabelText('Customer name')).toHaveValue('');
  expect(screen.getByLabelText('Service address')).toHaveValue('');
  change('Customer name', 'QA Next lead');
  // Save before an address edit can independently clear the old property.
  change('Home Sq Ft', '2400');
  const saved = await generateAndSave();
  expect(saved).toMatchObject({ customerId: null, propertyId: null, leadId: null, customerName: 'QA Next lead', address: '' });
  expect(saved.clientDraftId).not.toBe(SOURCE.id);
});

it('starts the next customer with no prior-customer notes or discounts while retaining selected services', async () => {
  const original = fetchMock.getMockImplementation();
  fetchMock.mockImplementation((url, options) => String(url).endsWith('/edit-source')
    ? Promise.resolve(jsonResponse({ ...SOURCE, notes: 'Only for the first customer.', inputs: {
      ...SOURCE.inputs, manualDiscountPreset: '__custom__', manualDiscountType: 'FIXED',
      manualDiscountValue: '25', manualDiscountLabel: 'Customer-specific credit',
      manualDiscountInternalReason: 'First customer only', serviceSpecificDiscountKeys: ['first-customer-credit'],
    } }))
    : original(url, options));
  function Session() {
    const [editId, setEditId] = useState(SOURCE.id);
    return <EstimateToolViewV2 editEstimateId={editId} onStartNew={() => setEditId('')} />;
  }
  render(<MemoryRouter><Session /></MemoryRouter>);
  await screen.findByDisplayValue('Only for the first customer.');
  fireEvent.click(screen.getByRole('button', { name: 'Next estimate (keep services)', exact: true }));
  expect(screen.getByLabelText('Customer-visible notes')).toHaveValue('');
  expect(screen.getByLabelText('Type')).toHaveValue('NONE');
  expect(screen.getByLabelText('Amount')).toHaveValue(null);
  expect(screen.getByLabelText('Label (shown on estimate)')).toHaveValue('');
  expect(screen.getByLabelText('Internal reason')).toHaveValue('');
  expect(screen.getByRole('checkbox', { name: 'Pest Control', exact: true })).toBeChecked();
  change('Customer name', 'QA Next customer');
  change('Home Sq Ft', '2000');
  const saved = await generateAndSave();
  expect(saved.notes).toBe('');
  expect(saved.estimateData.inputs.serviceSpecificDiscountKeys).toEqual([]);
});

describe('one builder per quote', () => {
  const tree = (props) => <MemoryRouter><EstimateToolViewV2 {...props} /></MemoryRouter>;
  const sent = (method) => fetchMock.mock.calls.filter(([, options]) => options?.method === method).map(([, options]) => JSON.parse(options.body));
  const answer = (match, reply) => {
    const base = fetchMock.getMockImplementation();
    fetchMock.mockImplementation((url, options) => (match(String(url), options) ? reply() : base(url, options)));
  };
  const priceAndSave = () => {
    selectService('Pest Control');
    change('Home Sq Ft', '2400');
    return generateAndSave();
  };

  it('a link for another lead starts a new quote and never saves into the open one', async () => {
    answer((url) => url.endsWith('/edit-source'), () => Promise.resolve(jsonResponse({ ...SOURCE, customerId: null, notes: 'Only for the first lead.' })));
    const view = render(tree({ editEstimateId: SOURCE.id }));
    await screen.findByDisplayValue('Only for the first lead.');
    view.rerender(tree({ initialLeadId: 'qa-lead-b', initialCustomerName: 'QA Second', initialAddress: ADDRESS_B }));
    expect(screen.getByRole('heading', { name: 'Create estimate' })).toBeInTheDocument();
    const saved = await priceAndSave();
    expect(saved).toMatchObject({ leadId: 'qa-lead-b', customerName: 'QA Second', customerPhone: '', address: ADDRESS_B, notes: '' });
    expect(sent('PUT')).toEqual([]);
  });

  it('a save that finishes after another quote was opened leaves that quote alone', async () => {
    const pending = deferred();
    answer((url, options) => options?.method === 'PUT' && !JSON.parse(options.body).dryRun, () => pending.promise);
    const onDraftSaved = vi.fn();
    const view = render(tree({ editEstimateId: SOURCE.id, onDraftSaved }));
    await screen.findByDisplayValue('QA Contact');
    change('Customer name', 'QA Contact Two');
    fireEvent.click(screen.getByRole('button', { name: 'Save', exact: true }));
    await waitFor(() => expect(sent('PUT')).toHaveLength(2));
    view.rerender(tree({ initialCustomerName: 'QA Second', initialAddress: ADDRESS_B, onDraftSaved }));
    await act(async () => pending.resolve(jsonResponse({ id: SOURCE.id, status: 'draft', editVersion: 'next' })));
    expect(onDraftSaved).not.toHaveBeenCalled();
    expect((await priceAndSave()).customerName).toBe('QA Second');
    expect(sent('PUT')).toHaveLength(2);
  });

  it('"Next estimate" keeps the services and the plan, and nothing measured, counted or confirmed for the last home', async () => {
    const plan = { svcPest: true, pestFreq: '6', lawnFreq: '12', mosquitoProgram: 'seasonal9' };
    answer((url) => url.endsWith('/edit-source'), () => Promise.resolve(jsonResponse({
      ...SOURCE, billByInvoice: true, showOneTimeOption: true, inputs: {
        ...SOURCE.inputs, ...plan, grassType: 'bahia', meshLinearFeet: '120', birdBoxQuantity: '4',
        bedbugRooms: '3', foamPoints: '9', trapOnlyExtraCallbackCount: '2', exclWaive: 'YES', exclSealScope: 'whole_home',
        exclusionChecklist: ['soffit'], exclRoofStyle: 'barrel_tile', exclBarrelEaveFt: '40',
        rgTrappingCompleted: true, rgExclusionCompleted: true, rgNoActivityAfterFinalCheck: true,
      },
    })));
    render(tree({ editEstimateId: SOURCE.id }));
    await screen.findByDisplayValue('QA Contact');
    const shownFromTop = [];
    Element.prototype.scrollIntoView = function scrollIntoView() { shownFromTop.push(this.querySelector('h1')?.textContent); };
    fireEvent.click(screen.getByRole('button', { name: 'Next estimate (keep services)' }));
    delete Element.prototype.scrollIntoView;
    expect(shownFromTop).toEqual(['Create estimate']);
    expect(screen.queryByText('Unsaved changes')).toBeNull();
    change('Customer name', 'QA Next customer');
    change('Home Sq Ft', '2400');
    const saved = await generateAndSave();
    expect(saved).toMatchObject({ billByInvoice: false, showOneTimeOption: false });
    expect(saved.estimateData.inputs).toMatchObject({
      ...plan, grassType: 'st_augustine', meshLinearFeet: '', birdBoxQuantity: '1',
      bedbugRooms: '1', foamPoints: '5', trapOnlyExtraCallbackCount: '0', exclWaive: 'NO', exclSealScope: 'spot',
      exclusionChecklist: [], exclRoofStyle: '', exclBarrelEaveFt: '',
      rgTrappingCompleted: false, rgExclusionCompleted: false, rgNoActivityAfterFinalCheck: false,
    });
  });

  it('"Quote next" keeps the other addresses from the call for the property after it', async () => {
    answer((url) => url.endsWith('/leads/qa-lead'), () => Promise.resolve(jsonResponse({ lead: { extracted_data: { additional_properties: [
      { address_line1: '300 Example Court', city: 'Venice', zip: '34285' }, { address_line1: '400 Example Court', city: 'Venice', zip: '34285' },
    ] } } })));
    render(tree({ initialLeadId: 'qa-lead', initialCustomerName: 'QA Contact', initialAddress: ADDRESS_A }));
    await screen.findByText('400 Example Court, Venice, FL 34285');
    const first = await priceAndSave();
    await screen.findByText(/Draft saved/);
    fireEvent.click(screen.getAllByRole('button', { name: 'Quote next' })[0]);
    expect(screen.getByLabelText('Service address')).toHaveValue('300 Example Court, Venice, FL 34285');
    expect(screen.getByText('400 Example Court, Venice, FL 34285')).toBeInTheDocument();
    selectService('Pest Control');
    change('Home Sq Ft', '1800');
    fireEvent.click(screen.getByRole('button', { name: 'Generate Estimate', exact: true }));
    fireEvent.click(await screen.findByRole('button', { name: 'Save', exact: true }));
    await waitFor(() => expect(sent('POST').filter((body) => body.clientDraftId)).toHaveLength(2));
    expect(sent('POST').filter((body) => body.clientDraftId)[1]).toMatchObject({ groupWithEstimateId: first.clientDraftId, leadId: null, customerName: 'QA Contact' });
  });
});

it('resolves the live customer phone before messaging from a reopened estimate', async () => {
  const base = fetchMock.getMockImplementation();
  fetchMock.mockImplementation((url, options) => String(url).endsWith('/estimates-summary')
    ? Promise.resolve(jsonResponse({ customer: { id: OWNER.id, first_name: 'QA', last_name: 'Current', phone: '+19415550199' } }))
    : base(url, options));
  renderEditor({ editEstimateId: SOURCE.id });
  await screen.findByDisplayValue('QA Contact');
  fireEvent.click(screen.getByRole('button', { name: 'Message contact' }));
  await waitFor(() => expect(openMessages).toHaveBeenCalledWith({ id: OWNER.id, firstName: 'QA', lastName: 'Current', phone: '+19415550199' }));
});

it('retains Wasp service but clears all previous nest scope on the next estimate', async () => {
  const base = fetchMock.getMockImplementation();
  fetchMock.mockImplementation((url, options) => String(url).endsWith('/edit-source')
    ? Promise.resolve(jsonResponse({ ...SOURCE, inputs: { ...SOURCE.inputs, svcWasp: true, stingSpecies: 'HONEYBEE_NEW', stingTier: '4', stingRemoval: 'LARGE', stingAggressive: 'HIGH', stingHeight: 'HIGH', stingConfined: 'YES' } }))
    : base(url, options));
  function Workspace() {
    const [editId, setEditId] = useState(SOURCE.id);
    return <EstimateToolViewV2 editEstimateId={editId} onStartNew={() => setEditId('')} />;
  }
  render(<MemoryRouter><Workspace /></MemoryRouter>);
  await screen.findByDisplayValue('QA Contact');
  // Honey bees are no longer sold: the saved estimate keeps its choice, and the next one is not offered it.
  expect(screen.getByLabelText('Species')).toHaveValue('HONEYBEE_NEW');
  expect(screen.getByLabelText('Scope tier')).toHaveValue('4');
  fireEvent.click(screen.getByRole('button', { name: 'Next estimate (keep services)' }));
  expect(screen.getByLabelText('Species')).toHaveValue('PAPER_WASP');
  expect(screen.getByLabelText('Species')).not.toHaveTextContent(/honeybee/i);
  expect(screen.getByLabelText('Scope tier')).toHaveValue('2');
  expect(screen.getByLabelText('Nest removal')).toHaveValue('NONE');
  expect(screen.getByLabelText('Aggressiveness')).toHaveValue('NO');
  expect(screen.getByLabelText('Access height')).toHaveValue('GROUND');
  expect(screen.getByLabelText('Confined space')).toHaveValue('NO');
});

describe('tree & shrub large palms', () => {
  async function treeShrubWithLookup() {
    renderEditor();
    selectService('Tree & Shrub');
    lookUp();
    await waitFor(() => expect(screen.getByLabelText('Palms on property')).toHaveValue(12));
  }

  it('sends the large palms with the palm count and keeps them in the saved inputs', async () => {
    await treeShrubWithLookup();
    change('Palms on property', '6');
    change('How many of those are large?', '2');
    const saved = await generateAndSave();
    expect(lastBody('/calculate-estimate').profile).toMatchObject({ palmCount: 6, largePalmCount: 2 });
    expect(saved.estimateData.inputs).toMatchObject({ palmCount: '6', largePalmCount: '2' });
  });

  it('refuses more large palms than palms before any pricing request', async () => {
    await treeShrubWithLookup();
    change('Palms on property', '2');
    change('How many of those are large?', '3');
    fireEvent.click(screen.getByRole('button', { name: 'Generate Estimate', exact: true }));
    expect(await screen.findByText('Large palms must be a whole number no greater than the palm count.')).toBeInTheDocument();
    expect(callsTo('/calculate-estimate')).toHaveLength(0);
  });
});
