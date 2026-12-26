// @vitest-environment jsdom
// A new estimate prices from the sizes on file, not the satellite's (GATE_ESTIMATE_SAVED_SIZES).
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { MemoryRouter } from 'react-router-dom';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { quoteDraftStaffScope, saveQuoteDraft } from '../../lib/quoteDraftAutosave';
import EstimateToolViewV2 from './EstimateToolViewV2';

vi.mock('../../components/admin/EstimateSendDialog', () => ({ useEstimateSend: () => vi.fn() }));

const ADDRESS = '300 Example Court, Venice, FL 34285';
const HOUSE = { homeSqFt: 2400, lotSqFt: 9000, stories: 1, propertyType: 'Single Family', estimatedTurfSf: 5000, estimatedBedAreaSf: 1500 };
const FACTS = { lawnSqFt: 4321, bedSqFt: 800, palmCount: 3, grassType: 'zoysia' };
const RESULT = { recurring: { tier: 'Bronze', grandTotal: 50, annualAfterDiscount: 600, services: [{ service: 'lawn_care', name: 'Lawn Care', mo: 50, annual: 600 }] }, oneTime: { total: 0, items: [] }, results: {}, totals: { year2mo: 50, year1: 600 } };
const json = (body) => ({ ok: true, status: 200, json: async () => body, clone() { return this; }, text: async () => JSON.stringify(body) });

let answer;
let editSource;
let fetchMock;
beforeEach(() => {
  localStorage.setItem('waves_admin_token', 'qa-token');
  answer = { enriched: HOUSE, errors: [], savedFacts: FACTS };
  fetchMock = vi.fn(async (url) => {
    const path = String(url);
    if (path.endsWith('/estimator/property-lookup')) return json(structuredClone(answer));
    if (path.includes('/customers/at-address')) return json({ customers: [{ id: 'cust-2', firstName: 'Sam', lastName: 'Sample', address: ADDRESS }] });
    if (path.endsWith('/edit-source')) return json(structuredClone(editSource));
    if (path.endsWith('/calculate-estimate')) return json(structuredClone(RESULT));
    return json({});
  });
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); localStorage.clear(); });

const callsTo = (suffix) => fetchMock.mock.calls.filter(([url]) => String(url).endsWith(suffix)).map(([, init]) => JSON.parse(init.body));
const open = (props = { initialAddress: ADDRESS, initialCustomerId: 'cust-1' }) => render(<MemoryRouter><EstimateToolViewV2 {...props} /></MemoryRouter>);
const pick = (name) => fireEvent.click(screen.getByRole('checkbox', { name, exact: true }));
async function lookUp() {
  const before = callsTo('/property-lookup').length;
  fireEvent.click(screen.getByRole('button', { name: 'Property Lookup', exact: true }));
  await waitFor(() => expect(callsTo('/property-lookup').length).toBe(before + 1));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Property Lookup', exact: true })).toBeEnabled());
}
async function price() {
  const before = callsTo('/calculate-estimate').length;
  fireEvent.click(screen.getByRole('button', { name: /^(Generate Estimate|Regenerate)$/ }));
  await waitFor(() => expect(callsTo('/calculate-estimate').length).toBe(before + 1));
  return callsTo('/calculate-estimate').at(-1);
}

it('prices from the lawn, beds, palms and grass on file, and says so', async () => {
  open();
  pick('Lawn Care');
  await lookUp();
  expect(callsTo('/property-lookup')[0]).toMatchObject({ savedSizes: true, customerId: 'cust-1' });
  expect(screen.getAllByText('On file').length).toBeGreaterThan(0);
  const { profile, options } = await price();
  expect(profile).toMatchObject({ measuredTurfSf: 4321, estimatedBedAreaSf: 800, bedAreaSource: 'manual', palmCount: 3 });
  expect(options.grassType).toBe('zoysia');
});

it('prices no beds and no palms when none are on file, over the satellite’s', async () => {
  answer = { enriched: { ...HOUSE, estimatedPalmCount: 6 }, errors: [], savedFacts: { ...FACTS, bedSqFt: 0, palmCount: 0 } };
  open();
  pick('Lawn Care');
  await lookUp();
  const { profile } = await price();
  expect(profile.estimatedBedAreaSf).toBe(0);
  expect(profile).not.toHaveProperty('palmCount');
  expect(profile).not.toHaveProperty('estimatedPalmCount');
});

it.each([
  ['keeps the grass staff picked', ['grassType'], 'bermuda'],
  ['takes the grass on file when nobody picked one', [], 'zoysia'],
])('a restored draft %s', async (_what, _manualFields, grass) => {
  saveQuoteDraft(quoteDraftStaffScope(), { address: ADDRESS, customerId: 'cust-1', svcLawn: true, grassType: 'bermuda', _manualFields });
  open({});
  await waitFor(() => expect(screen.getByLabelText('Confirmed Sq Ft')).toHaveValue(4321));
  expect((await price()).options.grassType).toBe(grass);
});

it('a size typed on this estimate stays, also after another lookup', async () => {
  open();
  pick('Lawn Care');
  await lookUp();
  fireEvent.change(screen.getByLabelText('Confirmed Sq Ft'), { target: { value: '3900' } });
  await lookUp();
  expect((await price()).profile.measuredTurfSf).toBe(3900);
});

it('prices from the lookup when nothing is on file, and takes back sizes that no longer apply', async () => {
  open();
  pick('Lawn Care');
  await lookUp();
  answer = { ...answer, savedFacts: null };
  await lookUp();
  const { profile, options } = await price();
  expect(profile).not.toHaveProperty('measuredTurfSf');
  expect(profile.estimatedBedAreaSf).toBe(1500);
  expect(options.grassType).toBe('st_augustine');
});

it('keeps the sizes on file when the lookup finds nothing', async () => {
  answer = { errors: [{ message: 'No records' }], savedFacts: FACTS };
  open();
  pick('Lawn Care');
  await lookUp();
  expect(screen.getByLabelText('Confirmed Sq Ft')).toHaveValue(4321);
});

it('shows the lawn size by the plugging box and never fills the box in', async () => {
  open();
  pick('Lawn Plugging Service');
  await lookUp();
  expect(screen.getByText('Lawn: 4,321 sq ft, on file')).toBeInTheDocument();
  expect(document.getElementById('estimate-plugArea').querySelector('input') ?? document.getElementById('estimate-plugArea')).toHaveValue(null);
  answer = { enriched: HOUSE, errors: [], savedFacts: null };
  await lookUp();
  expect(screen.getByText('Lawn: 5,000 sq ft, estimate')).toBeInTheDocument();
});

it('asks again when a customer is linked after the lookup', async () => {
  answer = { ...answer, savedFacts: null };
  open({ initialAddress: ADDRESS });
  pick('Lawn Care');
  await lookUp();
  answer = { ...answer, savedFacts: FACTS };
  fireEvent.click(await screen.findByRole('button', { name: 'Link' }));
  await waitFor(() => expect(screen.getByLabelText('Confirmed Sq Ft')).toHaveValue(4321));
  expect(callsTo('/property-lookup').map((body) => body.customerId)).toEqual(['', 'cust-2']);
});

it('leaves a saved estimate on its own sizes', async () => {
  editSource = {
    id: 'est-1', status: 'draft', editVersion: '1', editable: true, address: ADDRESS, customerId: 'cust-1',
    inputs: { address: ADDRESS, customerId: 'cust-1', homeSqFt: '2400', lotSqFt: '9000', svcLawn: true, measuredTurfSf: '4100', bedArea: '650', palmCount: '', _palmCountAuto: false, _savedFill: ['measuredTurfSf', 'bedArea', 'palmCount'], _manualFields: [] },
    engineProfile: HOUSE, engineResult: RESULT,
  };
  answer = { enriched: { ...HOUSE, estimatedPalmCount: 6 }, errors: [] };
  open({ editEstimateId: 'est-1' });
  await waitFor(() => expect(screen.getByLabelText('Confirmed Sq Ft')).toHaveValue(4100));
  await lookUp();
  expect(callsTo('/property-lookup')[0]).not.toHaveProperty('savedSizes');
  const { profile } = await price();
  expect(profile).toMatchObject({ measuredTurfSf: 4100, estimatedBedAreaSf: 650 });
  expect(profile).not.toHaveProperty('estimatedPalmCount');
});
