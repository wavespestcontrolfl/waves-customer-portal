// @vitest-environment jsdom
// The lawn's known trouble areas on the lawn Fast Complete sheet (GATE_LAWN_TROUBLE_AREAS, owner 2026-10-09). No spray asks which side
// it went on or what it was for (owner 2026-12-26): a line says when its problem was last treated, and a yearly limit warns for the
// whole lawn. With no `troubleAreas` it renders as before. Synthetic data only; no real provider is ever called (every request is a stub).
import React from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { amountIn, openLine } from './productLinesTestKit';
import FastCompleteLawnSheet from './FastCompleteLawnSheet';

vi.mock('./TechTreatmentZoneModal', () => ({
  default: ({ onClose, onSaved, lawnMode, serviceId, openVisitOnly }) => (
    <div role="dialog" aria-label="Tracer" data-lawn={String(!!lawnMode)} data-service={serviceId} data-open-only={String(openVisitOnly === true)}>
      <button type="button" onClick={() => onSaved({ id: 'zone-1' })}>Save trace</button>
      <button type="button" onClick={onClose}>Close tracer</button>
    </div>
  ),
}));

// Each test mounts the whole sheet and taps through it: slow on a busy runner.
vi.setConfig({ testTimeout: 30000 });

const P_TALAK = 'aaaaaaaa-0000-4000-8000-000000000001';
const P_IRON = 'aaaaaaaa-0000-4000-8000-000000000002';
const P_GRANULE = 'aaaaaaaa-0000-4000-8000-000000000003';
const CATALOG = [
  { id: P_TALAK, name: 'Talak 7.9%', category: 'insecticide', formulation: 'SC', service_lines: ['lawn', 'pest'] },
  { id: P_IRON, name: 'Iron Plus', category: 'micronutrient', formulation: 'SC' },
  { id: P_GRANULE, name: 'Green Granules', category: 'fertilizer', formulation: 'granular' },
];

// The context's whole `service` object, nulls included (what /complete wants back).
const VISIT = {
  id: 'svc-lawn',
  customerId: 'cust-1',
  customerName: 'Pat Jones',
  serviceType: 'Lawn Care',
  status: 'confirmed',
  scheduledDate: '2026-10-04T13:00:00.000Z',
  propertyId: 'prop-1',
  catalogServiceId: null,
  address: { line1: '123 Main St', line2: null, city: 'Bradenton', state: 'FL', zip: '34205' },
  hasPhone: true,
  category: 'lawn_care',
  serviceKey: 'lawn_care_recurring',
  isCallback: false,
  technicianId: null,
};
const SERVICE = {
  id: 'svc-lawn',
  customerName: 'Pat Jones',
  serviceType: 'Lawn Care',
  address: '123 Main St',
  timeLabel: '2:00 PM',
  findingsType: null,
  routedCustomerId: 'cust-1',
  routedScheduledDate: '2026-10-04',
  routedPropertyId: 'prop-1',
  routedAddress: '123 Main St',
};

const PLANNED = [
  { productId: P_TALAK, name: 'Talak 7.9%', applicationMethod: 'broadcast_spray', amount: 6.4, amountUnit: 'fl_oz', treatedSqft: 6000, areaUnit: 'sqft', ratePer1000: 1.07, rateUnit: 'fl_oz', approvedForReport: true, wateringRule: null, wateringSummary: 'Water in', mowHoldDays: null },
  { productId: P_IRON, name: 'Iron Plus', applicationMethod: 'spot_treatment', amount: null, amountUnit: 'fl_oz', approvedForReport: true, wateringRule: null, wateringSummary: 'No rule', mowHoldDays: null },
];

const context = (overrides = {}) => ({
  enabled: true,
  eligible: true,
  reason: null,
  visitType: 'recurring',
  findingsType: null,
  service: VISIT,
  visitDate: '2026-10-04',
  turfHeightCapture: false,
  plannedProducts: { source: 'plan', items: PLANNED },
  plannedProductsUnavailable: null,
  // The server's method list (lawn-reservice-fast-context LAWN_METHODS), trimmed.
  methods: [
    { value: 'spot_treatment', label: 'Spot treatment', common: true, requiresSqft: false },
    { value: 'broadcast_spray', label: 'Broadcast spray', common: true, requiresSqft: true },
    { value: 'granular_broadcast', label: 'Granular broadcast', common: true, requiresSqft: true },
    { value: 'soil_drench', label: 'Soil drench', common: false, requiresSqft: false },
  ],
  assessment: { exists: false, id: null, confirmed: false },
  photoStatus: null,
  previousFrontPhoto: null,
  readFailures: [],
  ...overrides,
});

const SCORES = { turf_density: 80, weed_suppression: 70, color_health: 60, stress_damage: 50 };
const ASSESSED = { id: 'assessment-1', confirmed_by_tech: false, ...SCORES };
const REVIEW = { status: 'complete', findings: [{ finding_id: 'f-1', name: 'Dollarweed', confidence: 'high' }], photoQuality: [] };

// GET /admin/schedule/:id/property-areas for the visit's own property.
const VERSION = 'a'.repeat(64);
const areasAnswer = (areas, extra = {}) => ({ enabled: true, propertyId: 'prop-1', customerId: 'cust-1', addressKey: 'k', version: VERSION, areas: { beds: null, lawn: null, mosquito: null, ...areas }, ...extra });

const refusal = (status, code, message, details = {}) => Object.assign(new Error(message), { status, code, details: { code, error: message, ...details } });

let requests;
let completeErrors;
let lookup;
let propertyAreasAnswer;
let tips;
let blogAnswer;
let customerAnswer;
let catalogAnswer;
let assessAnswer;
let confirmAnswer;
let guideAnswer;

// A stub of the whole admin API the sheet talks to.
function makeRequest({ ctx = context(), contextError = null } = {}) {
  return vi.fn(async (path, options = {}) => {
    const body = options.body ? JSON.parse(options.body) : null;
    requests.push({ path, options, body });
    if (path.includes('/lawn-fast/context')) {
      if (contextError) throw contextError;
      return ctx;
    }
    if (path.endsWith('/property-areas')) {
      const answer = typeof propertyAreasAnswer === 'function' ? await propertyAreasAnswer() : propertyAreasAnswer;
      if (answer instanceof Error) throw answer;
      return answer;
    }
    if (/^\/admin\/customers\/[^/]+$/.test(path)) return customerAnswer;
    if (path.endsWith('/tech-tips')) { if (tips instanceof Error) throw tips; return tips; }
    if (path.includes('/blog-posts')) { if (blogAnswer instanceof Error) throw blogAnswer; return typeof blogAnswer === 'function' ? blogAnswer(path) : blogAnswer; }
    if (path.includes('/lawn-fast/treatment-guide')) {
      if (guideAnswer instanceof Error) throw guideAnswer;
      return typeof guideAnswer === 'function' ? guideAnswer() : (guideAnswer ?? {});
    }
    if (path === '/admin/dispatch/products/catalog') return catalogAnswer;
    if (path.includes('/lawn-assessment/service/')) {
      if (lookup instanceof Error) throw lookup;
      return lookup;
    }
    if (path.endsWith('/lawn-assessment/assess')) return assessAnswer;
    if (path.endsWith('/lawn-assessment/confirm')) {
      const answer = typeof confirmAnswer === 'function' ? confirmAnswer(body) : confirmAnswer;
      if (answer instanceof Error) throw answer;
      return answer;
    }
    if (path.endsWith('/complete')) {
      const error = completeErrors.shift();
      if (error) throw error;
      return { success: true, invoiceId: null };
    }
    return {};
  });
}

class FixtureFileReader {
  readAsDataURL() {
    this.result = 'data:image/jpeg;base64,cGhvdG8=';
    this.onload({ target: { result: this.result } });
  }
}
class FixtureImage {
  set src(_value) {
    this.width = 800;
    this.height = 600;
    this.onload();
  }
}

beforeEach(() => {
  localStorage.clear();
  requests = [];
  completeErrors = [];
  guideAnswer = null;
  lookup = { shotListEnabled: true, assessment: null };
  propertyAreasAnswer = areasAnswer({ lawn: { sqft: 5000, source: 'recorded', reviewedAt: null } });
  tips = { available: false, groups: [] };
  blogAnswer = { available: false, posts: [] };
  customerAnswer = { customer: { email: '' } };
  catalogAnswer = { products: CATALOG };
  assessAnswer = { success: true, assessment: ASSESSED, visitAssessment: REVIEW, adjustedScores: SCORES, observations: 'Synthetic observation' };
  confirmAnswer = { success: true, confirmed: true, assessment: { ...ASSESSED, confirmed_by_tech: true }, visitAssessment: REVIEW };
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
  vi.stubGlobal('FileReader', FixtureFileReader);
  vi.stubGlobal('Image', FixtureImage);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function openSheet({ request = makeRequest(), props = {} } = {}) {
  const onFullForm = props.onFullForm || vi.fn();
  const onCompleted = props.onCompleted || vi.fn();
  render(<FastCompleteLawnSheet service={SERVICE} request={request} catalog={CATALOG} onClose={() => {}} onCompleted={onCompleted} onFullForm={onFullForm} {...props} />);
  await screen.findByRole('heading', { name: 'Lawn photos' });
  return { request, onFullForm, onCompleted };
}

async function addPhoto() {
  const input = await screen.findByLabelText('Add turf photos');
  await waitFor(() => expect(screen.queryByTestId('lawn-photo-mode-pending')).toBeNull());
  fireEvent.change(input, { target: { files: [new File(['a'], 'front.jpg', { type: 'image/jpeg' }), new File(['b'], 'closeup.jpg', { type: 'image/jpeg' })] } });
  await screen.findByLabelText('Slot for photo 2');
}
// Photos in. Nothing is confirmed yet.
async function analyzeOnly() {
  await addPhoto();
}

const completeButton = () => document.querySelector('.tech-visit-footer .tech-visit-complete');
const completeCalls = () => requests.filter((r) => r.path.endsWith('/complete'));
const editorFor = (name) => openLine(name);
// The limit warnings on the footer (a yearly limit warns, never holds: owner 2026-10-30).
const limitWarnings = () => [...document.querySelectorAll('.tech-visit-footer .tech-visit-status--warn')].map((node) => node.textContent).filter((text) => /You can still complete/.test(text));
const footerNote = () => document.querySelector('.tech-visit-footer [role="status"]')?.textContent || '';

async function submit() {
  fireEvent.click(completeButton());
  await waitFor(() => expect(completeCalls().length).toBeGreaterThan(0));
}
// Confirm photos: the button the full form has too.
async function confirm() {
  fireEvent.click((await screen.findAllByRole('button', { name: 'Confirm photos' }))[0]);
  await screen.findByText('Photos confirmed');
}
// Photos, Confirm photos.
async function analyze() {
  await analyzeOnly();
  await confirm();
}
// ... then Complete.
async function analyzeAndComplete() {
  await analyze();
  await waitFor(() => expect(completeButton().disabled).toBe(false));
  await submit();
}


const P_LEAD = 'bbbbbbbb-0000-4000-8000-000000000001';
const P_CERT = 'bbbbbbbb-0000-4000-8000-000000000002';
const P_SURF = 'bbbbbbbb-0000-4000-8000-000000000003';
const P_BLIND = 'bbbbbbbb-0000-4000-8000-000000000004';
const P_FUNG = 'cccccccc-0000-4000-8000-000000000001';
const P_ARENA = 'cccccccc-0000-4000-8000-000000000002';
const P_BIF = 'cccccccc-0000-4000-8000-000000000003';
const CAT = [
  { id: P_LEAD, name: 'Lead WG', category: 'herbicide', formulation: 'WG', default_rate_per_1000: 2, default_unit: 'oz' },
  { id: P_CERT, name: 'Cert Herbicide', category: 'herbicide', formulation: 'SC', default_rate_per_1000: 0.5, default_unit: 'fl_oz' },
  { id: P_SURF, name: 'Tank Surfactant', category: 'adjuvant', formulation: 'SL', default_rate_per_1000: 1, default_unit: 'fl_oz' },
  { id: P_BLIND, name: 'Blind Herbicide', category: 'herbicide', formulation: 'SC', default_rate_per_1000: 1, default_unit: 'fl_oz' },
  { id: P_FUNG, name: 'Spot Fungicide', category: 'fungicide', formulation: 'SC', default_rate_per_1000: 1, default_unit: 'fl_oz' },
  { id: P_ARENA, name: 'Arena 50 WDG', category: 'insecticide', formulation: 'WDG', default_rate_per_1000: 0.147, default_unit: 'oz' },
  { id: P_BIF, name: 'Atticus Talak 7.9 F', category: 'insecticide', formulation: 'SC', default_rate_per_1000: 0.2, default_unit: 'fl_oz' },
  ...CATALOG,
];
const addOn = (productId, name, extra = {}) => ({ productId, name, applicationMethod: 'spot_treatment', amount: null, amountUnit: 'oz', line: null, substituteFor: null, gateNotes: [], ...extra });
const ADD_ONS = [
  addOn(P_LEAD, 'Lead WG', { ratePer1000: 0.085, rateUnit: 'oz', carrierGalPer1000: 2 }), addOn(P_CERT, 'Cert Herbicide', { ratePer1000: 0.028, rateUnit: 'fl_oz', carrierGalPer1000: 2 }),
  addOn(P_SURF, 'Tank Surfactant', { concentrationPct: 0.25, carrierGalPer1000: 2 }), addOn(P_BLIND, 'Blind Herbicide', { ratePer1000: 0.149, rateUnit: 'fl_oz', carrierGalPer1000: 1 }),
  addOn(P_FUNG, 'Spot Fungicide', { ratePer1000: 1, rateUnit: 'fl_oz', carrierGalPer1000: 2 }),
];
const MIX = { mode: 'lead', productIds: [P_LEAD, P_CERT, P_SURF], note: null, surfactant: { productId: P_SURF, included: true, note: null }, tempF: 82, groupProductIds: [P_LEAD, P_CERT, P_SURF, P_BLIND], replacementProductId: P_BLIND, noAreaProductIds: [P_SURF] };
const areasBlock = (extra = {}) => ({ v: 1, places: [], known: [], knownUnavailable: false, limitWarned: {}, ...extra });
const KNOWN_FUNGUS_BACK = { id: 'area-1', place: 'back', placeLabel: 'Back', type: 'fungus', typeLabel: 'Fungus', lastTreatedOn: '2026-09-12' };

const placeContext = ({ troubleAreas = areasBlock(), weedMix = null, planned = [], chinch, treatmentGuide = false, addOns = ADD_ONS } = {}) => context({
  spotRules: true,
  ...(troubleAreas ? { troubleAreas } : {}),
  ...(treatmentGuide ? { treatmentGuide: true } : {}),
  plannedProducts: { source: 'plan', items: planned, addOns, month: 10, ...(weedMix ? { weedMix } : {}), ...(chinch ? { chinch } : {}) },
});
const open = (ctx) => openSheet({ request: makeRequest({ ctx }), props: { catalog: CAT } });
const addons = () => screen.getByRole('group', { name: 'Spot treatments' });
const sent = (id) => completeCalls()[0].body.products.find((p) => p.productId === id);
const addFungicide = () => fireEvent.click(within(addons()).getByRole('button', { name: 'Add Spot Fungicide' }));
const NO_SIDE = /^(All|Front|Back|Left|Right|Left side|Right side)$/;

describe('a spray names no side of the lawn and no target (owner 2026-12-26)', () => {
  // An older server still sends the list of sides and the target names: neither is drawn.
  const OLDER = { places: [{ id: 'front', label: 'Front' }, { id: 'back', label: 'Back' }], blocked: { [P_FUNG]: { front: 'closed' } } };
  const spotTargets = { v: 1, fungicide: ['Large patch', 'Dollar spot'], insecticide: ['Fall armyworms'], chinch: 'Southern chinch bugs' };

  test.each([['this server', {}], ['an older server', OLDER]])('%s: one tap adds the spray, Complete waits for nothing, and the body carries gallons and no place', async (_label, extra) => {
    await open({ ...placeContext({ troubleAreas: areasBlock(extra), weedMix: MIX }), spotTargets });
    addFungicide();
    const row = openLine('Spot Fungicide');
    expect(within(row).queryByRole('button', { name: NO_SIDE })).toBeNull();
    expect(screen.queryByText(/Treating/)).toBeNull();
    await analyzeAndComplete();
    // 5,000 sq ft at 2 gallons per 1,000.
    expect(sent(P_FUNG)).toMatchObject({ applicationMethod: 'spot_treatment', sprayedGallons: 10, totalAmount: 5, amountUnit: 'fl_oz', targets: [] });
    for (const gone of ['areaPlaces', 'troubleType', 'troubleSource', 'areaValue']) expect(sent(P_FUNG)).not.toHaveProperty(gone);
  });

  test('the weed card asks for the gallons only', async () => {
    await open(placeContext({ weedMix: MIX }));
    fireEvent.click(within(addons()).getByRole('button', { name: 'Add weed spots' }));
    const weeds = screen.getAllByRole('group', { name: 'Weed spots' }).find((group) => within(group).queryByRole('group', { name: 'Gallons sprayed' }));
    expect(within(weeds).queryByRole('button', { name: NO_SIDE })).toBeNull();
    await analyzeAndComplete();
    expect(sent(P_LEAD)).toMatchObject({ sprayedGallons: 10 });
    expect(sent(P_LEAD)).not.toHaveProperty('areaPlaces');
  });

  test('the chinch entry still names its find to the server, with nothing to pick', async () => {
    const BIF_ITEM = addOn(P_BIF, 'Atticus Talak 7.9 F', { ratePer1000: 0.2, rateUnit: 'fl_oz', carrierGalPer1000: 2 });
    guideAnswer = { enabled: true, v: 1, assessmentId: 'assessment-1', cards: [] };
    await open({ ...placeContext({ treatmentGuide: true, chinch: { item: BIF_ITEM, note: null, rungIds: [P_ARENA, P_BIF], unreadableIds: [] } }), spotTargets });
    fireEvent.click(within(addons()).getByRole('button', { name: 'Add chinch bug treatment' }));
    await analyzeAndComplete();
    expect(sent(P_BIF)).toMatchObject({ targets: [], targetFind: 'chinch', sprayedGallons: 10 });
  });
});

describe('a known trouble area', () => {
  test('a line not added yet says when that problem was last treated here, the latest day of its sides', async () => {
    await open(placeContext({ weedMix: MIX, troubleAreas: areasBlock({ known: [KNOWN_FUNGUS_BACK, { ...KNOWN_FUNGUS_BACK, id: 'area-2', place: 'front', placeLabel: 'Front', lastTreatedOn: '2026-10-02' }] }) }));
    expect(within(addons()).getByRole('button', { name: 'Add Spot Fungicide' }).textContent).toContain('Last Oct 2');
    expect(within(addons()).getByRole('button', { name: 'Add weed spots' }).textContent).not.toContain('Last');
    expect(screen.queryByText('Could not load when each problem was last treated.')).toBeNull();
    cleanup();
    await open(placeContext({ troubleAreas: areasBlock({ knownUnavailable: true }) }));
    expect(screen.getByText('Could not load when each problem was last treated.')).toBeTruthy();
  });
});

describe('a yearly limit warns for the whole lawn (never blocks)', () => {
  test('a product at its limit is added and completes, with the limit\'s own words on its line', async () => {
    await open(placeContext({ troubleAreas: areasBlock({ limitWarned: { [P_FUNG]: 'Spot Fungicide: 2/2 applications this year — LIMIT REACHED.' } }) }));
    expect(screen.queryByText(/LIMIT REACHED/)).toBeNull();
    addFungicide();
    expect(screen.getAllByText('Spot Fungicide: 2/2 applications this year — LIMIT REACHED. You can still complete. The office gets an alert.', { exact: false })).toHaveLength(1);
    await analyzeAndComplete();
    expect(sent(P_FUNG)).toMatchObject({ sprayedGallons: 10 });
  });
});
