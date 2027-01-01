// @vitest-environment jsdom
// Lawn re-service Fast Complete: suggestion tiles that start off, amounts only
// from last time, Complete gated on its required taps, and the /complete body
// contract (typed one_time_lawn_treatment findings, spot-treatment rows, the
// full form's customer-text defaults, no customerRecapMode).
import React from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

// The visit has no saved photos yet.
vi.mock('../../lib/service-photo-recovery', async (original) => ({
  ...(await original()), getServicePhotos: async () => ({ staged: true, photos: [] }),
}));
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { isOnVisit, openLine, pickProduct, searchProducts } from './productLinesTestKit';
import FastCompleteLawnReserviceSheet from './FastCompleteLawnReserviceSheet';
import { keepVisitPick, keepVisitRates, visitPicks } from '../../lib/visit-rates';

// Each test mounts the whole sheet and taps through it: slow on a busy runner.
vi.setConfig({ testTimeout: 30000 });

beforeEach(() => { vi.spyOn(window, 'scrollTo').mockImplementation(() => {}); });
afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
});

const CATALOG = [
  { id: 'celsius', name: 'Celsius WG', category: 'herbicide', formulation: 'WG' },
  { id: 'talak', name: 'Talak 7.9%', category: 'insecticide', formulation: 'SC' },
  { id: 'headway', name: 'Headway G', category: 'fungicide', formulation: 'granular' },
  { id: 'empty', name: 'Empty Jug Surfactant', category: 'adjuvant', inventory_unit: 'fl_oz', inventory_on_hand: '0.0000' },
];

const VISIT = {
  id: 'svc-lawn', customerId: 'cust-1', propertyId: 'prop-1', catalogServiceId: 'cat-lawn', serviceKey: 'lawn_re_service',
  serviceType: 'Lawn Care Re-Service', scheduledDate: '2026-10-04', address: { line1: '123 Main St' }, status: 'confirmed',
};
const SERVICE = { id: 'svc-lawn', customerName: 'Pat Jones', serviceType: 'Lawn Re-Service', address: '123 Main St', timeLabel: '2:00 PM' };

// The server's shapes (server/services/lawn-reservice-fast-context.js).
const CONTEXT = {
  enabled: true,
  eligible: true,
  reason: null,
  service: VISIT,
  customerRequest: { text: 'Weeds are back along the driveway.', pests: ['Weeds'] },
  products: CATALOG,
  methods: [
    { value: 'spot_treatment', label: 'Spot treatment', common: true, requiresSqft: false },
    { value: 'broadcast_spray', label: 'Broadcast spray', common: true, requiresSqft: true },
    { value: 'granular_broadcast', label: 'Granular broadcast', common: true, requiresSqft: true },
    { value: 'soil_drench', label: 'Soil drench', common: false, requiresSqft: false },
    { value: 'foliar_spray', label: 'Foliar spray', common: false, requiresSqft: false },
  ],
  lawnSqft: 6400,
  lastVisit: {
    serviceRecordId: 'rec-1',
    serviceDate: '2026-09-20',
    serviceType: 'Lawn Care',
    products: [
      { productId: 'celsius', name: 'Celsius WG', totalAmount: 1.5, amountUnit: 'oz', method: 'spot_treatment', areaValue: null, areaUnit: null },
      { productId: 'talak', name: 'Talak 7.9%', totalAmount: 4, amountUnit: 'fl_oz', method: 'broadcast_spray', areaValue: 5200, areaUnit: 'sqft' },
      // No usable recorded method (the server nulls anything it does not offer).
      { productId: 'headway', name: 'Headway G', totalAmount: null, amountUnit: null, method: null, areaValue: null, areaUnit: null },
    ],
  },
};

function makeRequest({ context = CONTEXT, completeError = null, completeResponse = { success: true }, stageResponse = null } = {}) {
  const calls = [];
  const request = vi.fn(async (path, options) => {
    calls.push({ path, options });
    if (path.endsWith('/lawn-reservice/fast-context')) {
      // An array answers each read in turn (the last one repeats).
      const answer = Array.isArray(context) ? (context.length > 1 ? context.shift() : context[0]) : context;
      if (answer instanceof Error) throw answer;
      return answer;
    }
    if (path.endsWith('/stage-complete')) {
      return stageResponse || {
        staged: {
          id: 'stage-lawn-1',
          scheduledServiceId: 'svc-lawn',
          serviceLine: 'lawn',
          status: 'pending',
          sendAfter: new Date(Date.now() + 60000).toISOString(),
        },
      };
    }
    if (path.endsWith('/complete')) {
      if (completeError) throw completeError;
      return completeResponse;
    }
    return {};
  });
  request.calls = calls;
  return request;
}

async function openSheet(request = makeRequest(), props = {}) {
  render(<FastCompleteLawnReserviceSheet service={SERVICE} request={request} onClose={() => {}} {...props} />);
  await screen.findByRole('button', { name: /^Celsius WG/ });
  return request;
}

const tile = (name) => screen.getByRole('button', { name: new RegExp(`^${name}`) });
const editorFor = (name) => openLine(name);
const enterAmount = (name, amount) => fireEvent.change(within(editorFor(name)).getByLabelText('How much?'), { target: { value: String(amount) } });
const areaInput = (name) => within(editorFor(name)).getByLabelText('Sq ft treated');
const completeButton = () => screen.getByRole('button', { name: 'Send and finish' });
const completeBody = async (request) => {
  fireEvent.click(completeButton());
  await waitFor(() => expect(request.calls.some((c) => c.path.endsWith('/complete'))).toBe(true));
  return JSON.parse(request.calls.find((c) => c.path.endsWith('/complete')).options.body);
};

// Celsius on with last time's amount; the three required taps set.
async function readyVisit(request) {
  await openSheet(request);
  fireEvent.click(tile('Celsius WG'));
}

describe('products', () => {
  test('a suggestion picked with Use in Diagnose starts on and is sent; tapped off, it is forgotten', async () => {
    keepVisitPick('svc-lawn', 'lawn', 'celsius');
    const request = await openSheet();
    await waitFor(() => expect(isOnVisit('Celsius WG')).toBe(true));
    expect(isOnVisit('Talak 7.9%')).toBe(false);
    fireEvent.click(tile('Celsius WG'));
    expect(isOnVisit('Celsius WG')).toBe(false);
    expect(visitPicks('svc-lawn', 'lawn')).toEqual([]);
    fireEvent.click(tile('Celsius WG'));
    expect((await completeBody(request)).products).toMatchObject([{ productId: 'celsius' }]);
  });

  test('the last lawn visit\'s products are suggestions that start off, and nothing is assumed applied', async () => {
    await openSheet();
    for (const name of ['Celsius WG', 'Talak 7.9%', 'Headway G']) {
      expect(isOnVisit(name)).toBe(false);
    }
    expect(screen.queryByLabelText('How much?')).toBeNull();
    expect(completeButton().disabled).toBe(true);
    expect(screen.getByText('Select at least one product.')).toBeTruthy();
  });

  test('an amount fills only from last time, labeled; everything else is blank and required', async () => {
    await openSheet();
    fireEvent.click(tile('Celsius WG'));
    const celsius = editorFor('Celsius WG');
    expect(within(celsius).getByLabelText('How much?').value).toBe('1.5');
    expect(within(celsius).getByText('oz')).toBeTruthy();
    expect(within(celsius).queryByRole('group', { name: 'Unit' })).toBeNull();
    expect(within(celsius).getByText('last time')).toBeTruthy();
    // The recorded method is preselected; a spot row asks for no area.
    expect(within(within(celsius).getByRole('group', { name: 'How' })).getByRole('button', { name: 'Spot treatment' }).getAttribute('aria-pressed')).toBe('true');
    expect(within(celsius).queryByLabelText('Sq ft treated')).toBeNull();

    fireEvent.click(tile('Talak 7.9%'));
    const talak = editorFor('Talak 7.9%');
    expect(within(talak).getByLabelText('How much?').value).toBe('4');
    expect(within(talak).getByText('fl oz')).toBeTruthy();

    // A last-visit row that recorded no amount: blank.
    fireEvent.click(tile('Headway G'));
    const headway = editorFor('Headway G');
    expect(within(headway).getByLabelText('How much?').value).toBe('');
    expect(within(headway).queryByText('last time')).toBeNull();

    // Typing over last time's amount clears the label.
    enterAmount('Celsius WG', 2);
    expect(within(editorFor('Celsius WG')).queryByText('last time')).toBeNull();
  });

  test('a blank amount blocks Complete and names the product', async () => {
    const request = makeRequest();
    await readyVisit(request);
    expect(completeButton().disabled).toBe(false);
    fireEvent.click(tile('Headway G'));
    expect(screen.getByText('Enter the amount for Headway G.')).toBeTruthy();
    expect(completeButton().disabled).toBe(true);
    enterAmount('Headway G', 0);
    expect(completeButton().disabled).toBe(true);
    enterAmount('Headway G', 6);
    // No rate on file for it: 6 lb says nothing of the size, so the lawn's own is not assumed.
    expect(areaInput('Headway G').value).toBe('');
    expect(screen.getByText('Enter the square feet treated for Headway G.')).toBeTruthy();
    fireEvent.change(areaInput('Headway G'), { target: { value: '2000' } });
    expect(within(editorFor('Headway G')).getByLabelText('How much?').value).toBe('6');
    expect(completeButton().disabled).toBe(false);
  });

  test('"+ Other product" adds any catalog product, blank, and it can be removed', async () => {
    const request = makeRequest();
    await readyVisit(request);
    pickProduct(/Empty Jug Surfactant/);
    const editor = editorFor('Empty Jug Surfactant');
    expect(within(editor).getByLabelText('How much?').value).toBe('');
    // An added product has no method preselected, and Complete waits for a tap.
    for (const button of within(within(editor).getByRole('group', { name: 'How' })).getAllByRole('button')) {
      expect(button.getAttribute('aria-pressed')).toBe('false');
    }
    // A tracked stock at zero holds Complete before the server refuses it.
    enterAmount('Empty Jug Surfactant', 2);
    expect(screen.getByText('Empty Jug Surfactant shows 0 in stock. Update inventory, then tap Check stock.')).toBeTruthy();
    expect(completeButton().disabled).toBe(true);
    fireEvent.click(tile('Empty Jug Surfactant'));
    expect(isOnVisit('Empty Jug Surfactant')).toBe(false);
    expect(completeButton().disabled).toBe(false);
  });

  test('a product at 0 stock holds Complete until Check stock reads it restocked', async () => {
    const restocked = { ...CONTEXT, products: CATALOG.map((p) => (p.id === 'empty' ? { ...p, inventory_on_hand: 64 } : p)) };
    const request = makeRequest({ context: [CONTEXT, restocked] });
    await readyVisit(request);
    pickProduct(/Empty Jug Surfactant/);
    enterAmount('Empty Jug Surfactant', 2);
    fireEvent.click(within(within(editorFor('Empty Jug Surfactant')).getByRole('group', { name: 'How' })).getByRole('button', { name: 'Spot treatment' }));
    expect(completeButton().disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Check stock' }));
    await waitFor(() => expect(completeButton().disabled).toBe(false));
    expect(screen.queryByRole('button', { name: 'Check stock' })).toBeNull();
  });

  test('a WaveGuard lawn callback (stockAdvisory) says nothing about stock and never holds Complete', async () => {
    const request = makeRequest({ context: { ...CONTEXT, stockAdvisory: true } });
    await readyVisit(request);
    pickProduct(/Empty Jug Surfactant/);
    enterAmount('Empty Jug Surfactant', 2);
    fireEvent.click(within(within(editorFor('Empty Jug Surfactant')).getByRole('group', { name: 'How' })).getByRole('button', { name: 'Spot treatment' }));
    expect(screen.queryByText(/in stock/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Check stock' })).toBeNull();
    expect(completeButton().disabled).toBe(false);
  });

  test('a property with no earlier lawn visit starts with no tiles and asks the tech to add what they applied', async () => {
    const request = makeRequest({ context: { ...CONTEXT, lastVisit: null } });
    render(<FastCompleteLawnReserviceSheet service={SERVICE} request={request} onClose={() => {}} />);
    expect(await screen.findByText('No earlier lawn visit products on record. Add what you applied.')).toBeTruthy();
    expect(screen.getByLabelText('Search products')).toBeTruthy();
  });
});

describe('application method and area', () => {
  const howGroup = (name) => within(editorFor(name)).getByRole('group', { name: 'How' });
  const pressed = (name, label) => within(howGroup(name)).getByRole('button', { name: label }).getAttribute('aria-pressed');

  describe('granular method default', () => {
    const headway = { productId: 'headway', name: 'Headway G', totalAmount: 6, amountUnit: 'lb', method: 'broadcast_spray', areaValue: 5200, areaUnit: 'sqft' };
    const ctxWith = () => ({ ...CONTEXT, lastVisit: { ...CONTEXT.lastVisit, products: [headway, ...CONTEXT.lastVisit.products.slice(0, 2)] } });

    test('a granular product last recorded on a spray method starts on Granular broadcast; a liquid keeps its spray method', async () => {
      await readyVisit(makeRequest({ context: ctxWith() }));
      fireEvent.click(tile('Headway G'));
      expect(within(editorFor('Headway G')).queryByRole('group', { name: 'How' })).toBeNull();
      fireEvent.click(tile('Talak 7.9%'));
      expect(pressed('Talak 7.9%', 'Broadcast spray')).toBe('true');
    });
  });

  test('a seeded last-visit method is preserved, and the body carries each row\'s own method', async () => {
    const request = makeRequest();
    await readyVisit(request);
    fireEvent.click(tile('Talak 7.9%'));
    expect(pressed('Celsius WG', 'Spot treatment')).toBe('true');
    expect(pressed('Talak 7.9%', 'Broadcast spray')).toBe('true');
    expect(pressed('Talak 7.9%', 'Spot treatment')).toBe('false');
    // The tech changes Celsius to broadcast: that is what goes to the server.
    fireEvent.click(within(howGroup('Celsius WG')).getByRole('button', { name: 'Broadcast spray' }));
    const body = await completeBody(request);
    expect(body.products.map((p) => [p.productId, p.applicationMethod])).toEqual([['celsius', 'broadcast_spray'], ['talak', 'broadcast_spray']]);
  });

  test('a method outside the three buttons is picked from More methods and sent as is', async () => {
    // A foam has no usual way, so every way the sheet has stays open for it.
    const request = makeRequest({ context: { ...CONTEXT, products: CATALOG.map((p) => (p.id === 'celsius' ? { id: 'celsius', name: 'Celsius WG', formulation: 'foam' } : p)) } });
    await readyVisit(request);
    const more = within(editorFor('Celsius WG')).getByLabelText('More methods for Celsius WG');
    expect(more.value).toBe('');
    fireEvent.change(more, { target: { value: 'soil_drench' } });
    expect(more.value).toBe('soil_drench');
    for (const label of ['Spot treatment', 'Broadcast spray', 'Granular broadcast']) expect(pressed('Celsius WG', label)).toBe('false');
    // Soil drench needs no area on a lawn row (the server's verdict).
    expect(within(editorFor('Celsius WG')).queryByLabelText('Sq ft treated')).toBeNull();
    const body = await completeBody(request);
    expect(body.products.find((p) => p.productId === 'celsius')).toMatchObject({ applicationMethod: 'soil_drench' });
    expect(body.products.find((p) => p.productId === 'celsius').areaValue).toBeUndefined();
  });

  test('a last-visit method under More methods starts selected there', async () => {
    const context = { ...CONTEXT, lastVisit: { ...CONTEXT.lastVisit, products: CONTEXT.lastVisit.products.map((p) => (p.productId === 'celsius' ? { ...p, method: 'foliar_spray' } : p)) } };
    const request = makeRequest({ context });
    await readyVisit(request);
    expect(within(editorFor('Celsius WG')).getByLabelText('More methods for Celsius WG').value).toBe('foliar_spray');
    const body = await completeBody(request);
    expect(body.products.find((p) => p.productId === 'celsius')).toMatchObject({ applicationMethod: 'foliar_spray' });
  });

  test('a granule with no usable recorded method starts on its one way, with nothing to tap', async () => {
    const request = makeRequest();
    await readyVisit(request);
    fireEvent.click(tile('Headway G'));
    enterAmount('Headway G', 6);
    fireEvent.change(areaInput('Headway G'), { target: { value: '6400' } });
    expect(within(editorFor('Headway G')).queryByRole('group', { name: 'How' })).toBeNull();
    expect(completeButton().disabled).toBe(false);
    const body = await completeBody(request);
    expect(body.products.find((p) => p.productId === 'headway')).toEqual({
      productId: 'headway', applicationMethod: 'granular_broadcast', totalAmount: 6, amountUnit: 'lb', targets: [], areaValue: 6400, areaUnit: 'sqft', sprayEntry: { entered: 'sqft', typed: ['amount', 'sqft'] },
    });
  });

  test('an added product with more than one way has no default method, and Complete waits for a tap', async () => {
    const request = makeRequest({ context: { ...CONTEXT, products: CATALOG.map((p) => (p.id === 'empty' ? { ...p, inventory_on_hand: '50.0000' } : p)) } });
    await readyVisit(request);
    pickProduct(/Empty Jug Surfactant/);
    for (const label of ['Spot treatment', 'Broadcast spray']) expect(pressed('Empty Jug Surfactant', label)).toBe('false');
    enterAmount('Empty Jug Surfactant', 1);
    expect(screen.getByText('Pick how Empty Jug Surfactant went down.')).toBeTruthy();
    expect(completeButton().disabled).toBe(true);
    expect(screen.queryByLabelText('Sq ft treated')).toBeNull();
  });

  test('a broadcast row without square feet keeps Complete disabled; with sqft it sends areaValue and areaUnit sqft', async () => {
    const request = makeRequest({ context: { ...CONTEXT, lawnSqft: null, lastVisit: { ...CONTEXT.lastVisit, products: [
      { productId: 'celsius', name: 'Celsius WG', totalAmount: 1.5, amountUnit: 'oz', method: 'spot_treatment', areaValue: null, areaUnit: null },
    ] } } });
    await readyVisit(request);
    expect(completeButton().disabled).toBe(false);
    fireEvent.click(within(howGroup('Celsius WG')).getByRole('button', { name: 'Broadcast spray' }));
    // No recorded area and no lawn size: blank and required.
    expect(areaInput('Celsius WG').value).toBe('');
    expect(screen.queryByText('last time', { selector: 'p' })).toBeTruthy();
    expect(screen.getByText('Enter the square feet treated for Celsius WG.')).toBeTruthy();
    expect(completeButton().disabled).toBe(true);
    fireEvent.change(areaInput('Celsius WG'), { target: { value: '0' } });
    expect(completeButton().disabled).toBe(true);
    fireEvent.change(areaInput('Celsius WG'), { target: { value: '3200' } });
    expect(completeButton().disabled).toBe(false);
    const body = await completeBody(request);
    expect(body.products[0]).toEqual({
      productId: 'celsius', applicationMethod: 'broadcast_spray', totalAmount: 1.5, amountUnit: 'oz', targets: [], areaValue: 3200, areaUnit: 'sqft', sprayEntry: { entered: 'sqft', typed: ['sqft'] },
    });
  });

  test('a lawn size taken from an estimate says so', async () => {
    await openSheet(makeRequest({ context: { ...CONTEXT, lawnSqftEstimated: true } }));
    fireEvent.click(tile('Celsius WG'));
    fireEvent.click(within(howGroup('Celsius WG')).getByRole('button', { name: 'Broadcast spray' }));
    expect(within(editorFor('Celsius WG')).getByText('lawn size (estimate)')).toBeTruthy();
  });

  test('area prefills from what that product recorded last time, labeled, else from the lawn size, labeled', async () => {
    await openSheet();
    // Talak recorded 5200 sq ft last time.
    fireEvent.click(tile('Talak 7.9%'));
    expect(areaInput('Talak 7.9%').value).toBe('5200');
    expect(within(editorFor('Talak 7.9%')).getAllByText('last time').length).toBeGreaterThan(0);
    // Celsius recorded none: switching it to a broadcast uses the property's lawn size.
    fireEvent.click(tile('Celsius WG'));
    expect(within(editorFor('Celsius WG')).queryByLabelText('Sq ft treated')).toBeNull();
    fireEvent.click(within(howGroup('Celsius WG')).getByRole('button', { name: 'Broadcast spray' }));
    expect(areaInput('Celsius WG').value).toBe('6400');
    expect(within(editorFor('Celsius WG')).getByText('lawn size')).toBeTruthy();
    // A typed area is the tech's own: the label goes and a method change keeps it.
    fireEvent.change(areaInput('Celsius WG'), { target: { value: '3000' } });
    expect(within(editorFor('Celsius WG')).queryByText('lawn size')).toBeNull();
    fireEvent.click(within(howGroup('Celsius WG')).getByRole('button', { name: 'Spot treatment' }));
    fireEvent.click(within(howGroup('Celsius WG')).getByRole('button', { name: 'Broadcast spray' }));
    expect(areaInput('Celsius WG').value).toBe('3000');
  });

  test('a spot row never sends an area, even after the tech tried a broadcast method on it', async () => {
    const request = makeRequest();
    await readyVisit(request);
    fireEvent.click(within(howGroup('Celsius WG')).getByRole('button', { name: 'Broadcast spray' }));
    expect(areaInput('Celsius WG').value).toBe('6400');
    fireEvent.click(within(howGroup('Celsius WG')).getByRole('button', { name: 'Spot treatment' }));
    const body = await completeBody(request);
    expect(body.products[0]).toEqual({ productId: 'celsius', applicationMethod: 'spot_treatment', totalAmount: 1.5, amountUnit: 'oz', targets: [] });
  });

  test('square feet typed for a broadcast do not go out with a spot treatment', async () => {
    const request = makeRequest();
    await readyVisit(request);
    fireEvent.click(within(howGroup('Celsius WG')).getByRole('button', { name: 'Broadcast spray' }));
    fireEvent.change(areaInput('Celsius WG'), { target: { value: '3000' } });
    fireEvent.click(within(howGroup('Celsius WG')).getByRole('button', { name: 'Spot treatment' }));
    const [sent] = (await completeBody(request)).products;
    expect(sent.areaValue).toBeUndefined();
    expect(sent.sprayEntry?.typed || []).not.toContain('sqft');
  });

  test('a context with no methods cannot complete a product (nothing is guessed)', async () => {
    await openSheet(makeRequest({ context: { ...CONTEXT, methods: [] } }));
    fireEvent.click(tile('Celsius WG'));
    expect(screen.getByText('Pick how Celsius WG went down.')).toBeTruthy();
    expect(completeButton().disabled).toBe(true);
  });
});

describe('rate (mirrors the pest sheet)', () => {
  const RATED = [
    { id: 'celsius', name: 'Celsius WG', category: 'herbicide', default_rate_per_1000: '0.0850', default_unit: 'oz', max_label_rate_per_1000: '0.1' },
    { id: 'talak', name: 'Talak 7.9%', category: 'insecticide', default_rate_per_1000: '0.2', default_unit: 'fl_oz' },
    { id: 'headway', name: 'Headway G', category: 'fungicide', default_unit: 'percent_solution' },
    { id: 'empty', name: 'Empty Jug Surfactant', category: 'adjuvant', default_unit: 'fl_oz', default_rate_per_1000: '0.5' },
  ];
  const withLast = (products, extra = {}) => ({ ...CONTEXT, products: RATED, ...extra, lastVisit: { ...CONTEXT.lastVisit, products } });

  test('the rate a product was mixed at on this visit comes before last time\'s and the label\'s', async () => {
    keepVisitRates(VISIT.id, { ['celsius']: { label: 'Low', amount: 2, unit: 'g', per: '1000', carrier: 2 } }, true);
    await openSheet();
    fireEvent.click(tile('Celsius WG'));
    expect(within(editorFor('Celsius WG')).getByText('0.035 oz per gallon')).toBeTruthy();
    // The water it was mixed in links its gallons to the square feet.
    fireEvent.click(within(within(editorFor('Celsius WG')).getByRole('group', { name: /^Gallons of/ })).getByRole('button', { name: '4' }));
    expect(within(editorFor('Celsius WG')).getByLabelText('Sq ft treated').placeholder).toBe('about 2,000');
  });

  test('a last-visit rate shows, labeled "last time", and goes out with its unit', async () => {
    const request = makeRequest({ context: withLast([
      { productId: 'celsius', name: 'Celsius WG', totalAmount: 1.5, amountUnit: 'oz', method: 'spot_treatment', areaValue: null, areaUnit: null, applicationRate: 0.25, rateUnit: 'oz/1000sf' },
    ]) });
    await readyVisit(request);
    expect(within(editorFor('Celsius WG')).getByText('0.25 oz/1000sf, last time')).toBeTruthy();
    const body = await completeBody(request);
    expect(body.products[0]).toMatchObject({ productId: 'celsius', rate: 0.25, rateUnit: 'oz/1000sf' });
  });

  test('on a phone a rate over the label maximum names its product', async () => {
    window.innerWidth = 390;
    try {
      const last = { totalAmount: 1.5, amountUnit: 'oz', method: 'spot_treatment', areaValue: null, areaUnit: null, applicationRate: 0.25, rateUnit: 'oz/1000sf' };
      await readyVisit(makeRequest({ context: withLast([{ ...last, productId: 'celsius', name: 'Celsius WG' }, { ...last, productId: 'talak', name: 'Talak 7.9%' }]) }));
      expect(screen.getByText('Celsius WG: > label max 0.1')).toBeTruthy();
    } finally { window.innerWidth = 1024; }
  });

  test('the last rate applies only at the method it was recorded at; changing the method drops it', async () => {
    const request = makeRequest({ context: withLast([
      { productId: 'celsius', name: 'Celsius WG', totalAmount: 1.5, amountUnit: 'oz', method: 'spot_treatment', areaValue: null, areaUnit: null, applicationRate: 0.25, rateUnit: 'oz/1000sf' },
    ]) });
    await readyVisit(request);
    fireEvent.click(within(within(editorFor('Celsius WG')).getByRole('group', { name: 'How' })).getByRole('button', { name: 'Broadcast spray' }));
    expect(within(editorFor('Celsius WG')).queryByText('last time', { selector: 'p' })).not.toBeNull(); // the amount's own label stays
    expect(within(editorFor('Celsius WG')).queryByText(/0\.25 oz/)).toBeNull();
  });

  test('an added product shows no rate nobody recorded', async () => {
    const request = makeRequest({ context: withLast([
      { productId: 'celsius', name: 'Celsius WG', totalAmount: 1.5, amountUnit: 'oz', method: 'spot_treatment', areaValue: null, areaUnit: null, applicationRate: null, rateUnit: null },
    ]) });
    await readyVisit(request);
    pickProduct(/Empty Jug Surfactant/);
    expect(within(editorFor('Empty Jug Surfactant')).queryByText(/1000/)).toBeNull();
  });
});

describe('the product search', () => {
  test('the last visit\'s products lead, any product is found by name, and supplies are not products', async () => {
    const catalog = [
      ...CATALOG,
      { id: 'fert', name: 'Palm Fertilizer 8-2-12', category: 'fertilizer' },
      { id: 'wet', name: 'Wetting Agent X', category: 'wetting agent' },
      { id: 'bait', name: 'Ant Bait Station', category: 'bait' },
      { id: 'sign', name: 'Yard Sign', category: 'supplies' },
    ];
    await openSheet(makeRequest({ context: { ...CONTEXT, products: catalog } }));
    // The last visit's products are the lines; the rest is found by name.
    expect(isOnVisit('Celsius WG')).toBe(false);
    expect(within(searchProducts('palm')).getByRole('button', { name: /Palm Fertilizer 8-2-12/ })).toBeTruthy();
    expect(within(searchProducts('wetting')).getByRole('button', { name: /Wetting Agent X/ })).toBeTruthy();
    expect(within(searchProducts('ant bait')).getByRole('button', { name: /Ant Bait Station/ })).toBeTruthy();
    expect(searchProducts('yard sign')).toBeNull();
  });
});

describe('what the customer said', () => {
  test('the booking words and chips lead the sheet when present', async () => {
    await openSheet();
    expect(screen.getByRole('heading', { name: 'They said' })).toBeTruthy();
    expect(screen.getByText('“Weeds are back along the driveway.”')).toBeTruthy();
    expect(screen.getByText('Weeds')).toBeTruthy();
  });

  test('no request, no section', async () => {
    const request = makeRequest({ context: { ...CONTEXT, customerRequest: null } });
    await openSheet(request);
    expect(screen.queryByRole('heading', { name: 'They said' })).toBeNull();
  });

});

describe('required taps', () => {
  test('one product with an amount is all Complete waits for: no For, Where, pressure or lawn condition', async () => {
    await openSheet();
    expect(screen.getByText('Select at least one product.')).toBeTruthy();
    expect(completeButton().disabled).toBe(true);
    fireEvent.click(tile('Celsius WG'));
    expect(completeButton().disabled).toBe(false);
    expect(screen.queryByRole('status')).toBeNull();
    for (const name of ['Treating for', 'Where', 'Pressure seen', 'Lawn condition']) expect(screen.queryByRole('heading', { name })).toBeNull();
    for (const name of ['For', 'Where']) expect(screen.queryByRole('group', { name })).toBeNull();
  });

  test('the server takes this visit with no findings', async () => {
    const { validateTypedFindings } = await import('../../../../server/services/service-report/activity-indicators.js');
    expect(validateTypedFindings({
      type: 'one_time_lawn_treatment', expectedType: 'one_time_lawn_treatment', enforceRequired: true, values: {},
    })).toMatchObject({ ok: true, missing: [] });
  });

  test('the sheet offers no photos, scores, follow-up or home / not-home taps', async () => {
    await openSheet();
    expect(screen.queryByText(/photo/i)).toBeNull();
    expect(screen.queryByText(/follow-up/i)).toBeNull();
    expect(screen.queryByText(/not home/i)).toBeNull();
  });
});

describe('the /complete body', () => {
  test('Customer is one line, as on every other service, and the answer tapped is the one sent', async () => {
    const request = makeRequest();
    await readyVisit(request);
    const line = screen.getByRole('group', { name: 'Customer home?' });
    expect(line.textContent).toBe('Customer home?Home, spoke with them');
    fireEvent.click(within(line).getByRole('button'));
    fireEvent.click(screen.getByRole('button', { name: 'Not home — full access' }));
    expect((await completeBody(request)).customerInteraction).toBe('not_home_full_access');
  });

  test('is typed one_time_lawn_treatment findings with each row\'s own method (and sqft where needed) and the full form\'s customer-text defaults', async () => {
    const request = makeRequest();
    await readyVisit(request);
    fireEvent.click(tile('Talak 7.9%'));
    fireEvent.change(screen.getByLabelText('Tell me about the visit'), { target: { value: '  Spot-treated the driveway edge.  ' } });
    const body = await completeBody(request);

    expect(body).toEqual({
      idempotencyKey: expect.any(String),
      visitOutcome: 'completed',
      // The live visit identity the server echo-checks (recapVisitIdentity).
      expectedVisit: {
        customerId: 'cust-1', propertyId: 'prop-1', catalogServiceId: 'cat-lawn', serviceType: 'Lawn Care Re-Service',
        scheduledDate: '2026-10-04', address: { line1: '123 Main St' },
      },
      products: [
        { productId: 'celsius', applicationMethod: 'spot_treatment', totalAmount: 1.5, amountUnit: 'oz', targets: [] },
        { productId: 'talak', applicationMethod: 'broadcast_spray', totalAmount: 4, amountUnit: 'fl_oz', targets: [], areaValue: 5200, areaUnit: 'sqft' },
      ],
      structuredFindings: {
        type: 'one_time_lawn_treatment',
        values: {},
      },
      technicianNotes: 'Spot-treated the driveway edge.',
      customerInteraction: 'tech_home_spoke_with_them',
      sendCompletionSms: true,
      requestReview: false,
      includePayLink: true,
    });
    expect(body).not.toHaveProperty('customerRecapMode');
    expect(body).not.toHaveProperty('completionPhotos');
    expect(body.structuredFindings.values).not.toHaveProperty('work_completed');
    // A spot row sends no area.
    expect(body.products[0]).not.toHaveProperty('areaValue');
    expect(body.products[0]).not.toHaveProperty('areaUnit');
  });

  test('a product left off the sheet is not sent, and an empty note is an empty string', async () => {
    const request = makeRequest();
    await readyVisit(request);
    const body = await completeBody(request);
    expect(body.products.map((p) => p.productId)).toEqual(['celsius']);
    expect(body.technicianNotes).toBe('');
  });

  test('after Complete, with nothing left to do, it goes straight to the next visit', async () => {
    const onCompleted = vi.fn();
    const request = makeRequest();
    await openSheet(request, { onCompleted });
    fireEvent.click(tile('Celsius WG'));
    fireEvent.click(completeButton());
    expect(await screen.findByRole('heading', { name: 'Service complete' })).toBeTruthy();
    expect(screen.queryByText('Celsius WG · Dollarweed')).toBeNull();
    await waitFor(() => expect(onCompleted).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('button', { name: 'Next stop' })).toBeNull();
  });
});

describe('full form and blocked visits', () => {
  test('the header has no Full form; the perimeter spray line under a product\'s methods opens it', async () => {
    const onFullForm = vi.fn();
    await openSheet(makeRequest(), { onFullForm });
    expect(screen.queryByRole('button', { name: 'Full form' })).toBeNull();
    fireEvent.click(tile('Celsius WG'));
    expect(screen.getByText(/Perimeter spray\?/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Full form' }));
    expect(onFullForm).toHaveBeenCalledTimes(1);
  });

  test('a gate that is off (404) says the visit needs the full form, and closing asks for a refresh', async () => {
    const err = Object.assign(new Error('not found'), { status: 404 });
    const onClose = vi.fn();
    render(<FastCompleteLawnReserviceSheet service={SERVICE} request={makeRequest({ context: err })} onClose={onClose} />);
    expect(await screen.findByText('This visit needs the full form.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Full form' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(onClose).toHaveBeenCalledWith({ refresh: true });
  });

  test('a visit that is no longer a lawn re-service (409) needs the full form', async () => {
    const err = Object.assign(new Error('not_lawn_re_service'), { status: 409 });
    render(<FastCompleteLawnReserviceSheet service={SERVICE} request={makeRequest({ context: err })} onClose={() => {}} />);
    expect(await screen.findByText('This visit needs the full form.')).toBeTruthy();
  });

  test('an ineligible visit (a grouped stop) needs the full form', async () => {
    const request = makeRequest({ context: { enabled: true, eligible: false, reason: 'grouped_visit', service: VISIT } });
    render(<FastCompleteLawnReserviceSheet service={SERVICE} request={request} onClose={() => {}} />);
    expect(await screen.findByText('This visit needs the full form.')).toBeTruthy();
  });

  test('a stale schedule row (the visit moved to another day) is refused', async () => {
    const request = makeRequest({ context: { ...CONTEXT, service: { ...VISIT, scheduledDate: '2026-10-09' } } });
    render(<FastCompleteLawnReserviceSheet service={{ ...SERVICE, routedScheduledDate: '2026-10-04' }} request={request} onClose={() => {}} />);
    expect(await screen.findByText('This visit changed since your schedule loaded. Close and reopen it from the schedule.')).toBeTruthy();
  });

  test('a failed catalog read offers Try again instead of the full form', async () => {
    const request = makeRequest({ context: [{ enabled: true, eligible: false, reason: 'catalog_unavailable', service: VISIT }, CONTEXT] });
    render(<FastCompleteLawnReserviceSheet service={SERVICE} request={request} onClose={() => {}} />);
    expect(await screen.findByText('Couldn’t load this visit’s products. Try again.')).toBeTruthy();
    expect(screen.queryByText('This visit needs the full form.')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('button', { name: /^Celsius WG/ })).toBeTruthy();
  });
});

// GATE_FAST_COMPLETE_INVOICED_VISITS (owner 2026-10-09): Dispatch opens this
// sheet for a visit already invoiced from the payment flow, and the completion
// posts the invoice field the full form posts for it.
describe('a visit already invoiced from the payment flow', () => {
  const complete = async (service) => {
    const request = makeRequest();
    render(<FastCompleteLawnReserviceSheet service={service} request={request} onClose={() => {}} />);
    await screen.findByRole('button', { name: /^Celsius WG/ });
    fireEvent.click(tile('Celsius WG'));
    const body = await completeBody(request);
    expect(request.calls.filter((c) => c.path.endsWith('/complete'))).toHaveLength(1);
    return body;
  };

  test('posts invoiceAlreadySent: true with the rest of the body unchanged', async () => {
    const plain = await complete(SERVICE);
    cleanup();
    const body = await complete({ ...SERVICE, completionInvoiceAlreadySent: true });
    expect(body.invoiceAlreadySent).toBe(true);
    const { invoiceAlreadySent: _sent, idempotencyKey: _k1, ...rest } = body;
    const { idempotencyKey: _k2, ...plainRest } = plain;
    expect(rest).toEqual(plainRest);
    expect(plain).not.toHaveProperty('invoiceAlreadySent');
  }, 20000);

  test('a visit with only a door-charge marker posts no invoice field, as the full form does', async () => {
    const body = await complete({ ...SERVICE, checkoutInvoiceId: 'inv-fixture', checkoutInvoiceToken: 'tok-fixture' });
    expect(body).not.toHaveProperty('invoiceAlreadySent');
  }, 20000);

  test('finishing hands the completion response to the page, so admin Dispatch can stage the payment prompt', async () => {
    const response = { success: true, invoiceId: 'inv-fixture', invoiceToken: 'tok-fixture', invoiceTotal: 80, invoicePaymentActionRequired: true };
    const onCompleted = vi.fn();
    const request = makeRequest({ completeResponse: response });
    render(<FastCompleteLawnReserviceSheet service={{ ...SERVICE, checkoutInvoiceId: 'inv-fixture' }} request={request} onClose={() => {}} onCompleted={onCompleted} />);
    await screen.findByRole('button', { name: /^Celsius WG/ });
    fireEvent.click(tile('Celsius WG'));
    await completeBody(request);
    await waitFor(() => expect(onCompleted).toHaveBeenCalledWith(response));
  }, 20000);
});

describe('the finished screen', () => {
  test('a completion with none shows no warning lines', async () => {
    const request = makeRequest();
    await readyVisit(request);
    await completeBody(request);
    await screen.findByTestId('fast-complete-sent');
    expect(document.querySelectorAll('.tech-visit-card .tech-visit-status--warn')).toHaveLength(0);
  }, 20000);
});

describe('Phase 1 handoff, 60-second Undo Send, and Tech #2 30-day preview guard', () => {
  test('shows Last-Tech Handoff alongside customer request when Phase 1 is live', async () => {
    const request = makeRequest({
      context: {
        ...CONTEXT,
        fastCompletePhase1: true,
        lastTechHandoff: { date: 'Nov 20', techName: 'Adam', summary: 'Spot treated dollarweed along driveway.' },
      },
    });
    await openSheet(request);
    expect(screen.getByText(/Last visit \(Nov 20 · Adam\):/)).toBeTruthy();
    expect(screen.getByText('Spot treated dollarweed along driveway.')).toBeTruthy();
    expect(screen.getByText('“Weeds are back along the driveway.”')).toBeTruthy();
  }, 20000);

  test('holds Complete for a Tech #2 in their first 30 days until reviewed, then stages 60s Undo Send instead of immediate /complete', async () => {
    const request = makeRequest({
      context: {
        ...CONTEXT,
        fastCompletePhase1: true,
        undoSend: { enabled: true, acceptNew: true, holdSeconds: 60, directAllowed: false, serviceLine: 'lawn', pending: null },
      },
    });
    await readyVisit(request);
    const completeBtn = screen.getByRole('button', { name: 'Send and finish' });
    expect(completeBtn.disabled).toBe(true);
    expect(screen.getByText('Confirm report details reviewed above before sending.')).toBeTruthy();

    fireEvent.click(screen.getByRole('switch', { name: /First 30 days: I reviewed notes, products, and amounts/i }));
    expect(completeBtn.disabled).toBe(false);

    fireEvent.click(completeBtn);
    await screen.findByRole('status', { name: 'Undo send countdown' });
    expect(screen.getByRole('button', { name: 'Undo' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Send now' })).toBeTruthy();
    expect(request.calls.filter((c) => c.path.endsWith('/stage-complete'))).toHaveLength(1);
    expect(request.calls.filter((c) => c.path.endsWith('/complete'))).toHaveLength(0);
  }, 20000);
});


// Weed spots are measured in gallons sprayed (owner 2026-12-21), on the same card as the lawn Complete sheet.
describe('the Weed spots card', () => {
  const MIXES = [{
    note: null,
    items: [
      { productId: 'celsius', name: 'Celsius WG', ratePer1000: 0.085, rateUnit: 'oz', carrierGalPer1000: 2 },
      { productId: 'surf', name: 'Nonionic Surfactant', concentrationPct: 0.25, carrierGalPer1000: 2 },
    ],
  }, { note: 'Celsius yearly limit reached; Blindside is used in its place.', items: [{ productId: 'blind', name: 'Blindside', ratePer1000: 0.149, rateUnit: 'oz', carrierGalPer1000: 1 }] }];
  const products = [...CATALOG, { id: 'surf', name: 'Nonionic Surfactant', category: 'adjuvant', formulation: 'SL' }, { id: 'blind', name: 'Blindside', category: 'herbicide', formulation: 'WDG' }];
  const open = async (mixes = [MIXES[0]]) => {
    const request = makeRequest({ context: { ...CONTEXT, products, weedMix: { mixes } } });
    render(<FastCompleteLawnReserviceSheet service={SERVICE} request={request} onClose={() => {}} />);
    await screen.findAllByRole('button', { name: /^Weed spots/ });
    return request;
  };
  const cards = () => screen.getAllByRole('group', { name: 'Weed spots' });
  const amounts = (card = cards()[0]) => within(card).getAllByRole('spinbutton').filter((box) => !/Sq ft/.test(box.labels?.[0]?.textContent || '')).map((box) => box.value);
  const tap = (label, card = cards()[0]) => fireEvent.click(within(card).getByRole('button', { name: label }));

  test('starts off and empty: nothing comes over from the last visit, and one pick records gallons and amounts', async () => {
    const request = await open();
    // Celsius was on the last visit at 1.5 oz: it is not offered with that amount.
    expect(screen.queryByRole('button', { name: /^Celsius WG/ })).toBeNull();
    const ask = within(cards()[0]).getByRole('group', { name: 'Gallons sprayed' });
    expect(within(ask).getAllByRole('button').filter((b) => b.getAttribute('aria-pressed') === 'true')).toEqual([]);
    expect(completeButton().disabled).toBe(true);
    tap('4');
    expect(amounts()).toEqual(['0.17', '1.28']);
    // 4 gallons at 2 per 1,000 sq ft: worked out, to type over.
    expect(within(cards()[0]).getByLabelText('Sq ft treated').placeholder).toBe('about 2,000');
    await waitFor(() => expect(completeButton().disabled).toBe(false));
    const sent = (await completeBody(request)).products;
    expect(sent).toHaveLength(2);
    expect(sent[0]).toMatchObject({ productId: 'celsius', applicationMethod: 'spot_treatment', sprayedGallons: 4, totalAmount: 4.819, amountUnit: 'g' });
    expect(sent[1]).toMatchObject({ productId: 'surf', sprayedGallons: 4, totalAmount: 1.28, amountUnit: 'fl_oz' });
    for (const row of sent) expect(row.areaValue ?? null).toBeNull();
    expect(sent[0].sprayEntry).toEqual({ entered: 'gallons', typed: ['gallons'], gallons: 4, estimatedSqft: 2000 });
    expect(sent[0].rate ?? null).toBeNull();
  });

  test('an amount for one product of the mix works out its gallons, its square feet and the other product', async () => {
    const request = await open();
    fireEvent.change(within(within(cards()[0]).getByRole('group', { name: /^Amount of Celsius/ })).getByRole('spinbutton'), { target: { value: '0.17' } });
    expect(amounts()).toEqual(['0.17', '1.28']);
    expect(within(cards()[0]).getByLabelText('Sq ft treated').placeholder).toBe('about 2,000');
    const [celsius, surf] = (await completeBody(request)).products;
    expect(celsius).toMatchObject({ totalAmount: 0.17, amountUnit: 'oz', sprayEntry: { entered: 'amount', typed: ['amount'], gallons: 4, estimatedSqft: 2000 } });
    expect(surf).toMatchObject({ totalAmount: 1.28, sprayEntry: { typed: [] } });
    // Nobody entered the gallons, and nobody measured the spots.
    for (const row of [celsius, surf]) expect([row.sprayedGallons, row.areaValue]).toEqual([undefined, undefined]);
  });

  test('a surfactant with no water of its own on file goes by the mix\'s', async () => {
    const [celsius, surf] = MIXES[0].items;
    await open([{ note: null, items: [{ ...celsius, carrierGalPer1000: 1 }, { ...surf, carrierAssumed: true }] }]);
    fireEvent.change(within(cards()[0]).getByLabelText('Sq ft treated'), { target: { value: '4000' } });
    // 4,000 sq ft at 1 gallon: 4 gallons at 0.25%.
    expect(amounts()).toEqual(['0.34', '1.28']);
    expect(within(cards()[0]).getByRole('button', { name: '4' }).getAttribute('aria-pressed')).toBe('true');
  });

  test('square feet typed for the spots are the ones on the record; Usual strength off lets the amounts stand apart', async () => {
    const request = await open();
    fireEvent.change(within(cards()[0]).getByLabelText('Sq ft treated'), { target: { value: '1000' } });
    expect(amounts()).toEqual(['0.085', '0.64']);
    fireEvent.click(within(cards()[0]).getByRole('switch', { name: 'Usual strength' }));
    fireEvent.change(within(within(cards()[0]).getByRole('group', { name: /^Amount of Celsius/ })).getByRole('spinbutton'), { target: { value: '0.2' } });
    expect(amounts()).toEqual(['0.2', '0.64']);
    const [celsius] = (await completeBody(request)).products;
    expect(celsius).toMatchObject({ totalAmount: 0.2, amountUnit: 'oz', areaValue: 1000, areaUnit: 'sqft', sprayEntry: { entered: 'mix' } });
    expect(celsius.rate).toBeUndefined();
  });

  test('products of one mix with two waters on file went down in the most of them', async () => {
    const [celsius, surf] = MIXES[0].items;
    await open([{ note: null, items: [{ ...celsius, carrierGalPer1000: 1 }, { ...surf, carrierGalPer1000: 2 }] }]);
    fireEvent.change(within(cards()[0]).getByLabelText('Sq ft treated'), { target: { value: '2000' } });
    expect(within(cards()[0]).getByRole('button', { name: '4' }).getAttribute('aria-pressed')).toBe('true');
    expect(amounts()).toEqual(['0.17', '1.28']);
  });

  test('Usual strength off can be the first thing tapped: each product is on the visit once, for its own amount', async () => {
    const request = await open();
    fireEvent.click(within(cards()[0]).getByRole('switch', { name: 'Usual strength' }));
    expect(within(cards()[0]).getByRole('switch', { name: 'Usual strength' }).getAttribute('aria-checked')).toBe('false');
    for (const [name, value] of [[/^Amount of Celsius/, '0.2'], [/^Amount of (?!Celsius)/, '1']]) fireEvent.change(within(within(cards()[0]).getByRole('group', { name })).getByRole('spinbutton'), { target: { value } });
    expect((await completeBody(request)).products.map((row) => [row.productId, row.totalAmount])).toEqual([['celsius', 0.2], ['surf', 1]]);
  });

  test('two mixes: two cards, each with its own gallons', async () => {
    await open(MIXES);
    tap('4', cards()[0]);
    tap('½', cards()[1]);
    expect(amounts(cards()[0])[0]).toBe('0.17');
    expect(amounts(cards()[1])).toEqual(['2.11']);
    expect(within(cards()[1]).getByText(MIXES[1].note)).toBeTruthy();
  });
});

// Every other spray whose water is on file is entered in gallons too (owner 2026-12-26).
describe('a spray entered in gallons', () => {
  const SPRAYS = [{ productId: 'velista', name: 'Velista', ratePer1000: 0.5, rateUnit: 'oz', carrierGalPer1000: 2 }];
  const products = [...CATALOG, { id: 'velista', name: 'Velista', category: 'fungicide', formulation: 'WDG' }, { id: 'tank', name: 'Tank Spray', category: 'insecticide', formulation: 'SC', default_rate_per_1000: 0.5, rate_unit: 'fl oz/gal', default_unit: 'fl oz/gal' }];
  const last = (rows) => ({ ...CONTEXT.lastVisit, products: rows });
  const recorded = (productId, name, extra = {}) => ({ productId, name, totalAmount: 1, amountUnit: 'oz', method: 'spot_treatment', areaValue: null, areaUnit: null, ...extra });
  const open = async (rows, weedMix = { mixes: [], sprays: SPRAYS }) => {
    const request = makeRequest({ context: { ...CONTEXT, products, weedMix, lastVisit: last(rows) } });
    render(<FastCompleteLawnReserviceSheet service={SERVICE} request={request} onClose={() => {}} />);
    await screen.findByRole('button', { name: new RegExp(`^${rows[0].name}`) });
    return request;
  };
  const gallons = (name) => within(screen.getByRole('group', { name: `Gallons of ${name} sprayed` }));

  test('a program spot spray shows its rate per gallon; the gallons replace last time\'s amount and go on the record with the program\'s rate', async () => {
    const request = await open([recorded('velista', 'Velista')]);
    fireEvent.click(tile('Velista'));
    const editor = editorFor('Velista');
    expect(within(editor).getByText('7.09 g per gallon')).toBeTruthy();
    expect(within(editor).getByText('last time')).toBeTruthy();
    expect(within(editor).getByLabelText('How much?').value).not.toBe('');
    fireEvent.click(gallons('Velista').getByRole('button', { name: '4' }));
    expect(within(editor).queryByText('last time')).toBeNull();
    expect(within(editor).getByText('4 gal · 28.4 g')).toBeTruthy();
    const [sent] = (await completeBody(request)).products;
    expect(sent).toMatchObject({ productId: 'velista', applicationMethod: 'spot_treatment', sprayedGallons: 4, totalAmount: 28.35, amountUnit: 'g', rate: 0.5, rateUnit: 'oz' });
    expect(sent.areaValue ?? null).toBeNull();
  });

  test('a program spray with no rate of its own goes by the catalog\'s rate in the program\'s water', async () => {
    const labeled = products.map((product) => (product.id === 'velista' ? { ...product, default_rate_per_1000: 0.5, rate_unit: 'oz' } : product));
    const request = makeRequest({ context: { ...CONTEXT, products: labeled, weedMix: { mixes: [], sprays: [{ productId: 'velista', name: 'Velista', carrierGalPer1000: 2 }] }, lastVisit: last([recorded('velista', 'Velista')]) } });
    render(<FastCompleteLawnReserviceSheet service={SERVICE} request={request} onClose={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: /^Velista/ }));
    expect(within(editorFor('Velista')).getByText('7.09 g per gallon')).toBeTruthy();
  });

  test('a product kept by the gallon is entered in gallons, and Complete asks for them', async () => {
    const request = await open([recorded('tank', 'Tank Spray', { totalAmount: null, amountUnit: null })]);
    fireEvent.click(tile('Tank Spray'));
    await waitFor(() => expect(screen.getByText('Pick how many gallons of Tank Spray you sprayed.')).toBeTruthy());
    fireEvent.click(gallons('Tank Spray').getByRole('button', { name: '2' }));
    expect((await completeBody(request)).products[0]).toMatchObject({ sprayedGallons: 2, totalAmount: 1, amountUnit: 'fl_oz', rate: 0.5, rateUnit: 'fl_oz/gal' });
  });

  test('an amount typed replaces last time\'s, and works out the gallons and the square feet', async () => {
    const request = await open([recorded('velista', 'Velista')]);
    fireEvent.click(tile('Velista'));
    enterAmount('Velista', 28.35);
    expect(gallons('Velista').getByRole('button', { name: '4' }).getAttribute('aria-pressed')).toBe('true');
    expect(within(editorFor('Velista')).getByLabelText('Sq ft treated').placeholder).toBe('about 2,000');
    const [sent] = (await completeBody(request)).products;
    expect(sent).toMatchObject({ totalAmount: 28.35, amountUnit: 'g', rate: 0.5, rateUnit: 'oz', sprayEntry: { entered: 'amount', typed: ['amount'], gallons: 4, estimatedSqft: 2000 } });
    expect(sent.sprayedGallons).toBeUndefined();
  });

  test('more of a spray than the whole lawn takes shows the rate that goes on the record', async () => {
    const request = await open([recorded('velista', 'Velista')]);
    fireEvent.click(tile('Velista'));
    enterAmount('Velista', 181.44);
    expect(within(editorFor('Velista')).getByText('The lawn is 6,400 sq ft.')).toBeTruthy();
    expect(within(editorFor('Velista')).getByText('1 oz')).toBeTruthy();
    expect((await completeBody(request)).products[0]).toMatchObject({ totalAmount: 181.44, rate: 1, rateUnit: 'oz' });
  });

  test('a granule with a rate on file: pounds and square feet work each other out; past the lawn it warns and records what the lawn got', async () => {
    const granule = { id: 'gran', name: 'Rated Granules', category: 'fertilizer', formulation: 'granular', default_rate_per_1000: 3, default_unit: 'lb', rate_unit: 'lb' };
    const request = makeRequest({ context: { ...CONTEXT, products: [...products, granule], lastVisit: last([recorded('gran', 'Rated Granules', { totalAmount: 10, amountUnit: 'lb', method: 'granular_broadcast', areaValue: 5200, areaUnit: 'sqft' })]) } });
    render(<FastCompleteLawnReserviceSheet service={SERVICE} request={request} onClose={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: /^Rated Granules/ }));
    const area = () => within(editorFor('Rated Granules')).getByLabelText('Sq ft treated');
    expect(area().value).toBe('5200');
    enterAmount('Rated Granules', 9);
    expect([area().value, area().placeholder]).toEqual(['', 'about 3,000']);
    fireEvent.change(area(), { target: { value: '2000' } });
    expect(within(editorFor('Rated Granules')).getByLabelText('How much?').value).toBe('6');
    enterAmount('Rated Granules', 38.4);
    expect(within(editorFor('Rated Granules')).getByText('The lawn is 6,400 sq ft.')).toBeTruthy();
    expect((await completeBody(request)).products[0]).toMatchObject({ totalAmount: 38.4, areaValue: 6400, rate: 6, sprayEntry: { entered: 'amount', estimatedSqft: 12800 } });
  });

  test('a granule added from the whole list goes by its catalog rate, and records none', async () => {
    const granule = { id: 'gran', name: 'Rated Granules', category: 'fertilizer', formulation: 'granular', default_rate_per_1000: 3, default_unit: 'lb', rate_unit: 'lb' };
    const request = makeRequest({ context: { ...CONTEXT, products: [...products, granule] } });
    await readyVisit(request);
    pickProduct(/Rated Granules/);
    fireEvent.change(within(editorFor('Rated Granules')).getByLabelText('Sq ft treated'), { target: { value: '2000' } });
    expect(within(editorFor('Rated Granules')).getByLabelText('How much?').value).toBe('6');
    expect((await completeBody(request)).products.find((row) => row.productId === 'gran')).toMatchObject({ totalAmount: 6, areaValue: 2000 });
  });

  test('no water on file: the amount box stays, and no gallons are guessed', async () => {
    await open([recorded('velista', 'Velista')], null);
    fireEvent.click(tile('Velista'));
    expect(within(editorFor('Velista')).getByRole('spinbutton')).toBeTruthy();
    expect(screen.queryByRole('group', { name: /^Gallons of/ })).toBeNull();
  });
});
